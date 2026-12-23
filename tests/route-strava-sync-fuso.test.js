'use strict';
/* POST /api/strava/sync de ponta a ponta, com a hora local no limite (#355).
 *
 * Complementa `tests/strava-fuso-unico.test.js`, que mede a função isolada.
 * Aqui o que se prova é o efeito no BANCO: a atividade que só tem `start_date`
 * + `utc_offset` precisa aterrissar no `data_inicio` do dia local — e a que não
 * tem como saber a hora local precisa ser IGNORADA, não gravada deslocada.
 *
 * Com o fallback antigo (`a.start_date_local || a.start_date`) o segundo caso
 * entrava com três horas a mais e, passando da meia-noite UTC, no dia seguinte.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness');

// Env e app ANTES de requerer o service: config e db/init são singletons.
const h = buildTestApp();
const strava = require('../server/services/strava.js');
const Database = require(require.resolve('better-sqlite3', {
  paths: [require('path').join(__dirname, '..', 'server')],
}));

const ATIVIDADES = [
  // 1) O caso normal: o Strava mandou a hora local, ela é usada como está.
  {
    id: 1001, name: 'Pedal da tarde', type: 'Ride',
    start_date_local: '2026-06-30T16:21:15Z',
    start_date:       '2026-06-30T19:21:15Z',
    utc_offset: -10800, distance: 20000, moving_time: 3600, elapsed_time: 3700,
  },
  // 2) Sem hora local, mas com offset: 21:30 local = 00:30 UTC do dia seguinte.
  //    O dia certo é 30/06. Era AQUI que o fallback errava.
  {
    id: 1002, name: 'Pedal da noite', type: 'Ride',
    start_date: '2026-07-01T00:30:00Z',
    utc_offset: -10800, distance: 15000, moving_time: 2700, elapsed_time: 2800,
  },
  // 3) Sem hora local e sem offset: impossível saber. Tem de ser ignorada.
  {
    id: 1003, name: 'Pedal sem fuso', type: 'Ride',
    start_date: '2026-07-02T00:30:00Z',
    distance: 10000, moving_time: 1800, elapsed_time: 1900,
  },
];

test.after(async () => { await cleanup(h); });

test('sync grava hora local, converte pelo offset e ignora o indecidível', async () => {
  strava.isConfigured = () => true;
  strava.listActivities = async () => ATIVIDADES;

  const res = await h.app.inject({
    method: 'POST', url: '/api/strava/sync',
    headers: { cookie: h.authCookie() },
    payload: { days: 30 },
  });
  assert.strictEqual(res.statusCode, 200, res.body);
  const body = res.json();
  assert.strictEqual(body.imported, 2, 'duas gravadas');
  assert.strictEqual(body.ignoradas, 1, 'a sem fuso é contada, não silenciada');

  const db = new Database(h.dbPath, { readonly: true });
  const linhas = db.prepare(
    'SELECT id_strava, data_inicio, inicio_iso FROM strava_activities ORDER BY id_strava'
  ).all();
  db.close();

  assert.strictEqual(linhas.length, 2);
  assert.deepStrictEqual(linhas[0], {
    id_strava: 1001, data_inicio: '2026-06-30', inicio_iso: '2026-06-30T16:21:15Z',
  });
  assert.deepStrictEqual(linhas[1], {
    id_strava: 1002, data_inicio: '2026-06-30', inicio_iso: '2026-06-30T21:30:00Z',
  }, 'o pedal das 21h30 pertence ao dia 30, não ao 1º de julho');
  assert.ok(
    !linhas.some((l) => l.id_strava === 1003),
    'atividade sem hora local decidível não pode ser gravada deslocada'
  );
});
