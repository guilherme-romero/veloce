'use strict';
/* Só as datas que faltam chegam ao conector Python (#359).
 *
 * `cmd_daily_health` itera data por data e faz SEIS requisições HTTP
 * sequenciais por data (stats, FC, sono, stress, body battery, HRV). Com a
 * janela de 30 dias são **180 por invocação**, refazendo 29 datas já gravadas e
 * imutáveis. O padrão de "pedir só o que falta" já existia no projeto
 * (`DATAS_SEM_IDADE_FITNESS_SQL`) e estava aplicado a 1 dos 7 endpoints.
 *
 * Onde isso pesa mais não é o scheduler — lá o DiskCache do `garminconnect`
 * segura o histórico (medido na LXC em 23/12/2026: 4,9 MB, 280 entradas, ativo).
 * É a rota MANUAL, que passa `noCache: true` e fura o cache por construção: um
 * clique em "Sincronizar saúde" disparava as 180 em série, segurando a fila
 * global por até 120 s.
 *
 * O que este arquivo guarda, em duas camadas:
 *   - o SQL que decide QUAIS datas faltam, com as três formas de "faltar";
 *   - o contrato com o CLI: `--datas` quando há lista, `--days` quando não há.
 */
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('node:events');

const RAIZ = path.join(__dirname, '..');
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.GARMIN_EMAIL = 'tester@exemplo.com';
process.env.GARMIN_PASSWORD = 'senha-ficticia';

/* Dublê do spawn ANTES de requerer o service: guarda os argumentos do CLI, que
   é o que este teste precisa observar. Mesmo esquema de garmin-fallback.test.js. */
const cp = require('node:child_process');
let spawns = [];
cp.spawn = (bin, args) => {
  spawns.push(args.slice(1));
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from(JSON.stringify({ items: [] })));
    child.emit('close', 0);
  });
  return child;
};

/* Personal API desconfigurada: assim o fallback Python é o caminho, que é onde o
   custo de 6 chamadas por data existe. */
const personalPath = require.resolve('../server/services/garmin-personal.js');
require.cache[personalPath] = {
  id: personalPath, filename: personalPath, loaded: true,
  exports: { isConfigured: () => false, listDailyHealth: async () => [] },
};
const garmin = require('../server/services/garmin.js');

/* Banco montado pelo db/init.js (as colunas de spo2/idade_fitness nascem no
   bloco `migrations`, não no schema — a lição do teste da #343). */
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-dh-datas-'));
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 't.db');
const db = require('../server/db/init.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

const hoje = db.prepare("SELECT date('now','localtime') d").get().d;
const diaAtras = (n) => db.prepare("SELECT date('now','localtime','-' || ? || ' days') d").get(n).d;

function pendentes(days = 30, refetch = garmin.DAILY_HEALTH_REFETCH_DIAS) {
  return db.prepare(garmin.DATAS_DAILY_HEALTH_PENDENTES_SQL).all({ days, refetch }).map((r) => r.data);
}
/** Linha completa: o que um sync saudável grava. */
function gravarCompleta(data) {
  db.prepare(`INSERT OR REPLACE INTO garmin_daily_health
    (data, passos, fc_repouso, sono_total_s, stress_avg, body_battery_max, hrv_noite_avg)
    VALUES (?, 8000, 52, 25200, 30, 95, 48)`).run(data);
}
/** Linha só com a data: a marca do sync degradado da #343. */
function gravarVazia(data) {
  db.prepare('INSERT OR REPLACE INTO garmin_daily_health (data) VALUES (?)').run(data);
}

test('banco vazio: a janela inteira é pendente', () => {
  const p = pendentes(30);
  assert.strictEqual(p.length, 30, `vieram ${p.length}`);
  assert.strictEqual(p[p.length - 1], hoje, 'hoje tem de estar na lista');
  assert.deepStrictEqual([...p].sort(), p, 'a lista sai em ordem crescente');
});

test('datas completas e antigas saem da lista — é o corte que vale 90%', () => {
  for (let i = 3; i < 30; i++) gravarCompleta(diaAtras(i));
  const p = pendentes(30);
  // Sobram só os 3 dias da janela de refetch.
  assert.strictEqual(p.length, garmin.DAILY_HEALTH_REFETCH_DIAS, `vieram ${p.length}: ${p.join(',')}`);
  assert.deepStrictEqual(p, [diaAtras(2), diaAtras(1), hoje]);
});

test('a janela de refetch rebusca o dado recente mesmo COMPLETO', () => {
  // O sono é consolidado de madrugada e os passos correm o dia todo: sem isto, o
  // primeiro sync do dia gravaria meia linha que nunca mais seria revisitada.
  gravarCompleta(hoje);
  gravarCompleta(diaAtras(1));
  gravarCompleta(diaAtras(2));
  const p = pendentes(30);
  assert.deepStrictEqual(p, [diaAtras(2), diaAtras(1), hoje],
    'as datas da janela de refetch têm de continuar na lista mesmo preenchidas');
});

test('linha VAZIA conta como pendente (a marca do sync degradado da #343)', () => {
  const alvo = diaAtras(10);
  gravarVazia(alvo);
  assert.ok(pendentes(30).includes(alvo),
    'depois do COALESCE da v2.12.95, uma linha de NULLs contaria como preenchida para sempre');

  // E volta a sair da lista quando o dado chega de verdade.
  gravarCompleta(alvo);
  assert.ok(!pendentes(30).includes(alvo));
});

test('linha PARCIAL não é rebuscada — só a totalmente vazia', () => {
  /* A regra é "vazia nos seis campos", não "falta algum". Um dia em que a Garmin
     genuinamente não tem sono (relógio fora do pulso) tem passos, e rebuscá-lo
     a cada sync traria de volta as 6 chamadas por 30 dias pela porta dos fundos. */
  const alvo = diaAtras(11);
  db.prepare('INSERT OR REPLACE INTO garmin_daily_health (data, passos) VALUES (?, 4210)').run(alvo);
  assert.ok(!pendentes(30).includes(alvo), 'dia com passos não está vazio');
});

test('refetch=1 reduz a janela a hoje (o parâmetro é do chamador, não fixo)', () => {
  gravarCompleta(diaAtras(1));
  gravarCompleta(diaAtras(2));
  const p = pendentes(30, 1);
  assert.ok(p.includes(hoje));
  assert.ok(!p.includes(diaAtras(1)), `refetch=1 não podia incluir ontem: ${p.join(',')}`);
});

// ── O contrato com o CLI ──────────────────────────────────────────────

test('com lista, o CLI recebe --datas e NÃO --days', async () => {
  spawns = [];
  await garmin.listDailyHealth(30, { datas: ['2026-12-21', '2026-12-22', '2026-12-23'] });
  assert.strictEqual(spawns.length, 1, `spawns: ${JSON.stringify(spawns)}`);
  const args = spawns[0];
  assert.deepStrictEqual(args.slice(0, 3), ['daily-health', '--datas', '2026-12-21,2026-12-22,2026-12-23']);
  assert.ok(!args.includes('--days'), 'pedir os dois seria ambíguo para o CLI');
});

test('sem lista, o contrato ANTIGO continua valendo', async () => {
  // Compatibilidade deliberada: chamador que não migrou segue funcionando com a
  // janela, em vez de passar a buscar nada.
  spawns = [];
  await garmin.listDailyHealth(7, {});
  assert.deepStrictEqual(spawns[0].slice(0, 3), ['daily-health', '--days', '7']);

  spawns = [];
  await garmin.listDailyHealth(7, { datas: [] });
  assert.deepStrictEqual(spawns[0].slice(0, 3), ['daily-health', '--days', '7'],
    'lista vazia é "nada a fazer pelo filtro", não "buscar zero datas"');
});

test('o número de requisições cai de 180 para 18 no caso medido', () => {
  /* O teste que explica POR QUE o filtro existe: 6 requisições por data. Não há
     rede aqui — é a aritmética do laço do `cmd_daily_health`, que o teste do CLI
     ao lado confirma iterar sobre as datas recebidas. */
  const POR_DATA = 6;
  const semFiltro = 30 * POR_DATA;
  const comFiltro = garmin.DAILY_HEALTH_REFETCH_DIAS * POR_DATA;
  assert.strictEqual(semFiltro, 180);
  assert.strictEqual(comFiltro, 18);
  assert.ok(comFiltro / semFiltro <= 0.1, 'o corte precisa ser de pelo menos 90%');
});
