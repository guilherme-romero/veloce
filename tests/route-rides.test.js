'use strict';
/* Integração de /api/rides — e do engate dela com a fila do Google Calendar.
 *
 * ⚠️ A rota de passeios NÃO tinha teste de integração até aqui, apesar de ser
 * a porta de cinco caminhos de escrita (desktop, mobile, recorrência semanal,
 * import de backup e o DELETE das duas telas). Os casos de 400/404/409 abaixo
 * fixam o contrato que já existia; os de calendário cobrem o que esta mudança
 * acrescentou.
 *
 * O invariante que mais importa: **o passeio é o produto, o calendário é
 * acessório**. Nenhuma falha de Google, nenhuma ausência de credencial e
 * nenhuma data podre pode mudar a resposta de /api/rides.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

let h, cookie, gcal, outbox;
// O que o cliente do Google recebeu — stubado, nada vai à rede.
let chamadas;

test.before(async () => {
  h = buildTestApp();
  cookie = h.authCookie();
  await h.app.ready();
  gcal = require('../server/services/google-calendar.js');
  outbox = require('../server/services/calendar-outbox.js');
  // Stub por PROPRIEDADE do módulo: o outbox guarda a referência do módulo,
  // então trocar as funções basta — sem mexer no require.cache.
  gcal.isConfigured = () => true;
  gcal.contaDeServico = () => 'veloce-bot@exemplo.iam.gserviceaccount.com';
  gcal.upsertEvent = (ev) => { chamadas.upsert.push(ev); return Promise.resolve(ev.id); };
  gcal.deleteEvent = (id) => { chamadas.delete.push(id); return Promise.resolve(true); };
});
test.beforeEach(() => {
  chamadas = { upsert: [], delete: [] };
  outbox._reset();
});
test.after(async () => { await cleanup(h); });

const amanha = () => {
  const d = new Date(); d.setDate(d.getDate() + 1);
  return d.toISOString().slice(0, 10);
};
const inj = (opts) => h.app.inject({ headers: { cookie }, ...opts });
const novoRide = (over = {}) => ({
  id: 'ride_' + Math.random().toString(36).slice(2),
  data: amanha(), destino: 'Serra do Japi', distancia: 42, altitude: 600,
  horaInicio: '07:00', tempoEstimado: '2h', dificuldade: 'media', ...over,
});

/** Lê a fila direto do banco do app. */
function fila() {
  return h.app.db.prepare('SELECT * FROM calendar_outbox').all();
}
function ligarToggle(ligado) {
  h.app.db.prepare(`INSERT INTO user_profile (id, payload) VALUES (1, ?)
    ON CONFLICT(id) DO UPDATE SET payload = excluded.payload`)
    .run(JSON.stringify({ nome: 'Tester', googleCalendarSync: ligado }));
}
function limparFila() { h.app.db.prepare('DELETE FROM calendar_outbox').run(); }

/* ── O contrato que já existia ───────────────────────────────────────── */

test('os quatro verbos exigem sessão', async () => {
  for (const [method, url] of [['GET', '/api/rides'], ['POST', '/api/rides'],
    ['PUT', '/api/rides/x'], ['DELETE', '/api/rides/x']]) {
    const r = await h.app.inject({ method, url, payload: method === 'GET' ? undefined : {} });
    assert.equal(r.statusCode, 401, `${method} ${url} sem cookie`);
  }
});

test('POST sem id ou sem data dá 400', async () => {
  for (const payload of [{ data: amanha() }, { id: 'ride_x' }, {}]) {
    const r = await inj({ method: 'POST', url: '/api/rides', payload });
    assert.equal(r.statusCode, 400);
  }
});

test('POST do mesmo id duas vezes dá 409', async () => {
  const ride = novoRide();
  assert.equal((await inj({ method: 'POST', url: '/api/rides', payload: ride })).statusCode, 201);
  assert.equal((await inj({ method: 'POST', url: '/api/rides', payload: ride })).statusCode, 409);
});

test('PUT e DELETE de passeio inexistente dão 404', async () => {
  assert.equal((await inj({ method: 'PUT', url: '/api/rides/nao-existe', payload: { destino: 'x' } })).statusCode, 404);
  assert.equal((await inj({ method: 'DELETE', url: '/api/rides/nao-existe' })).statusCode, 404);
});

test('PUT é patch parcial e preserva o que não veio', async () => {
  const ride = novoRide({ destino: 'Antes', distancia: 42 });
  await inj({ method: 'POST', url: '/api/rides', payload: ride });
  const r = await inj({ method: 'PUT', url: `/api/rides/${ride.id}`, payload: { destino: 'Depois' } });
  assert.equal(r.statusCode, 200);
  const body = r.json();
  assert.equal(body.destino, 'Depois');
  assert.equal(body.distancia, 42, 'o campo que não veio no patch continua');
});

test('GET devolve ordenado por data', async () => {
  limparFila();
  const r = await inj({ method: 'GET', url: '/api/rides' });
  const datas = r.json().map((x) => x.data);
  assert.deepEqual(datas, [...datas].sort(), 'a rota ordena por data ASC');
});

/* ── Com o calendário DESLIGADO (o default) ──────────────────────────── */

test('toggle desligado: as rotas funcionam e nada é enfileirado', async () => {
  ligarToggle(false);
  limparFila();
  const ride = novoRide();
  assert.equal((await inj({ method: 'POST', url: '/api/rides', payload: ride })).statusCode, 201);
  await inj({ method: 'PUT', url: `/api/rides/${ride.id}`, payload: { destino: 'z' } });
  await inj({ method: 'DELETE', url: `/api/rides/${ride.id}` });
  assert.equal(fila().length, 0, 'opt-in: sem o toggle, a integração não existe');
});

test('sem credencial no servidor também não enfileira', async () => {
  ligarToggle(true);
  limparFila();
  const real = gcal.isConfigured;
  gcal.isConfigured = () => false;
  try {
    const ride = novoRide();
    assert.equal((await inj({ method: 'POST', url: '/api/rides', payload: ride })).statusCode, 201);
    assert.equal(fila().length, 0);
  } finally { gcal.isConfigured = real; }
});

/* ── Com o calendário LIGADO ─────────────────────────────────────────── */

test('POST enfileira um upsert', async () => {
  ligarToggle(true);
  limparFila();
  const ride = novoRide();
  const r = await inj({ method: 'POST', url: '/api/rides', payload: ride });
  assert.equal(r.statusCode, 201);
  const linhas = fila();
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].ride_id, ride.id);
  assert.equal(linhas[0].op, 'upsert');
});

test('PUT enfileira, e as duas operações colapsam numa linha', async () => {
  ligarToggle(true);
  limparFila();
  const ride = novoRide();
  await inj({ method: 'POST', url: '/api/rides', payload: ride });
  await inj({ method: 'PUT', url: `/api/rides/${ride.id}`, payload: { destino: 'Outro' } });
  assert.equal(fila().length, 1, 'ride_id é PRIMARY KEY: o último estado ganha');
});

test('DELETE enfileira um delete', async () => {
  ligarToggle(true);
  limparFila();
  const ride = novoRide();
  await inj({ method: 'POST', url: '/api/rides', payload: ride });
  await inj({ method: 'DELETE', url: `/api/rides/${ride.id}` });
  const linhas = fila();
  assert.equal(linhas.length, 1);
  assert.equal(linhas[0].op, 'delete');
});

test('DELETE que dá 404 NÃO enfileira nada', async () => {
  ligarToggle(true);
  limparFila();
  await inj({ method: 'DELETE', url: '/api/rides/nunca-existiu' });
  assert.equal(fila().length, 0, 'apagar evento de passeio que nunca existiu é ruído');
});

test('POST de passeio no passado não enfileira — e responde 201 igual', async () => {
  ligarToggle(true);
  limparFila();
  const r = await inj({ method: 'POST', url: '/api/rides', payload: novoRide({ data: '2025-02-10' }) });
  assert.equal(r.statusCode, 201, 'o passeio entra no app normalmente');
  assert.equal(fila().length, 0, 'só o calendário é que não recebe histórico');
});

test('POST com data malformada responde 201 e não enfileira', async () => {
  ligarToggle(true);
  limparFila();
  // A rota não valida formato de data, e isto é deliberado: mexer no
  // contrato quebraria o import de backup legado. O calendário simplesmente
  // não sincroniza o que não sabe traduzir.
  const r = await inj({ method: 'POST', url: '/api/rides', payload: novoRide({ data: '10/02/2026' }) });
  assert.equal(r.statusCode, 201);
  assert.equal(r.json().data, '10/02/2026', 'o valor chega ao banco como antes');
  assert.equal(fila().length, 0);
});

/* ── O invariante central ────────────────────────────────────────────── */

test('falha ao enfileirar NÃO altera a resposta da rota', async () => {
  ligarToggle(true);
  limparFila();
  const real = outbox.enfileirar;
  outbox.enfileirar = () => { throw new Error('banco em chamas'); };
  try {
    const ride = novoRide();
    const post = await inj({ method: 'POST', url: '/api/rides', payload: ride });
    assert.equal(post.statusCode, 201, 'o passeio é o produto; o calendário é acessório');
    const put = await inj({ method: 'PUT', url: `/api/rides/${ride.id}`, payload: { destino: 'q' } });
    assert.equal(put.statusCode, 200);
    const del = await inj({ method: 'DELETE', url: `/api/rides/${ride.id}` });
    assert.equal(del.statusCode, 200);
  } finally { outbox.enfileirar = real; }
});

/* ── /api/calendar ──────────────────────────────────────────────────── */

test('o status exige sessão e não vaza texto do Google', async () => {
  assert.equal((await h.app.inject({ method: 'GET', url: '/api/calendar/status' })).statusCode, 401);
  ligarToggle(true);
  const r = await inj({ method: 'GET', url: '/api/calendar/status' });
  assert.equal(r.statusCode, 200);
  const s = r.json();
  assert.equal(s.ligado, true);
  assert.equal(typeof s.pendentes, 'number');
  assert.equal(typeof s.mortos, 'number');
  assert.ok('lastOkAt' in s && 'calendarioId' in s);
});

test('resync enfileira os futuros; desligado devolve 503', async () => {
  ligarToggle(true);
  limparFila();
  const r = await inj({ method: 'POST', url: '/api/calendar/resync' });
  assert.equal(r.statusCode, 200);
  assert.ok(r.json().enfileirados >= 1, 'há passeios futuros criados pelos casos acima');

  ligarToggle(false);
  const off = await inj({ method: 'POST', url: '/api/calendar/resync' });
  assert.equal(off.statusCode, 503, 'falta de configuração não é erro do cliente');
});

test('a drenagem entrega o que a rota enfileirou', async () => {
  ligarToggle(true);
  limparFila();
  const ride = novoRide();
  await inj({ method: 'POST', url: '/api/rides', payload: ride });
  await outbox.drenar(h.app.db, { info() {}, warn() {}, error() {} });
  assert.equal(chamadas.upsert.length, 1);
  assert.equal(fila().length, 0);
});
