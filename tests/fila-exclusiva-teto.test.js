'use strict';
/* A fila do conector tem teto de espera e de profundidade (#362).
 *
 * `_cliChain` é um encadeamento FIFO de promessas, global ao processo e
 * compartilhado com o scheduler. Até aqui não havia limite de profundidade NEM
 * prazo para quem ESPERA — só para quem executa.
 *
 * A aritmética, sobre os timeouts do próprio código: o ciclo de 30 min enfileira
 * activities (120 s) + daily-health (120 s) + readiness (60 s) + weighins (60 s)
 * = 360 s; o job diário de extras soma status (60) + PRs (60) + scores (60) =
 * 180 s. Pior caso: 540 s — nove minutos.
 *
 * `activity-polyline` e `hr-zones` — o mapa e o gráfico de zonas — esperavam
 * atrás disso sem teto. O nginx desiste antes, o cliente vê erro sem explicação,
 * e o pedido CONTINUA ocupando a fila depois de o cliente ter ido embora.
 *
 * ⚠️ Paralelizar não é o conserto: a Garmin aplica rate limit, e o próprio
 * `CLAUDE.md` registra que martelar pode suspender a conta. O conserto é desistir
 * a tempo e dizer isso à tela.
 */
const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.GARMIN_EMAIL = 'tester@exemplo.com';
process.env.GARMIN_PASSWORD = 'senha-ficticia';

/* Spawn controlado: cada chamada fica pendurada até o teste liberar. É o que
   permite reproduzir a fila cheia sem esperar nove minutos de verdade. */
const cp = require('node:child_process');
let pendentes = [];
let spawnsFeitos = 0;
cp.spawn = () => {
  spawnsFeitos++;
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  pendentes.push(() => {
    child.stdout.emit('data', Buffer.from(JSON.stringify({ items: [], polyline: 'abc' })));
    child.emit('close', 0);
  });
  return child;
};
const liberarTodos = () => { const p = pendentes; pendentes = []; p.forEach((f) => f()); };

/* Personal API desconfigurada: assim tudo cai no CLI, que é onde a fila vive. */
const personalPath = require.resolve('../server/services/garmin-personal.js');
require.cache[personalPath] = {
  id: personalPath, filename: personalPath, loaded: true,
  exports: { isConfigured: () => false },
};
const garmin = require('../server/services/garmin.js');

test.beforeEach(() => { pendentes = []; spawnsFeitos = 0; });
test.afterEach(() => liberarTodos());

test('job de background espera o tempo que for — não tem teto', async () => {
  /* O scheduler tem a noite inteira; cortar a espera DELE seria trocar um
     problema real por dado que não chega. */
  const p1 = garmin.listActivities(30);
  const p2 = garmin.listWeighIns(30);
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(spawnsFeitos, 1, 'a fila serializa: só o primeiro roda');
  liberarTodos();
  await p1;
  await new Promise((r) => setImmediate(r));
  liberarTodos();
  await p2;   // não rejeita por espera
});

test('pedido de USUÁRIO desiste quando a espera passa do teto', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  // Um job ocupa a fila e não termina.
  const job = garmin.listActivities(30);
  await new Promise((r) => setImmediate(r));

  const doUsuario = garmin.getActivityHrZones(999);
  // Avança além do teto de espera sem liberar o job.
  t.mock.timers.tick(garmin.ESPERA_MAX_USUARIO_MS + 10);

  await assert.rejects(() => doUsuario, (e) => {
    assert.strictEqual(e.filaOcupada, true, 'o erro tem de ser identificável pela rota');
    assert.strictEqual(e.causa, 'fila');
    assert.strictEqual(e.indisponivel, true, 'é degradação de recurso, não bug nosso');
    return true;
  });

  t.mock.timers.reset();
  liberarTodos();
  await job.catch(() => {});
});

test('quem desistiu NÃO gasta um spawn quando a vez chega', async (t) => {
  /* O ponto mais importante: a janela de rate limit da Garmin é o recurso
     escasso. Deixar a task rodar para um cliente que já foi embora gastaria o
     recurso duas vezes — uma no pedido perdido, outra no retry do usuário. */
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const job = garmin.listActivities(30);
  await new Promise((r) => setImmediate(r));
  const antes = spawnsFeitos;

  const doUsuario = garmin.getActivityHrZones(999);
  t.mock.timers.tick(garmin.ESPERA_MAX_USUARIO_MS + 10);
  await doUsuario.catch(() => {});

  t.mock.timers.reset();
  liberarTodos();                      // o job termina e a fila anda
  await job.catch(() => {});
  await new Promise((r) => setImmediate(r));

  assert.strictEqual(spawnsFeitos, antes,
    'o spawn do pedido abandonado aconteceu mesmo assim — recurso gasto para ninguém');
});

test('fila cheia recusa de imediato, sem entrar na fila', async () => {
  /* Aceitar um pedido que vai esperar nove minutos é pior que recusá-lo: o
     cliente fica pendurado e o lugar na fila é ocupado por quem já desistiu. */
  const job = garmin.listActivities(30);
  await new Promise((r) => setImmediate(r));

  const naFilaAntes = garmin._profundidadeDaFila();
  const pedidos = [];
  for (let i = 0; i < garmin.FILA_MAX_ESPERANDO + 2; i++) {
    pedidos.push(garmin.getActivityHrZones(1000 + i).catch((e) => e));
  }
  const resultados = await Promise.all(pedidos.slice(-2));
  for (const r of resultados) {
    assert.ok(r && r.filaOcupada, `esperava recusa imediata, veio: ${r}`);
  }
  assert.ok(naFilaAntes <= garmin.FILA_MAX_ESPERANDO);

  liberarTodos();
  await job.catch(() => {});
  await Promise.all(pedidos.map((p) => Promise.resolve(p).catch(() => {})));
});

test('a profundidade volta a zero quando a fila esvazia', async () => {
  const p = garmin.listActivities(30);
  await new Promise((r) => setImmediate(r));
  liberarTodos();
  await p;
  await new Promise((r) => setImmediate(r));
  assert.strictEqual(garmin._profundidadeDaFila(), 0,
    'contador que não zera vira recusa permanente — pior que o defeito original');
});

// ── #338 · a polyline sai do caminho do usuário ──────────────────────

test('o sync preenche a polyline do que importou AGORA, com teto por ciclo', () => {
  /* O outro lado da mesma correção: a #362 limita a espera na fila, e a #338
     tira o caminho do usuário de dentro dela. Guarda de desenho, porque
     exercitar o scheduler inteiro exigiria subir sync, banco e conector. */
  const fs = require('fs');
  const path = require('path');
  const { semComentarios } = require('./sem-comentarios.js');
  const src = semComentarios(fs.readFileSync(path.join(__dirname, '..', 'server', 'scheduler.js'), 'utf8'));

  // Só o que chegou agora — `listActivities(90)` devolve 90 dias.
  assert.match(src, /if \(!before\) novos\.push\(a\.activityId\)/);
  // Fora da transação: ela é síncrona e a busca é um spawn.
  const fn = src.slice(src.indexOf('async function preencherPolylines'));
  assert.ok(src.indexOf('await preencherPolylines') > src.indexOf('trx(bikeActs)'),
    'o preenchimento tem de rodar DEPOIS da transação');
  // Teto por ciclo.
  assert.match(src, /POLYLINES_POR_CICLO = \d+/);
  assert.match(fn, /ids\.slice\(0, POLYLINES_POR_CICLO\)/);
  // Ausência confirmada vira sentinela (#371); falha NÃO grava nada.
  assert.match(fn, /upd\.run\(p \|\| '', id\)/);
  const bloco = fn.slice(fn.indexOf('catch'), fn.indexOf('if (ids.length'));
  assert.ok(!/upd\.run/.test(bloco),
    'o catch não pode gravar: a atividade tem de ficar NULL para a próxima passada tentar');
});

test('a rota sob demanda continua existindo — isto é caminho rápido, não porta única', () => {
  const fs = require('fs');
  const path = require('path');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'garmin.js'), 'utf8');
  assert.match(src, /'\/api\/garmin\/activity\/:id\/polyline'/,
    'remover a rota deixaria atividade antiga sem mapa para sempre');
});
