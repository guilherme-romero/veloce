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

/* ⚠️ Um IP por chamada: desde a #360 a rota `sync-extras` declara
   `rateLimit max: 3/min`, e este arquivo faz 5 POSTs. Sem buckets distintos, a
   quarta volta 429 e `body.completo` chega `undefined` — o teste leria "o dado
   não chegou inteiro" onde o servidor nem processou. O `keyGenerator` de
   `server/index.js:107` usa `cf-connecting-ip` quando é um IP válido. */
let _seqIp = 0;
const ipProprio = () => `10.9.${(++_seqIp >> 8) & 255}.${_seqIp & 255}`;

let h, cookie, scheduler, garmin;
const log = { info() {}, warn() {}, error() {} };

// Stubs: o scheduler e a rota guardam referência ao MÓDULO, então trocar as
// propriedades dele basta — não precisa mexer no cache do require.
let chamadas;
function stubar({ status = [], prs = [], scores = [], readiness = [], falhar = null } = {}) {
  chamadas = { status: 0, prs: 0, scores: 0, readiness: 0 };
  // `falhar` aceita string ou lista: o cenário de produção de 02–05/12/2026
  // foi as TRÊS falharem juntas (venv do conector Python quebrado).
  const quebradas = falhar == null ? [] : (Array.isArray(falhar) ? falhar : [falhar]);
  const resp = (nome, valor) => () => {
    chamadas[nome]++;
    return quebradas.includes(nome) ? Promise.reject(new Error('boom ' + nome)) : Promise.resolve(valor);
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
  /* ⚠️ `imported_at` SAI da comparação, e não é conveniência: era o flake da
     #235, que reprovava este teste ~1 em 3 e levou PR alheia com ele. O
     schema o define como `DEFAULT CURRENT_TIMESTAMP`, que no SQLite tem
     resolução de SEGUNDO — quando um segundo virava entre a escrita do
     scheduler e a da rota, o deep-equal falhava em
     `"...14:45:07" vs "...14:45:08"`, nada a ver com a lógica que este teste
     existe para proteger. Ele é carimbo de ingestão, não dado do domínio: a
     paridade que importa é a dos campos que vêm da Garmin. Não o traga de
     volta "para comparar tudo". */
  const semCarimbo = (linhas) => linhas.map(({ imported_at, ...resto }) => resto);
  const SNAP = () => ({
    status: semCarimbo(db.prepare('SELECT * FROM garmin_training_status ORDER BY data').all()),
    prs:    semCarimbo(db.prepare('SELECT * FROM garmin_personal_records ORDER BY id').all()),
    scores: semCarimbo(db.prepare('SELECT * FROM garmin_fitness_scores ORDER BY data').all()),
    readiness: semCarimbo(db.prepare('SELECT * FROM garmin_training_readiness ORDER BY data').all()),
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
    headers: { cookie, 'cf-connecting-ip': ipProprio() }, payload: { days: 7 },
  });
  assert.equal(res.statusCode, 200);
  const viaRota = SNAP();

  // Guarda do flake da #235: se alguém trouxer `imported_at` de volta para a
  // comparação, é AQUI que fica claro, em vez de o teste voltar a reprovar 1
  // em 3 por causa do segundo que virou.
  for (const [tabela, linhas] of Object.entries(viaRota)) {
    for (const linha of linhas) {
      assert.ok(!('imported_at' in linha),
        `${tabela}: o carimbo de ingestão não entra na paridade (#235)`);
    }
  }
  assert.ok(db.prepare('SELECT imported_at FROM garmin_training_status').get().imported_at,
    'e o carimbo continua sendo gravado no banco — só não é comparado');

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

/* ── O carimbo deixa de mentir ─────────────────────────────────────────
 *
 * Defeito encontrado em produção em 05/12/2026, depois de três dias ativo. O
 * `apt upgrade` de 02/12 trocou o Python 3.12 → 3.14 e deixou o venv do
 * conector órfão; as três chamadas de extras passaram a falhar com
 * `No module named 'garminconnect'`. Como cada uma tinha `.catch(() => [])` e
 * o `marcarExtrasSync` rodava INCONDICIONALMENTE depois, `extras_last_sync`
 * foi gravado todo dia às 7h durante os três dias em que NADA chegou.
 *
 * O dano tem duas camadas, e a segunda é a pior:
 *   1. a telemetria mentiu — investigando o incidente, `extras_last_sync` "de
 *      hoje" foi o que me fez descartar o job de extras como suspeito;
 *   2. o carimbo É o guard de dedup (`extrasRodouHoje`), então carimbar uma
 *      falha SUPRIMIA a própria retentativa. O job se auto-silenciava.
 *
 * O `[]` por chamada continua certo (uma falha de PR não pode custar o score
 * do dia). O que estava errado era descartar a informação de que falhou.
 */

test('falha nas três: NÃO carimba — era o que silenciava o job por dias', async () => {
  const db = h.app.db;
  limpar(db);
  stubar({ status: [ITEM_STATUS], prs: [ITEM_PR], scores: [ITEM_SCORE],
           falhar: ['status', 'prs', 'scores'] });

  const r = await scheduler.syncGarminExtras(db, log);

  assert.equal(garmin.lerExtrasSync(db), null,
    'o carimbo cego aqui dizia "sincronizado hoje" com zero dado no banco');
  assert.equal(r.completo, false);
  assert.equal(r.falhas.length, 3, 'as três falhas são reportadas, não engolidas');
});

test('sem carimbo, a RETENTATIVA sobrevive — o tick de :30 ainda roda', async () => {
  // A consequência que fecha o ciclo: extrasRodouHoje lê o carimbo. Se a falha
  // carimbasse, o segundo tick da hora pularia e o dia inteiro ficava perdido
  // com UMA falha transitória.
  const db = h.app.db;
  limpar(db);
  stubar({ scores: [ITEM_SCORE], falhar: ['scores'] });

  await scheduler.syncGarminExtras(db, log);

  assert.equal(scheduler.extrasRodouHoje(db), false,
    'falhou ⇒ o job precisa continuar elegível no tick de :30');
});

test('falha parcial: grava o que veio E não carimba', async () => {
  // As duas metades juntas. O dado que chegou não se perde (resiliência da
  // #194), e o carimbo não afirma frescor que os scores não têm.
  const db = h.app.db;
  limpar(db);
  stubar({ status: [ITEM_STATUS], prs: [ITEM_PR], scores: [ITEM_SCORE], falhar: 'scores' });

  const r = await scheduler.syncGarminExtras(db, log);

  assert.equal(db.prepare('SELECT COUNT(*) n FROM garmin_training_status').get().n, 1,
    'o status entrou — falha de um não custa os outros');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM garmin_fitness_scores').get().n, 0);
  assert.equal(garmin.lerExtrasSync(db), null, 'incompleto não carimba');
  assert.equal(r.completo, false);
  // Objeto desde a #358 — a `mensagem` fica no log, não na resposta.
  assert.deepEqual(r.falhas.map((f) => f.nome), ['scores'], 'a falha é NOMEADA');
});

test('falha NÃO avança um carimbo antigo (não basta "não gravar")', async () => {
  // Um carimbo de ontem tem de CONTINUAR sendo de ontem. Se a falha o
  // empurrasse para hoje, extrasRodouHoje voltaria a suprimir o job — o mesmo
  // defeito por outro caminho.
  const db = h.app.db;
  limpar(db);
  const ontem = new Date(Date.now() - 86400_000).toISOString();
  garmin.marcarExtrasSync(db, ontem);
  stubar({ falhar: ['status', 'prs', 'scores'] });

  await scheduler.syncGarminExtras(db, log);

  assert.equal(garmin.lerExtrasSync(db), ontem, 'o carimbo antigo fica intacto');
  assert.equal(scheduler.extrasRodouHoje(db), false, 'e o job segue elegível hoje');
});

test('VAZIO não é falha: três listas vazias CARIMBAM', async () => {
  // A distinção que o `.catch(() => [])` destruía. `listPersonalRecords`
  // devolver [] é legítimo (nenhum recorde novo) e significa "consultei, não
  // há nada" — isso é um sync bem-sucedido e tem de carimbar. Se este teste
  // falhar, a correção virou o defeito oposto: o job nunca mais carimba em dia
  // calmo e passa a repetir as 29 chamadas todo dia no tick de :30.
  const db = h.app.db;
  limpar(db);
  stubar({ status: [], prs: [], scores: [] });

  const r = await scheduler.syncGarminExtras(db, log);

  assert.ok(garmin.lerExtrasSync(db), 'consultar e não achar nada é sucesso');
  assert.equal(r.completo, true);
  assert.deepEqual(r.falhas, []);
});

test('coletarExtras: separa falha de vazio e nomeia a chave quebrada', async () => {
  const { dados, falhas } = await garmin.coletarExtras({
    boa:   async () => [1, 2],
    vazia: async () => [],
    ruim:  async () => { throw new Error('explodiu'); },
  });
  assert.deepEqual(dados.boa, [1, 2]);
  assert.deepEqual(dados.vazia, [], 'vazio legítimo passa como vazio');
  assert.deepEqual(dados.ruim, [], 'falha também devolve [] — a resiliência fica');
  assert.equal(falhas.length, 1, 'mas AGORA ela aparece');
  assert.equal(falhas[0].nome, 'ruim', 'com o nome da chamada');
  assert.equal(falhas[0].mensagem, 'explodiu', 'e a mensagem, que vai para o LOG');
  assert.ok(falhas[0].causa, 'classificada, para a resposta poder dizer o tipo sem vazar o stderr');
});

/* ── A rota: mesma regra, mesmo motivo ────────────────────────────────── */

test('rota sync-extras: falha ⇒ completo:false, sem carimbo, ok ainda true', async () => {
  // A rota tinha o defeito idêntico, e nela é pior: um backfill manual que
  // falha no meio carimbaria, e o carimbo suprimiria o job automático do dia —
  // somando o buraco ao silêncio.
  const db = h.app.db;
  limpar(db);
  stubar({ readiness: [], status: [ITEM_STATUS], prs: [ITEM_PR], scores: [ITEM_SCORE],
           falhar: ['scores'] });

  const res = await h.app.inject({
    method: 'POST', url: '/api/garmin/sync-extras',
    headers: { cookie, 'cf-connecting-ip': ipProprio() }, payload: { days: 7 },
  });
  const body = res.json();

  assert.equal(res.statusCode, 200);
  assert.equal(body.ok, true,
    'a REQUISIÇÃO funcionou — js/garmin.js:340 e js/backup.js:477 julgam o passo por .error');
  assert.equal(body.completo, false, 'quem quer saber se o dado chegou inteiro lê isto');
  /* A resposta traz `{ nome, causa }` e NÃO a mensagem: era por ela que o
     stderr do Python — traceback com caminhos de /home/prod — chegava ao
     navegador (#358). */
  assert.deepEqual(body.falhas.map((f) => f.nome), ['scores']);
  assert.ok(body.falhas.every((f) => f.mensagem === undefined),
    'a mensagem crua não pode voltar ao cliente');
  assert.equal(body.status, 1, 'o que veio foi gravado e contado');
  assert.equal(garmin.lerExtrasSync(db), null, 'e não carimbou');
});

test('rota sync-extras: tudo OK ⇒ completo:true e carimba', async () => {
  const db = h.app.db;
  limpar(db);
  stubar({ readiness: [], status: [ITEM_STATUS], prs: [ITEM_PR], scores: [ITEM_SCORE] });

  const body = (await h.app.inject({
    method: 'POST', url: '/api/garmin/sync-extras',
    headers: { cookie, 'cf-connecting-ip': ipProprio() }, payload: { days: 7 },
  })).json();

  assert.equal(body.completo, true);
  assert.deepEqual(body.falhas, []);
  assert.ok(garmin.lerExtrasSync(db), 'backfill manual completo dispensa o job do dia');
});

test('paridade do TRATAMENTO DE ERRO: rota e job decidem o carimbo igual', async () => {
  // A #194 extraiu o SQL para o service para não haver duas cópias divergindo.
  // O tratamento de erro era a parte ainda duplicada — e divergir aqui é como
  // o defeito sobreviveria pela metade.
  const db = h.app.db;
  const cenario = { status: [ITEM_STATUS], prs: [ITEM_PR], scores: [ITEM_SCORE], falhar: ['prs'] };

  limpar(db);
  stubar(cenario);
  const viaJob = await scheduler.syncGarminExtras(db, log);
  const carimboJob = garmin.lerExtrasSync(db);

  limpar(db);
  stubar({ ...cenario, readiness: [] });
  const viaRota = (await h.app.inject({
    method: 'POST', url: '/api/garmin/sync-extras',
    headers: { cookie, 'cf-connecting-ip': ipProprio() }, payload: { days: 7 },
  })).json();
  const carimboRota = garmin.lerExtrasSync(db);

  assert.equal(viaJob.completo, viaRota.completo, 'mesmo veredito de completude');
  assert.equal(carimboJob, carimboRota, 'e mesma decisão de carimbo (ambos null)');
  assert.equal(carimboJob, null);
});
