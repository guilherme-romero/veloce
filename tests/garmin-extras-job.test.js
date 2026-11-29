'use strict';
// #194 — job DIÁRIO de extras do Garmin (estado de treino, recordes pessoais,
// Hill+Endurance) no scheduler.
//
// O que justifica este arquivo: até a #194 essas três chamadas só existiam na
// rota manual POST /api/garmin/sync-extras, que rodou por último em 26/10. O
// efeito visível foi o card de Hill+Endurance em Insights desaparecer (e com
// ele o modal do Guia do Endurance Score), porque renderScores esconde o card
// quando a janela de 14 dias volta vazia. Nenhum teste pegaria isso: a suíte
// nasce com banco vazio, e o scheduler só quebra em produção, calado.
//
// Dois invariantes aqui valem mais que os outros:
//
// 1. O GUARD. Uma execução do job custa 29 chamadas HTTP (o hill-score do CLI
//    faz 3 por dia pedido). Se o guard parar de funcionar, os dois ticks da
//    hora dobram isso e um loop no ciclo de 30 min faria 1.392/dia — a mesma
//    armadilha que a idade fitness da #186 já pagou.
// 2. A PARIDADE rota ↔ scheduler. O SQL foi extraído para o service para que
//    não existam duas cópias divergindo (o modo de falha da #134/#142). O
//    teste de paridade é o que dá sentido à extração.
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

let h, cookie, scheduler, garmin;
const log = { info() {}, warn() {}, error() {} };

// Stubs: o scheduler e a rota guardam referência ao MÓDULO, então trocar as
// propriedades dele basta — não precisa mexer no cache do require.
let chamadas;
function stubar({ status = [], prs = [], scores = [], readiness = [], falhar = null } = {}) {
  chamadas = { status: 0, prs: 0, scores: 0, readiness: 0 };
  const resp = (nome, valor) => () => {
    chamadas[nome]++;
    return falhar === nome ? Promise.reject(new Error('boom ' + nome)) : Promise.resolve(valor);
  };
  garmin.listTrainingStatus    = resp('status', status);
  garmin.listPersonalRecords   = resp('prs', prs);
  garmin.listFitnessScores     = resp('scores', scores);
  garmin.listTrainingReadiness = resp('readiness', readiness);
}

const ITEM_STATUS = {
  data: '2026-11-28', status: 4, statusFeedback: 'PRODUCTIVE_1',
  loadRatio: 0.9, loadBalance: 'BALANCED', fitnessTrend: 1,
  fitnessTrendSport: 'CYCLING', vo2MaxCycling: 48.2, vo2MaxGeneric: 44.1,
  weeklyTrainingLoad: 320,
};
const ITEM_PR = {
  id: 9001, typeId: 3, status: 'ACTIVE', value: 1234.5, activityId: 777,
  activityName: 'Pedal da manhã', activityType: 'cycling',
  prDate: '2026-11-20', activityDate: '2026-11-20 06:10:00',
};
const ITEM_SCORE = {
  data: '2026-11-27', hillScore: null, hillClassification: null,
  enduranceScore: 4590, enduranceClassification: 5,
  enduranceGaugeLower: 0, enduranceGaugeUpper: 10000, vo2Max: 48.2,
};

test.before(() => {
  h = buildTestApp();
  cookie = h.authCookie();
  // require DEPOIS do buildTestApp (server/config é singleton e exige o .env
  // que o harness injeta).
  scheduler = require('../server/scheduler.js');
  garmin = require('../server/services/garmin.js');
});
test.after(() => cleanup(h));

function limpar(db) {
  db.exec('DELETE FROM garmin_training_status; DELETE FROM garmin_personal_records; DELETE FROM garmin_fitness_scores');
  db.prepare('UPDATE garmin_sync_meta SET extras_last_sync = NULL WHERE id = 1').run();
}

test('syncGarminExtras: grava as três tabelas e marca extras_last_sync', async () => {
  const db = h.app.db;
  limpar(db);
  stubar({ status: [ITEM_STATUS], prs: [ITEM_PR], scores: [ITEM_SCORE] });

  await scheduler.syncGarminExtras(db, log);

  const st = db.prepare('SELECT * FROM garmin_training_status WHERE data = ?').get('2026-11-28');
  assert.equal(st.status_code, 4);
  assert.equal(st.status_label, 'PRODUCTIVE', 'código numérico virou rótulo por TS_LABELS');
  assert.equal(st.vo2max_cycling, 48.2);

  const pr = db.prepare('SELECT * FROM garmin_personal_records WHERE id = ?').get(9001);
  assert.equal(pr.valor, 1234.5, 'o campo `value` do CLI vira a coluna `valor`');
  assert.equal(pr.activity_name, 'Pedal da manhã');

  const sc = db.prepare('SELECT * FROM garmin_fitness_scores WHERE data = ?').get('2026-11-27');
  assert.equal(sc.endurance_score, 4590, 'o endurance que o card de Insights precisa para aparecer');
  assert.equal(sc.hill_score, null, 'hillScore null vem da Garmin e é gravado como null, não 0');

  assert.ok(garmin.lerExtrasSync(db), 'extras_last_sync gravado — é o guard e a telemetria');
});

test('extrasRodouHoje: true depois do job, false com marca de ontem', async () => {
  const db = h.app.db;
  limpar(db);
  stubar({ status: [ITEM_STATUS] });
  await scheduler.syncGarminExtras(db, log);
  assert.equal(scheduler.extrasRodouHoje(db), true);

  const ontem = new Date(Date.now() - 86400_000).toISOString();
  garmin.marcarExtrasSync(db, ontem);
  assert.equal(scheduler.extrasRodouHoje(db), false, 'marca de ontem precisa liberar o job de hoje');

  // Sem marca nenhuma o job roda: o modo de falha certo é rodar, não nunca.
  db.prepare('UPDATE garmin_sync_meta SET extras_last_sync = NULL WHERE id = 1').run();
  assert.equal(scheduler.extrasRodouHoje(db), false);
  // Lixo na coluna não pode travar o job para sempre.
  garmin.marcarExtrasSync(db, 'nao-e-data');
  assert.equal(scheduler.extrasRodouHoje(db), false, 'data inválida não pode virar "já rodou"');
});

test('syncGarminExtras: falha de uma chamada não custa as outras', async () => {
  const db = h.app.db;
  limpar(db);
  stubar({ status: [ITEM_STATUS], prs: [ITEM_PR], scores: [ITEM_SCORE], falhar: 'prs' });

  await scheduler.syncGarminExtras(db, log);

  assert.equal(db.prepare('SELECT COUNT(*) n FROM garmin_personal_records').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM garmin_training_status').get().n, 1, 'o status entrou mesmo com o PR falhando');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM garmin_fitness_scores').get().n, 1, 'o score entrou mesmo com o PR falhando');
});

test('fitness score: upsert sem vo2Max PRESERVA o valor já gravado', async () => {
  // O COALESCE(excluded.vo2_max, vo2_max) sobreviveu à extração do SQL para o
  // service. A Garmin não devolve max_metrics todo dia, e sem o COALESCE o
  // sync do dia seguinte apagaria o histórico de VO2max.
  const db = h.app.db;
  limpar(db);
  stubar({ scores: [ITEM_SCORE] });
  await scheduler.syncGarminExtras(db, log);
  assert.equal(db.prepare('SELECT vo2_max v FROM garmin_fitness_scores WHERE data=?').get('2026-11-27').v, 48.2);

  stubar({ scores: [{ ...ITEM_SCORE, vo2Max: null, enduranceScore: 4600 }] });
  await scheduler.syncGarminExtras(db, log);
  const row = db.prepare('SELECT * FROM garmin_fitness_scores WHERE data=?').get('2026-11-27');
  assert.equal(row.endurance_score, 4600, 'o que veio sobrescreve');
  assert.equal(row.vo2_max, 48.2, 'o que não veio é preservado');
});

test('bindTrainingStatus: status em string passa direto, sem code', () => {
  // O CLI pode devolver o rótulo em vez do código (payloads antigos e o
  // caminho da Personal API). Virar null seria perder o dado.
  const b = garmin.bindTrainingStatus({ data: '2026-11-01', status: 'MAINTAINING' });
  assert.equal(b.status_code, null);
  assert.equal(b.status_label, 'MAINTAINING');
  // Código fora do mapa não inventa rótulo.
  assert.equal(garmin.bindTrainingStatus({ data: 'x', status: 99 }).status_label, null);
});

test('paridade: rota e scheduler escrevem linhas IDÊNTICAS', async () => {
  const db = h.app.db;
  const SNAP = () => ({
    status: db.prepare('SELECT * FROM garmin_training_status ORDER BY data').all(),
    prs:    db.prepare('SELECT * FROM garmin_personal_records ORDER BY id').all(),
    scores: db.prepare('SELECT * FROM garmin_fitness_scores ORDER BY data').all(),
    readiness: db.prepare('SELECT * FROM garmin_training_readiness ORDER BY data').all(),
  });
  const ITEM_READINESS = {
    data: '2026-11-28', score: 72, level: 'HIGH', feedbackShort: 'READY_NOW',
    sleepScore: 81, sleepScoreFactorPercent: 30, recoveryTime: 120,
    hrvWeeklyAverage: 55, stressHistoryFactorPercent: 10,
  };
  const itens = { status: [ITEM_STATUS], prs: [ITEM_PR], scores: [ITEM_SCORE], readiness: [ITEM_READINESS] };

  limpar(db);
  db.exec('DELETE FROM garmin_training_readiness');
  stubar(itens);
  await scheduler.syncGarminExtras(db, log);
  // O job não sincroniza readiness (isso segue no ciclo de 30 min), então a
  // paridade do readiness é medida pelo caminho do scheduler que o faz.
  const upR = db.prepare(garmin.READINESS_UPSERT_SQL);
  upR.run(garmin.bindReadiness(ITEM_READINESS));
  const viaScheduler = SNAP();

  limpar(db);
  db.exec('DELETE FROM garmin_training_readiness');
  stubar(itens);
  const res = await h.app.inject({
    method: 'POST', url: '/api/garmin/sync-extras',
    headers: { cookie }, payload: { days: 7 },
  });
  assert.equal(res.statusCode, 200);
  const viaRota = SNAP();

  assert.deepEqual(viaRota.status, viaScheduler.status);
  assert.deepEqual(viaRota.prs, viaScheduler.prs);
  assert.deepEqual(viaRota.scores, viaScheduler.scores);
  assert.deepEqual(viaRota.readiness, viaScheduler.readiness);
  assert.ok(garmin.lerExtrasSync(db), 'a rota também marca o sync — um backfill manual dispensa o job do dia');
});

test('POST /api/garmin/sync-extras exige autenticação', async () => {
  // O webroot do nginx é público (BUG-072): toda rota precisa do gate.
  const res = await h.app.inject({ method: 'POST', url: '/api/garmin/sync-extras', payload: { days: 7 } });
  assert.equal(res.statusCode, 401);
});
