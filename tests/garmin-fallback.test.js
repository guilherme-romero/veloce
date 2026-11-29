'use strict';
// A costura de dois provedores em services/garmin.js (#186): quando a Garmin
// Connect Personal API atende e quando o conector Python assume.
//
// Aqui o services/garmin.js é o REAL. O que é falseado são as duas pontas:
// o módulo garmin-personal (pelo require.cache) e o child_process.spawn, para
// não subir Python de verdade. O `_spawnCli` real continua no caminho, então
// o parse do stdout também é exercitado.
const test   = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.GARMIN_EMAIL = 'tester@exemplo.com';
process.env.GARMIN_PASSWORD = 'senha-ficticia';

/* ── Falso spawn: conta invocações e devolve JSON canned ─────────────── */
const cp = require('node:child_process');
const spawnOriginal = cp.spawn;
let spawns = [];
let saidaCli = { items: [{ data: '2026-11-25', passos: 1, _origem: 'python' }] };

cp.spawn = (bin, args) => {
  // args[0] é o caminho do garmin_cli.py; guardamos só os argumentos do CLI.
  spawns.push(args.slice(1));
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from(JSON.stringify(saidaCli)));
    child.emit('close', 0);
  });
  return child;
};

/* ── Falso garmin-personal, instalado no require.cache ───────────────── */
const personalPath = require.resolve('../server/services/garmin-personal.js');
const garminPath   = require.resolve('../server/services/garmin.js');

let apiConfigurada = true;
let apiHandler = async () => [{ data: '2026-11-25', passos: 2, _origem: 'personal-api' }];
let polylineHandler = async () => 'encoded-da-api';

function carregarComFalso() {
  delete require.cache[garminPath];
  require.cache[personalPath] = {
    id: personalPath, filename: personalPath, loaded: true, exports: {
      isConfigured: () => apiConfigurada,
      listDailyHealth: (...a) => apiHandler(...a),
      getActivityPolyline: (...a) => polylineHandler(...a),
    },
  };
  const g = require(garminPath);
  g._resetProvider();
  return g;
}

function indisponivel(causa = 'servidor') {
  const e = new Error('Personal API indisponível (HTTP 503)');
  e.indisponivel = true; e.causa = causa;
  return e;
}

test.after(() => { cp.spawn = spawnOriginal; delete require.cache[personalPath]; });

/* ── Caminho feliz ───────────────────────────────────────────────────── */

test('API ok: o CLI Python NÃO é chamado', async () => {
  spawns = []; apiConfigurada = true;
  apiHandler = async () => [{ data: '2026-11-25', passos: 2, _origem: 'personal-api' }];
  const g = carregarComFalso();

  const itens = await g.listDailyHealth(30);

  assert.equal(spawns.length, 0, 'não deveria ter subido subprocess');
  assert.equal(itens[0]._origem, 'personal-api');
  assert.equal(g.providerInfo().ultimoProvedor, 'personal-api');
  assert.equal(g.providerInfo().personalApiFalha, null);
});

test('repassa as datas de idade fitness ao provedor', async () => {
  spawns = []; apiConfigurada = true;
  let recebido = null;
  apiHandler = async (days, opts) => { recebido = { days, opts }; return []; };
  const g = carregarComFalso();

  await g.listDailyHealth(30, { datasIdadeFitness: ['2026-11-25'] });

  assert.equal(recebido.days, 30);
  assert.deepEqual(recebido.opts.datasIdadeFitness, ['2026-11-25']);
});

/* ── Fallback ────────────────────────────────────────────────────────── */

test('API indisponível: o CLI assume e o shape é o mesmo', async () => {
  spawns = []; apiConfigurada = true;
  apiHandler = async () => { throw indisponivel(); };
  const g = carregarComFalso();

  const itens = await g.listDailyHealth(30, { log: { warn() {} } });

  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0], ['daily-health', '--days', '30']);
  assert.equal(itens[0]._origem, 'python');
  assert.equal(g.providerInfo().ultimoProvedor, 'python');
  assert.equal(g.providerInfo().personalApiFalha.causa, 'servidor');
  assert.ok(g.providerInfo().personalApiFalha.desde);
});

test('401 (chave expirada) também cai para o Python', async () => {
  // É assim que a morte da chave se manifesta: ela expira em 30/90/180/365
  // dias e não há como saber a data por dentro.
  spawns = []; apiConfigurada = true;
  apiHandler = async () => { throw indisponivel('auth'); };
  const g = carregarComFalso();

  await g.listDailyHealth(7, { log: { warn() {} } });

  assert.equal(spawns.length, 1);
  assert.equal(g.providerInfo().personalApiFalha.causa, 'auth');
});

test('o "desde" da falha NÃO é reescrito a cada queda', async () => {
  // Se fosse, a tela mostraria "indisponível desde agora" para sempre e a
  // informação que importa — há quanto tempo está fora — se perderia.
  spawns = []; apiConfigurada = true;
  apiHandler = async () => { throw indisponivel(); };
  const g = carregarComFalso();

  await g.listDailyHealth(7, { log: { warn() {} } });
  const primeiro = g.providerInfo().personalApiFalha.desde;
  await new Promise((r) => setTimeout(r, 5));
  await g.listDailyHealth(7, { log: { warn() {} } });

  assert.equal(g.providerInfo().personalApiFalha.desde, primeiro);
});

test('API volta: a falha é limpa e o aviso some', async () => {
  spawns = []; apiConfigurada = true;
  apiHandler = async () => { throw indisponivel(); };
  const g = carregarComFalso();
  const avisos = [];
  await g.listDailyHealth(7, { log: { warn: (m) => avisos.push(m) } });
  assert.ok(g.providerInfo().personalApiFalha);

  apiHandler = async () => [{ data: '2026-11-25', _origem: 'personal-api' }];
  await g.listDailyHealth(7, { log: { warn: (m) => avisos.push(m) } });

  assert.equal(g.providerInfo().personalApiFalha, null);
  assert.equal(g.providerInfo().ultimoProvedor, 'personal-api');
  assert.ok(avisos.some((m) => /voltou/.test(m)), 'a volta também é logada');
});

/* ── O caso que erra fácil ───────────────────────────────────────────── */

test('API devolve LISTA VAZIA: o CLI não é chamado', async () => {
  // Decisão explícita da #186: 200 com corpo vazio é verdade — dia sem
  // registro existe. Cair para o Python aqui dobraria o custo de todo dia
  // legitimamente sem uso do relógio, e o Python traria vazio também.
  spawns = []; apiConfigurada = true;
  apiHandler = async () => [];
  const g = carregarComFalso();

  const itens = await g.listDailyHealth(30);

  assert.equal(spawns.length, 0);
  assert.deepEqual(itens, []);
  assert.equal(g.providerInfo().ultimoProvedor, 'personal-api');
});

test('erro NÃO marcado como indisponivel estoura em vez de disfarçar', async () => {
  // 404 de caminho é bug nosso. Cair para o Python aqui faria o app funcionar
  // escondendo o defeito — o oposto do que se quer.
  spawns = []; apiConfigurada = true;
  apiHandler = async () => { const e = new Error('HTTP 404'); e.indisponivel = false; throw e; };
  const g = carregarComFalso();

  const err = await g.listDailyHealth(30).then(() => null, (e) => e);

  assert.ok(err, 'deveria propagar');
  assert.match(err.message, /404/);
  assert.equal(spawns.length, 0);
});

/* ── Sem chave: nada muda em relação a hoje ──────────────────────────── */

test('sem chave configurada vai direto ao CLI, sem tentar a API', async () => {
  spawns = []; apiConfigurada = false;
  let tentou = false;
  apiHandler = async () => { tentou = true; return []; };
  const g = carregarComFalso();

  const itens = await g.listDailyHealth(30);

  assert.equal(tentou, false);
  assert.equal(spawns.length, 1);
  assert.equal(itens[0]._origem, 'python');
  assert.equal(g.providerInfo().personalApiConfigured, false);
  assert.equal(g.providerInfo().personalApiFalha, null);  // ausência não é falha
});

/* ── Polyline ────────────────────────────────────────────────────────── */

test('polyline: API primeiro, CLI no fallback', async () => {
  spawns = []; apiConfigurada = true;
  polylineHandler = async () => 'encoded-da-api';
  const g = carregarComFalso();
  assert.equal(await g.getActivityPolyline(42), 'encoded-da-api');
  assert.equal(spawns.length, 0);

  polylineHandler = async () => { throw indisponivel('transporte'); };
  saidaCli = { polyline: 'encoded-do-python' };
  const g2 = carregarComFalso();
  assert.equal(await g2.getActivityPolyline(42, { log: { warn() {} } }), 'encoded-do-python');
  assert.equal(spawns.length, 1);
  assert.deepEqual(spawns[0], ['activity-polyline', '42']);
});

/* ── As cinco que a API não expõe seguem no Python, sempre ──────────── */

test('training-readiness e as outras 4 nunca passam pela API', async () => {
  spawns = []; apiConfigurada = true;
  let tentou = false;
  apiHandler = async () => { tentou = true; return []; };
  saidaCli = { items: [] };
  const g = carregarComFalso();

  await g.listTrainingReadiness(7);
  await g.listTrainingStatus(1);
  await g.listPersonalRecords();
  await g.listFitnessScores(7);
  await g.getActivityHrZones(42);

  assert.equal(tentou, false);
  assert.equal(spawns.length, 5);
  assert.equal(g.providerInfo().ultimoProvedor, null);  // não passaram pela costura
});
