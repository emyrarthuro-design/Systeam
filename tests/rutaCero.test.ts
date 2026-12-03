import assert from 'node:assert/strict';
import { once } from 'node:events';
import { test } from 'node:test';
import type { AddressInfo } from 'node:net';
import express from 'express';
import { registerRutaCeroRoutes } from '../src/server/rutaCero';
import { findApprovedContact, RUTA_CERO_GHL_TAG } from '../src/server/rutaCeroRegistration';

type RecordData = Record<string, any>;
type StubDoc = {
  exists: boolean;
  data: () => RecordData | undefined;
};
function buildStore() {
  const records = new Map<string, RecordData>([
    ['users/alpha', { uid: 'alpha', email: 'alpha@example.test', role: 'student' }],
    ['users/beta', { uid: 'beta', email: 'beta@example.test', role: 'student' }],
    ['users/admin', { uid: 'admin', email: 'verified-admin@example.test', role: 'admin' }],
    ['users/unverified', { uid: 'unverified', email: 'verified-admin@example.test', role: 'admin' }],
    ['users/spoofed', { uid: 'spoofed', email: 'claimed@example.test', role: 'student' }],
    ['rutaCeroEnrollments/alpha', { uid: 'alpha', active: true, program: 'ruta-cero' }]
  ]);
  const collection = (path: string): any => ({
    get: async () => ({
      docs: [...records].filter(([key]) => key.startsWith(path + '/') && !key.slice(path.length + 1).includes('/'))
        .map(([key, data]) => ({ id: key.slice(path.length + 1), data: () => data }))
    }),
    doc: (id: string): any => {
      const key = path + '/' + id;
      return {
        get: async (): Promise<StubDoc> => ({ exists: records.has(key), data: () => records.get(key) }),
        delete: async () => { records.delete(key); },
        set: async (data: RecordData, opts?: { merge?: boolean }) => {
          const previous = records.get(key) || {};
          records.set(key, opts?.merge
            ? {
                ...previous,
                ...data,
                fields: { ...(previous.fields || {}), ...(data.fields || {}) },
                validatedOffers: { ...(previous.validatedOffers || {}), ...(data.validatedOffers || {}) }
              }
            : data);
        },
        collection: (segment: string) => collection(key + '/' + segment)
      };
    },
    where: (field: string, _operator: string, value: any) => ({
      limit: (n: number) => ({
        get: async () => {
          const docs = Array.from(records.entries())
            .filter(([key, data]) => key.startsWith(path + '/') &&
              key.slice(path.length + 1).indexOf('/') === -1 && data[field] === value)
            .slice(0, n)
            .map(([key, data]) => ({
              id: key.slice(path.length + 1),
              data: () => data
            }));
          return { docs, size: docs.length };
        }
      })
    })
  });
  const runTransaction = async (action: (tx: any) => Promise<void>) => {
    const writes: Array<() => Promise<void>> = [];
    await action({
      get: (ref: any) => ref.get(),
      set: (ref: any, data: RecordData, options?: { merge?: boolean }) => { writes.push(() => ref.set(data, options)); },
      create: (ref: any, data: RecordData) => { writes.push(() => ref.set(data)); }
    });
    for (const write of writes) await write();
  };
  return { records, db: { collection, runTransaction } };
}

test('Ruta Cero API protege acceso, Workbook, chat y activación por cuenta', async t => {
  const store = buildStore();
  const logins: Record<string, { uid: string; email: string; email_verified: boolean }> = {
    alpha: { uid: 'alpha', email: 'alpha@example.test', email_verified: false },
    beta: { uid: 'beta', email: 'beta@example.test', email_verified: false },
    admin: { uid: 'admin', email: 'verified-admin@example.test', email_verified: true },
    unverified: { uid: 'unverified', email: 'verified-admin@example.test', email_verified: false },
    pending: { uid: 'pending', email: 'pending@example.test', email_verified: false },
    verifiedPending: { uid: 'pending', email: 'pending@example.test', email_verified: true },
    verifiedBeta: { uid: 'beta', email: 'beta@example.test', email_verified: true }
  };
  const authUsers = new Map([
    ['beta', { uid: 'beta', email: 'beta@example.test', emailVerified: true, disabled: false }],
    ['admin', { uid: 'admin', email: 'verified-admin@example.test', emailVerified: true, disabled: false }]
  ]);
  const aiCalls: unknown[] = [];
  let registrationStatus = 200;
  let registrationContacts: unknown[] = [];
  const app = express();
  app.use(express.json());
  registerRutaCeroRoutes(app, {
    databaseId: '(test)',
    getFirebaseAdmin: () => ({
      auth: () => ({
        verifyIdToken: async (token: string) => {
          if (!logins[token]) throw new Error('Invalid token');
          return logins[token];
        },
        getUserByEmail: async (email: string) => {
          const target = [...authUsers.values()].find(user => user.email === email);
          if (target) return target;
          throw Object.assign(new Error('Not found'), { code: 'auth/user-not-found' });
        },
        createUser: async (input: { email: string; displayName?: string }) => {
          const uid = 'created-' + authUsers.size;
          const record = { uid, email: input.email, emailVerified: false, disabled: false };
          authUsers.set(uid, record);
          logins[uid] = { uid, email: input.email, email_verified: false };
          return record;
        },
        getUser: async (uid: string) => {
          const registered: Record<string, string> = {
            alpha: 'alpha@example.test',
            beta: 'beta@example.test',
            admin: 'verified-admin@example.test',
            unverified: 'verified-admin@example.test',
            spoofed: 'actual@example.test'
          };
          if (!registered[uid]) throw new Error('No such auth user');
          return { uid, email: registered[uid] };
        }
      })
    }) as any,
    getFirestoreForApp: () => store.db as any,
    getAI: () => ({
      models: {
        generateContent: async (config: unknown) => {
          aiCalls.push(config);
          return { text: 'Podría diferenciarme ayudando a negocios con [problema] de una forma propia.' };
        }
      }
    }) as any,
    isAdminEmail: (email: string) => email === 'verified-admin@example.test',
    registrationFetch: async (_url, init) => {
      assert.deepEqual(JSON.parse(init!.body as string).filters, [{ field: 'email', operator: 'eq', value: 'pending@example.test' }]);
      return new Response(JSON.stringify({ contacts: registrationContacts }), { status: registrationStatus });
    }
  });
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    await new Promise<void>((resolve, reject) => server.close(err => err ? reject(err) : resolve()));
  });
  const port = (server.address() as AddressInfo).port;
  async function call(path: string, token?: string, body?: unknown, method = body === undefined ? 'GET' : 'POST') {
    const res = await fetch(`http://127.0.0.1:${port}/api/ruta-cero/${path}`, {
      method,
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {})
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {})
    });
    return { status: res.status, payload: await res.json() };
  }

  await t.test('sin sesión devuelve 401', async () => {
    const result = await call('state');
    assert.equal(result.status, 401);
  });
  await t.test('administración delegada exige correo verificado, protege roles y permite administrar personas', async () => {
    const path = 'learning/members';
    const grant = { email: 'beta@example.test', role: 'admin', active: true };
    assert.equal((await call(path, 'alpha', grant, 'PUT')).status, 403);
    assert.equal((await call(path, 'unverified', grant, 'PUT')).status, 403);
    assert.equal((await call(path, 'admin', { ...grant, email: 'verified-admin@example.test' }, 'PUT')).status, 403);
    assert.equal((await call(path, 'admin', { ...grant, role: 'invalid' }, 'PUT')).status, 400);
    assert.equal((await call(path, 'admin', grant, 'PUT')).status, 200);
    assert.equal((await call('state', 'verifiedBeta')).payload.isAdmin, true);
    assert.equal((await call('state', 'beta')).payload.isAdmin, false);
    store.records.get('rutaCeroAdmins/beta')!.email = 'other@example.test';
    assert.equal((await call('state', 'verifiedBeta')).payload.isAdmin, false);
    store.records.get('rutaCeroAdmins/beta')!.email = 'beta@example.test';
    const created = await call(path, 'verifiedBeta', { email: 'new@example.test', fullName: 'Nueva persona', role: 'admin', active: true }, 'PUT');
    assert.equal(created.status, 200);
    assert.equal(created.payload.created, true);
    const target = [...authUsers.values()].find(user => user.email === 'new@example.test')!;
    assert.equal(store.records.get('users/' + target.uid)?.role, 'student');
    assert.equal(store.records.get('rutaCeroEnrollments/' + target.uid)?.source, 'admin');
    assert.equal((await call('state', target.uid)).payload.isAdmin, false);
    logins[target.uid].email_verified = true;
    assert.equal((await call('state', target.uid)).payload.isAdmin, true);
    assert.equal((await call('registration/activate', target.uid, {})).status, 200);
    assert.equal((await call(path, 'admin', { ...grant, active: false }, 'PUT')).status, 200);
    assert.equal((await call('state', 'verifiedBeta')).status, 403);
  });
  await t.test('registro exige correo verificado y etiqueta, conserva el perfil y respeta una baja administrativa', async () => {
    const oldToken = process.env.RUTA_CERO_GHL_TOKEN;
    const oldLocation = process.env.RUTA_CERO_GHL_LOCATION_ID;
    process.env.RUTA_CERO_GHL_TOKEN = 'test-only-token';
    process.env.RUTA_CERO_GHL_LOCATION_ID = 'test-location';
    const path = 'registration/activate';
    try {
      assert.equal((await call(path, undefined, {})).status, 401);
      assert.equal((await call(path, 'pending', {})).status, 403);
      assert.equal((await call(path, 'verifiedPending', {})).status, 403);
      assert.equal(store.records.has('users/pending'), false);
      registrationStatus = 503;
      assert.equal((await call(path, 'verifiedPending', {})).status, 503);
      assert.equal(store.records.has('rutaCeroEnrollments/pending'), false);
      registrationStatus = 200;
      registrationContacts = [{ id: 'contact-test', email: 'pending@example.test', locationId: 'test-location', tags: [RUTA_CERO_GHL_TAG] }];
      const input = { fullName: 'Persona de prueba', role: 'admin', email: 'otra@example.test' };
      assert.equal((await call(path, 'verifiedPending', input)).status, 200);
      assert.equal(store.records.get('users/pending')?.role, 'student');
      assert.equal(store.records.get('users/pending')?.email, 'pending@example.test');
      assert.equal(store.records.get('rutaCeroEnrollments/pending')?.validatedTag, RUTA_CERO_GHL_TAG);
      store.records.get('users/pending')!.fullName = 'Nombre actualizado';
      assert.equal((await call(path, 'verifiedPending', input)).status, 200);
      assert.equal(store.records.get('users/pending')?.fullName, 'Nombre actualizado');
      store.records.get('rutaCeroEnrollments/pending')!.active = false;
      assert.equal((await call(path, 'verifiedPending', input)).status, 403);
      assert.equal(store.records.get('rutaCeroEnrollments/pending')?.active, false);
    } finally {
      if (oldToken === undefined) delete process.env.RUTA_CERO_GHL_TOKEN;
      else process.env.RUTA_CERO_GHL_TOKEN = oldToken;
      if (oldLocation === undefined) delete process.env.RUTA_CERO_GHL_LOCATION_ID;
      else process.env.RUTA_CERO_GHL_LOCATION_ID = oldLocation;
    }
  });
  await t.test('solo administradores verificados publican o retiran videos de clases', async () => {
    const base = 'learning/recordings';
    const recording = base + '/s1c1';
    const id = 'M7lc1UVf-VE';
    assert.equal((await call(base)).status, 401);
    assert.equal((await call(base, 'beta')).status, 403);
    assert.deepEqual((await call(base, 'alpha')).payload, { videos: {}, admin: false, student: true });
    for (const login of ['alpha', 'unverified']) {
      assert.equal((await call(recording, login, { url: 'https://youtu.be/' + id }, 'PUT')).status, 403);
    }
    for (const url of ['https://youtube.com.example.test/watch?v=' + id, 'http://youtu.be/' + id, 'https://youtu.be/invalid']) {
      assert.equal((await call(recording, 'admin', { url }, 'PUT')).status, 400);
    }
    assert.equal((await call(base + '/unknown', 'admin', { url: 'https://youtu.be/' + id }, 'PUT')).status, 404);
    for (const url of ['https://youtu.be/' + id, 'https://www.youtube.com/watch?v=' + id, 'https://www.youtube.com/live/' + id]) {
      assert.deepEqual(await call(recording, 'admin', { url }, 'PUT'), { status: 200, payload: { videoId: id } });
      assert.deepEqual((await call(base, 'alpha')).payload.videos, { s1c1: id });
    }
    assert.deepEqual(await call(recording, 'admin', { url: null }, 'PUT'), { status: 200, payload: { videoId: null } });
    assert.deepEqual((await call(base, 'alpha')).payload.videos, {});
  });
  await t.test('sin inscripción devuelve 403 aunque tenga sesión', async () => {
    const result = await call('state', 'beta');
    assert.equal(result.status, 403);
  });
  await t.test('inscripción activa da acceso al Workbook propio', async () => {
    const a = await call('state', 'alpha');
    assert.equal(a.status, 200);
    assert.deepEqual(a.payload.workbook, {});
  });
  await t.test('rechaza campos ajenos y límites malformados', async () => {
    const x = await call('workbook', 'alpha', { fields: { role: 'super_admin' } });
    assert.equal(x.status, 400);
    const y = await call('workbook', 'alpha', { fields: { fortalezas: 'A'.repeat(1700) } });
    assert.equal(y.status, 400);
  });
  await t.test('guarda campo individual y persiste al volver a cargar', async () => {
    const posted = await call('workbook', 'alpha', { fields: { fortalezas: 'Comunicación, orden y estrategia' } });
    assert.equal(posted.status, 200);
    const state = await call('state', 'alpha');
    assert.equal(state.payload.workbook.fortalezas, 'Comunicación, orden y estrategia');
  });
  await t.test('chat usa IA e historial vinculado solo al estudiante', async () => {
    const chat = await call('chat', 'alpha', { agentId: 'cerebro-mercado', message: 'Sé organizar procesos' });
    assert.equal(chat.status, 200);
    assert.equal(chat.payload.messages.length, 2);
    assert.equal(chat.payload.messages[0].role, 'user');
    assert.equal(chat.payload.messages[1].role, 'assistant');
    assert.equal(aiCalls.length, 1);
    const state = await call('state', 'alpha');
    assert.equal(state.payload.messages.length, 2);
  });
  await t.test('Agente de Contenido usa avatar y pilares del Workbook', async () => {
    const saved = await call('workbook', 'alpha', {
      fields: { avatar: 'Freelancers con dificultad para organizar sus finanzas', pilares: 'Finanzas personales, presupuestos, ahorro' }
    });
    assert.equal(saved.status, 200);
    const response = await call('chat', 'alpha', {
      agentId: 'contenido', mode: 'pilares', message: 'Ayúdame con cuatro ideas por pilar'
    });
    assert.equal(response.status, 200);
    assert.equal(response.payload.messages.length, 2);
    const lastAI = aiCalls.at(-1) as any;
    assert.match(lastAI.config.systemInstruction, /EXACTAMENTE 4 ideas/);
    const firstContext = lastAI.contents[0].parts[0].text;
    assert.match(firstContext, /Freelancers con dificultad/);
    assert.match(firstContext, /Finanzas personales/);
  });
  await t.test('los modos de Contenido guardan conversaciones separadas entre sí', async () => {
    const pillars = await call('state?agentId=contenido&mode=pilares', 'alpha');
    assert.equal(pillars.status, 200);
    assert.equal(pillars.payload.messages.length, 2);
    const postsBefore = await call('state?agentId=contenido&mode=publicaciones', 'alpha');
    assert.equal(postsBefore.payload.messages.length, 0);
    const response = await call('chat', 'alpha', {
      agentId: 'contenido', mode: 'publicaciones', message: 'Quiero una bio para mi marca'
    });
    assert.equal(response.status, 200);
    const postsAfter = await call('state?agentId=contenido&mode=publicaciones', 'alpha');
    assert.equal(postsAfter.payload.messages.length, 2);
    const ninety = await call('state?agentId=contenido&mode=sistema90', 'alpha');
    assert.equal(ninety.payload.messages.length, 0);
    const market = await call('state', 'alpha');
    assert.equal(market.payload.messages.length, 2);
  });
  await t.test('agente de Contenido mantiene entregables compartidos en Workbook', async () => {
    const result = await call('workbook', 'alpha', {
      fields: { ideasContenido: 'EDUCA: Cómo organizar finanzas; CONECTA: Mi experiencia', publicaciones: 'BIO: Ayudo a freelancers a organizar sus finanzas.' }
    });
    assert.equal(result.status, 200);
    const state = await call('state?agentId=contenido&mode=sistema90', 'alpha');
    assert.match(state.payload.workbook.ideasContenido, /EDUCA/);
    assert.match(state.payload.workbook.publicaciones, /BIO/);
    assert.equal(state.payload.workbook.fortalezas, 'Comunicación, orden y estrategia');
  });
  await t.test('rechaza modos e identificadores desconocidos', async () => {
    assert.equal((await call('chat', 'alpha', { agentId: 'contenido', message: 'Hola' })).status, 400);
    assert.equal((await call('state?agentId=contenido&mode=cualquiera', 'alpha')).status, 400);
    assert.equal((await call('chat', 'alpha', { agentId: 'desconocido', message: 'Hola' })).status, 400);
  });
  await t.test('los cinco asistentes adicionales responden, guardan su entrega y mantienen conversaciones privadas separadas', async () => {
    const additional = [
      ['clase', 'guionClase', 'Diseñador de Clase'],
      ['semilla', 'lanzamientoSemilla', 'Lanzamiento Semilla'],
      ['objeciones', 'practicaObjeciones', 'Práctica de Objeciones'],
      ['testimonios', 'sistemaTestimonios', 'Testimonios y Prueba Social'],
      ['expansion', 'planExpansion', 'Expansor de Oferta']
    ];
    for (const [id, field, name] of additional) {
      assert.equal((await call('chat', 'beta', { agentId: id, message: 'Hola' })).status, 403);
      const reply = await call('chat', 'alpha', { agentId: id, message: 'Trabajemos ' + id });
      assert.equal(reply.status, 200);
      assert.equal(reply.payload.messages.length, 2);
      const config = aiCalls.at(-1) as any;
      assert.ok(config.config.systemInstruction.includes(name));
      const state = await call('state?agentId=' + id, 'alpha');
      assert.equal(state.status, 200);
      assert.equal(state.payload.messages[0].content, 'Trabajemos ' + id);
      assert.deepEqual((await call('state?agentId=' + id, 'admin')).payload.messages, []);
      const saved = await call('workbook', 'alpha', { fields: { [field]: 'Resultado de ' + id } });
      assert.equal(saved.status, 200);
      assert.equal(saved.payload.workbook[field], 'Resultado de ' + id);
    }
    const next = await call('chat', 'alpha', { agentId: 'clase', message: 'Ajustemos el gancho.' });
    assert.equal(next.payload.messages.length, 4);
    assert.equal((await call('state?agentId=semilla', 'alpha')).payload.messages.length, 2);
  });
  const lowOffer = {
    name: 'Finanzas sin caos',
    format: 'Taller online de 90 minutos',
    includes: 'Sesión y plantilla descargable',
    transformation: 'Un presupuesto mensual básico',
    bonus: 'Guía para empezar sin conocimientos previos',
    objection1: 'No tengo tiempo',
    response1: 'Puedes usar la plantilla después del taller',
    objection2: 'No sé de números',
    response2: 'Empezamos con ejemplos sencillos',
    price: 17
  };
  const nextOffer = {
    name: 'Programa Finanzas Claras',
    format: 'Acompañamiento en grupo',
    includes: 'Cuatro encuentros de trabajo',
    transformation: 'Crear un sistema de control mensual',
    reason: 'Pasa del presupuesto inicial a un hábito sostenible',
    price: 68
  };

  await t.test('no guarda ofertas sin Avatar y Ángulo de Oportunidad', async () => {
    const result = await call('offers', 'alpha', { stage: 'lowTicket', experience: 'first', offer: lowOffer });
    assert.equal(result.status, 422);
    assert.match(result.payload.error, /Avatar/);
  });
  await t.test('el Workbook no permite saltarse la validación de precios', async () => {
    const result = await call('workbook', 'alpha', { fields: { ofertaLowTicket: 'Low Ticket: $5000' } });
    assert.equal(result.status, 400);
    const next = await call('workbook', 'alpha', { fields: { ofertaSiguienteNivel: 'Precio: $1' } });
    assert.equal(next.status, 400);
  });
  await t.test('rechaza Siguiente Nivel antes de validar Low Ticket', async () => {
    const result = await call('offers', 'alpha', { stage: 'siguienteNivel', offer: nextOffer });
    assert.equal(result.status, 422);
    assert.match(result.payload.error, /Low Ticket/);
  });
  await t.test('primera venta rechaza precio fuera de USD $7–27', async () => {
    await call('workbook', 'alpha', { fields: {
      avatar: 'Freelancers con dificultad para administrar ingresos',
      anguloOportunidad: 'Ayudo a freelancers a organizar sus finanzas con plantillas sencillas'
    } });
    for (const price of [0, 6.99, 27.01, 100, 17.123, NaN]) {
      const result = await call('offers', 'alpha', { stage: 'lowTicket', experience: 'first', offer: { ...lowOffer, price } });
      assert.equal(result.status, 422, String(price));
    }
    const unknown = await call('offers', 'alpha', { stage: 'lowTicket', experience: 'unknown', offer: lowOffer });
    assert.equal(unknown.status, 422);
  });
  await t.test('primera venta acepta USD $7 y $27 y guarda un resumen canónico', async () => {
    for (const price of [7, 27]) {
      const result = await call('offers', 'alpha', { stage: 'lowTicket', experience: 'first', offer: { ...lowOffer, price } });
      assert.equal(result.status, 200);
      assert.equal(result.payload.offers.lowTicket.price, price);
      assert.match(result.payload.workbook.ofertaLowTicket, /LOW TICKET — OFERTA VALIDADA/);
    }
  });
  await t.test('Siguiente Nivel respeta múltiplo 3–10 y guarda solo después', async () => {
    const tooLow = await call('offers', 'alpha', { stage: 'siguienteNivel', offer: { ...nextOffer, price: 80.72 } });
    assert.equal(tooLow.status, 422); // 27 * 3 = 81
    const tooHigh = await call('offers', 'alpha', { stage: 'siguienteNivel', offer: { ...nextOffer, price: 270.01 } });
    assert.equal(tooHigh.status, 422);
    for (const price of [81, 270]) {
      const result = await call('offers', 'alpha', { stage: 'siguienteNivel', offer: { ...nextOffer, price } });
      assert.equal(result.status, 200);
      assert.equal(result.payload.offers.siguienteNivel.price, price);
      assert.equal(result.payload.offers.siguienteNivel.basedOnLowTicketPrice, 27);
    }
    const state = await call('state?agentId=oferta', 'alpha');
    assert.equal(state.status, 200);
    assert.match(state.payload.workbook.ofertaSiguienteNivel, /SIGUIENTE NIVEL — OFERTA VALIDADA/);
  });
  await t.test('reprecio de Low Ticket invalida Siguiente Nivel previamente aprobado', async () => {
    const revised = await call('offers', 'alpha', { stage: 'lowTicket', experience: 'first', offer: { ...lowOffer, price: 17 } });
    assert.equal(revised.status, 200);
    assert.equal(revised.payload.offers.siguienteNivel, null);
    assert.equal(revised.payload.workbook.ofertaSiguienteNivel, '');
  });
  await t.test('vendedor experimentado respeta USD $27–100', async () => {
    for (const price of [26.99, 100.01]) {
      const result = await call('offers', 'alpha', { stage: 'lowTicket', experience: 'experienced', offer: { ...lowOffer, price } });
      assert.equal(result.status, 422);
    }
    for (const price of [27, 100]) {
      const result = await call('offers', 'alpha', { stage: 'lowTicket', experience: 'experienced', offer: { ...lowOffer, price } });
      assert.equal(result.status, 200);
      assert.equal(result.payload.offers.lowTicket.experience, 'experienced');
    }
  });
  await t.test('Constructor de Oferta comparte los antecedentes pero no los mensajes de otros agentes', async () => {
    const response = await call('chat', 'alpha', { agentId: 'oferta', message: 'Estoy diseñando mi primer taller' });
    assert.equal(response.status, 200);
    assert.equal(response.payload.messages.length, 2);
    const state = await call('state?agentId=oferta', 'alpha');
    assert.equal(state.payload.messages.length, 2);
    assert.match(state.payload.workbook.ofertaLowTicket, /100.00 USD/);
    const market = await call('state', 'alpha');
    assert.equal(market.payload.messages.length, 2);
    const lastAI = aiCalls.at(-1) as any;
    assert.match(lastAI.config.systemInstruction, /entre USD \$7 y \$27/);
    assert.match(lastAI.contents[0].parts[0].text, /freelancers/i);
  });
  await t.test('rechaza identificadores de asistente inexistentes', async () => {
    const x = await call('chat', 'alpha', { agentId: 'constructor-oferta', message: 'Ayúdame' });
    assert.equal(x.status, 400);
  });
  await t.test('un usuario no verificado no puede activar a terceros', async () => {
    const x = await call('admin/enroll', 'unverified', { email: 'beta@example.test' });
    assert.equal(x.status, 403);
  });
  await t.test('rechaza inscripción si el perfil manipula el correo de Firebase Auth', async () => {
    const forged = await call('admin/enroll', 'admin', { email: 'claimed@example.test' });
    assert.equal(forged.status, 409);
    assert.match(forged.payload.error, /no coincide/i);
    assert.equal(store.records.has('rutaCeroEnrollments/spoofed'), false);
  });
  await t.test('el administrador verificado activa otra cuenta', async () => {
    const before = await call('state', 'beta');
    assert.equal(before.status, 403);
    const activate = await call('admin/enroll', 'admin', { email: 'beta@example.test' });
    assert.equal(activate.status, 200);
    const after = await call('state', 'beta');
    assert.equal(after.status, 200);
    assert.deepEqual(after.payload.workbook, {});
    assert.deepEqual(after.payload.messages, []);
  });
});

test('consulta de GHL comprueba correo, ubicación, etiqueta y respuestas ambiguas', async () => {
  const previousToken = process.env.RUTA_CERO_GHL_TOKEN;
  const previousLocation = process.env.RUTA_CERO_GHL_LOCATION_ID;
  process.env.RUTA_CERO_GHL_TOKEN = 'test-only-token';
  process.env.RUTA_CERO_GHL_LOCATION_ID = 'test-location';
  const email = 'persona@example.test';
  const valid = { id: 'contact', email, locationId: 'test-location', tags: [RUTA_CERO_GHL_TAG] };
  function request(body: object, status = 200): typeof fetch {
    return async (url, init) => {
      assert.equal(url, 'https://services.leadconnectorhq.com/contacts/search');
      assert.equal(new Headers(init?.headers).get('Version'), '2021-07-28');
      assert.equal(JSON.parse(init!.body as string).locationId, 'test-location');
      return new Response(JSON.stringify(body), { status });
    };
  }
  try {
    assert.deepEqual(await findApprovedContact(email, request({ contacts: [valid] })),
      { contactId: 'contact', locationId: 'test-location' });
    const denied = [
      { contacts: [] }, { contacts: [valid, valid] }, { contacts: [valid], total: 3 },
      { contacts: [{ ...valid, email: 'otra@example.test' }] },
      { contacts: [{ ...valid, tags: ['rc_g7_nov26'] }] },
      { contacts: [{ ...valid, locationId: 'other-location' }] }
    ];
    for (const result of denied) await assert.rejects(findApprovedContact(email, request(result)), { status: 403 });
    await assert.rejects(findApprovedContact(email, request({ message: 'invalid' })), { status: 503 });
    await assert.rejects(findApprovedContact(email, request({}, 401)), { status: 503 });
    await assert.rejects(findApprovedContact(email, async () => { throw new Error('network'); }), { status: 503 });
    delete process.env.RUTA_CERO_GHL_TOKEN;
    await assert.rejects(findApprovedContact(email, request({ contacts: [valid] })), { status: 503 });
  } finally {
    if (previousToken === undefined) delete process.env.RUTA_CERO_GHL_TOKEN;
    else process.env.RUTA_CERO_GHL_TOKEN = previousToken;
    if (previousLocation === undefined) delete process.env.RUTA_CERO_GHL_LOCATION_ID;
    else process.env.RUTA_CERO_GHL_LOCATION_ID = previousLocation;
  }
});
