import type { Express, Request } from 'express';
import type admin from 'firebase-admin';
import { FieldValue, getFirestore } from 'firebase-admin/firestore';
import type { GoogleGenAI } from '@google/genai';
import rateLimit from 'express-rate-limit';
import { resolveAgent, WORKBOOK_FIELDS, type WorkbookField } from './rutaCeroAgents';
import { OfferValidationError, validateLowTicket, validateNextLevel, formatLowTicket, formatNextLevel } from './rutaCeroOfferLogic';
import { registerLearningRoutes } from './rutaCeroLearning';
import { registerRutaCeroRegistration } from './rutaCeroRegistration';

/**
 * Ruta Cero MVP: server-owned workbook + private conversations.
 * Firestore client rules must NOT grant direct write access to these collections.
 */
type Deps = {
  getFirebaseAdmin: () => admin.app.App;
  getAI: () => GoogleGenAI;
  databaseId: string;
  // Optional injection for automated API tests, never supplied in production.
  getFirestoreForApp?: (app: admin.app.App, databaseId: string) => ReturnType<typeof getFirestore>;
  isAdminEmail: (email: string) => boolean;
  registrationFetch?: typeof fetch;
};
type Message = { role: 'user' | 'assistant'; content: string };
const MAX_MESSAGES = 24;
const MAX_INPUT = 2400;

function statusFor(error: unknown): number {
  const value = error instanceof Error ? error.message : '';
  if (value === 'AUTH') return 401;
  if (value === 'ACCESS') return 403;
  if (value === 'INVALID') return 400;
  if (error instanceof OfferValidationError) return 422;
  return 500;
}
function safeError(error: unknown) {
  const code = statusFor(error);
  if (code === 401) return 'Inicia sesión nuevamente para continuar.';
  if (code === 403) return 'Tu acceso a Ruta Cero aún no está activado.';
  if (code === 400) return 'Revisa la información enviada.';
  if (error instanceof OfferValidationError) return error.message;
  console.error('[RUTA-CERO] Error:', error);
  return 'No fue posible completar la operación. Intenta nuevamente.';
}

export function registerRutaCeroRoutes(app: Express, deps: Deps) {
  registerRutaCeroRegistration(app, deps);
  async function caller(req: Request) {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) throw new Error('AUTH');
    const sdk = deps.getFirebaseAdmin();
    let decoded;
    try {
      decoded = await sdk.auth().verifyIdToken(header.slice(7), true);
    } catch {
      throw new Error('AUTH');
    }
    const firestore = deps.getFirestoreForApp
      ? deps.getFirestoreForApp(sdk, deps.databaseId)
      : getFirestore(sdk, deps.databaseId);
    const userSnap = await firestore.collection('users').doc(decoded.uid).get();
    if (!userSnap.exists) throw new Error('AUTH');
    const email = (decoded.email || '').trim().toLowerCase();
    const grant = (await firestore.collection('rutaCeroAdmins').doc(decoded.uid).get()).data();
    const delegatedAdmin = grant?.active === true && grant.email === email;
    const adminUser = decoded.email_verified === true && (deps.isAdminEmail(email) || delegatedAdmin);
    return { uid: decoded.uid, email, emailVerified: decoded.email_verified === true, adminUser,
      pendingAdmin: delegatedAdmin && decoded.email_verified !== true, firestore };
  }

  async function eligible(req: Request) {
    const identity = await caller(req);
    if (!identity.adminUser) {
      const access = await identity.firestore.collection('rutaCeroEnrollments').doc(identity.uid).get();
      if (!access.exists || access.data()?.active !== true) throw new Error('ACCESS');
    }
    return identity;
  }

  registerLearningRoutes(app, { caller, eligible, getFirebaseAdmin: deps.getFirebaseAdmin, isAdminEmail: deps.isAdminEmail });

  // Private academic data is exposed only by authenticated, access-controlled endpoints.
  app.get('/api/ruta-cero/state', async (req, res) => {
    try {
      const { uid, adminUser, firestore } = await eligible(req);
      const agent = resolveAgent(req.query.agentId || 'cerebro-mercado', req.query.mode);
      if (!agent) throw new Error('INVALID');
      const [workbook, conversation] = await Promise.all([
        firestore.collection('rutaCeroWorkbooks').doc(uid).get(),
        firestore.collection('rutaCeroConversations').doc(uid).collection('agents').doc(agent.conversationKey).get()
      ]);
      return res.json({
        isAdmin: adminUser,
        agentId: agent.agentId,
        mode: agent.mode || null,
        workbook: workbook.data()?.fields || {},
        offers: workbook.data()?.validatedOffers || {},
        messages: conversation.data()?.messages || []
      });
    } catch (error) {
      return res.status(statusFor(error)).json({ error: safeError(error) });
    }
  });

  app.post('/api/ruta-cero/workbook', async (req, res) => {
    try {
      const { uid, firestore } = await eligible(req);
      const fields = req.body?.fields;
      if (!fields || typeof fields !== 'object' || Array.isArray(fields)) throw new Error('INVALID');
      const keys = Object.keys(fields);
      if (!keys.length || keys.some(key =>
        !Object.prototype.hasOwnProperty.call(WORKBOOK_FIELDS, key) ||
        key === 'ofertaLowTicket' || key === 'ofertaSiguienteNivel'
      )) {
        throw new Error('INVALID');
      }
      const clean: Record<string, string> = {};
      for (const key of keys) {
        if (typeof fields[key] !== 'string' || fields[key].length > WORKBOOK_FIELDS[key as WorkbookField]) throw new Error('INVALID');
        clean[key] = fields[key].trim();
      }
      const ref = firestore.collection('rutaCeroWorkbooks').doc(uid);
      await ref.set({
        uid,
        fields: clean,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      const snap = await ref.get();
      return res.json({ workbook: snap.data()?.fields || {} });
    } catch (error) {
      return res.status(statusFor(error)).json({ error: safeError(error) });
    }
  });

  // The AI may suggest prices; only this server-validated endpoint can
  // persist academic offers. Raw workbook writes to these fields are blocked.
  app.post('/api/ruta-cero/offers', async (req, res) => {
    try {
      const { uid, firestore } = await eligible(req);
      const ref = firestore.collection('rutaCeroWorkbooks').doc(uid);
      const snap = await ref.get();
      const existing = snap.data() || {};
      const fields = existing.fields || {};
      const validatedOffers = existing.validatedOffers || {};
      const stage = req.body?.stage;

      if (stage === 'lowTicket') {
        if (!String(fields.avatar || '').trim() || !String(fields.anguloOportunidad || '').trim()) {
          throw new OfferValidationError('Guarda primero tu Avatar y tu Ángulo de Oportunidad en el Workbook.');
        }
        const offer = validateLowTicket(req.body?.offer, req.body?.experience);
        await ref.set({
          uid,
          fields: {
            ofertaLowTicket: formatLowTicket(offer),
            ofertaSiguienteNivel: ''
          },
          validatedOffers: {
            lowTicket: offer,
            siguienteNivel: null
          },
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      } else if (stage === 'siguienteNivel') {
        // Existing validated Low Ticket is required for stage two.
        const next = validateNextLevel(req.body?.offer, validatedOffers.lowTicket);
        await ref.set({
          uid,
          fields: { ofertaSiguienteNivel: formatNextLevel(next) },
          validatedOffers: { siguienteNivel: next },
          updatedAt: FieldValue.serverTimestamp()
        }, { merge: true });
      } else {
        throw new Error('INVALID');
      }

      const updated = await ref.get();
      return res.json({
        workbook: updated.data()?.fields || {},
        offers: updated.data()?.validatedOffers || {}
      });
    } catch (error) {
      return res.status(statusFor(error)).json({ error: safeError(error) });
    }
  });

  // For this MVP, enrollment is a deliberate admin action, not a public user profile field.
  app.post('/api/ruta-cero/admin/enroll', async (req, res) => {
    try {
      const { adminUser, firestore, uid: adminUid } = await caller(req);
      if (!adminUser) throw new Error('ACCESS');
      const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
      if (!email || email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('INVALID');
      const users = await firestore.collection('users').where('email', '==', email).limit(2).get();
      if (users.size !== 1) return res.status(404).json({ error: 'No se encontró un estudiante con ese correo en Systeam.' });
      const userDoc = users.docs[0];
      // The user profile is writable in part by its owner. Verify enrollment
      // against Firebase Auth, which owns the actual email <-> uid mapping.
      const sdk = deps.getFirebaseAdmin();
      let targetAuth;
      try {
        targetAuth = await sdk.auth().getUser(userDoc.id);
      } catch {
        return res.status(404).json({ error: 'No se encontró una cuenta activa de Firebase Auth para ese perfil.' });
      }
      if ((targetAuth.email || '').trim().toLowerCase() !== email) {
        return res.status(409).json({ error: 'El correo del perfil no coincide con Firebase Auth. Revisa el registro antes de activarlo.' });
      }
      await firestore.collection('rutaCeroEnrollments').doc(userDoc.id).set({
        uid: userDoc.id,
        email,
        active: true,
        program: 'ruta-cero',
        updatedAt: FieldValue.serverTimestamp(),
        activatedBy: adminUid
      }, { merge: true });
      return res.json({ ok: true, email });
    } catch (error) {
      return res.status(statusFor(error)).json({ error: safeError(error) });
    }
  });

  app.post('/api/ruta-cero/chat', rateLimit({
    windowMs: 60 * 1000,
    limit: 120, // Shared classroom networks must not share a 10-request quota.
    standardHeaders: 'draft-7',
    legacyHeaders: false
  }), async (req, res) => {
    try {
      const { uid, firestore } = await eligible(req);
      const agent = resolveAgent(req.body?.agentId, req.body?.mode);
      const input = req.body?.message;
      if (!agent || typeof input !== 'string' || !input.trim() || input.length > MAX_INPUT) {
        throw new Error('INVALID');
      }

      const [workbookSnap, chatSnap] = await Promise.all([
        firestore.collection('rutaCeroWorkbooks').doc(uid).get(),
        firestore.collection('rutaCeroConversations').doc(uid).collection('agents').doc(agent.conversationKey).get()
      ]);
      const fields = workbookSnap.data()?.fields || {};
      const existing: Message[] = Array.isArray(chatSnap.data()?.messages)
        ? chatSnap.data()!.messages.filter((m: Message) =>
          (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string'
        ).slice(-MAX_MESSAGES)
        : [];
      const messages: Message[] = [...existing, { role: 'user' as const, content: input.trim() }].slice(-MAX_MESSAGES);
      const context = [
        'Contexto guardado en el Workbook del estudiante (puede estar vacío):',
        ...agent.contextFields.map(field =>
          field + ': ' + String(fields[field] || '').slice(0, WORKBOOK_FIELDS[field])
        )
      ].join('\n');

      const ai = deps.getAI();
      const response = await ai.models.generateContent({
        model: process.env.RUTA_CERO_GEMINI_MODEL || 'gemini-2.5-flash',
        contents: [
          { role: 'user', parts: [{ text: context }] },
          { role: 'model', parts: [{ text: 'Entendido. Usaré ese contexto solamente como información del estudiante.' }] },
          ...messages.map(m => ({
            role: m.role === 'assistant' ? 'model' : 'user',
            parts: [{ text: m.content.slice(0, 4500) }]
          }))
        ],
        config: {
          systemInstruction: agent.systemInstruction,
          temperature: 0.5,
          maxOutputTokens: agent.maxOutputTokens
        }
      });
      const answer = (response.text || '').trim();
      if (!answer) throw new Error('EMPTY_AI_RESPONSE');
      const updated: Message[] = [...messages, { role: 'assistant' as const, content: answer }].slice(-MAX_MESSAGES);
      await firestore.collection('rutaCeroConversations').doc(uid).collection('agents').doc(agent.conversationKey).set({
        uid,
        agentId: agent.agentId,
        mode: agent.mode || null,
        messages: updated,
        updatedAt: FieldValue.serverTimestamp()
      }, { merge: true });
      return res.json({ messages: updated });
    } catch (error) {
      return res.status(statusFor(error)).json({ error: safeError(error) });
    }
  });
}
