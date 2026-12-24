'use strict';
/* Índice (fonte, data DESC) em `weights` — caminho de UPGRADE (#379).
 *
 * A query é `SELECT peso FROM weights WHERE fonte='garmin' ORDER BY data DESC
 * LIMIT 1` (`routes/garmin.js:246` e `scheduler.js:257`, em todo sync de
 * pesagem). Era a ÚNICA das 20 queries quentes medidas que não encostava em
 * índice: `idx_weights_data` cobre só `(data)`, então o plano caía em
 * `SCAN weights` + `USE TEMP B-TREE FOR ORDER BY`.
 *
 * Por que o teste monta um banco ANTIGO em vez de um vazio: num banco novo o
 * índice nasce pelo bloco `migrations` e qualquer teste passa sem exercitar
 * nada. O banco de produção é um banco que JÁ EXISTE — é o caminho que a #137
 * ensinou a testar, e o mesmo ponto cego que o plano da revisão nomeia (a suíte
 * sempre cria banco vazio).
 *
 * ⚠️ O ganho de HOJE é pequeno em absoluto: com as 75 linhas de produção são
 * 0,0058 ms → 0,0011 ms. O que justifica o índice é a escala — em 3.721 linhas
 * (10 anos de pesagem diária) o mesmo SELECT vai a 0,1086 ms, e o ganho medido
 * é 101×. Este teste guarda o PLANO, não o tempo: tempo em CI é ruído.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(__dirname, '..', 'server')] }));

const SQL = "SELECT peso FROM weights WHERE fonte='garmin' ORDER BY data DESC LIMIT 1";
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-idx-weights-'));
const dbPath = path.join(dir, 'training.db');

/* Banco "pré-#379": a tabela `weights` com o índice ANTIGO apenas, e linhas
   dentro — pesagens que um usuário real já teria. */
let planoAntes;
{
  const antigo = new Database(dbPath);
  antigo.exec(`
    CREATE TABLE weights (
      id    INTEGER PRIMARY KEY AUTOINCREMENT,
      data  TEXT NOT NULL,
      peso  REAL NOT NULL,
      tipo  TEXT NOT NULL DEFAULT 'atual',
      fonte TEXT NOT NULL DEFAULT 'manual'
    );
    CREATE INDEX idx_weights_data ON weights(data);
  `);
  const ins = antigo.prepare('INSERT INTO weights (data, peso, tipo, fonte) VALUES (?,?,?,?)');
  for (let i = 0; i < 40; i++) {
    ins.run(`2026-11-${String((i % 28) + 1).padStart(2, '0')}`, 70 + i / 10, 'atual', i % 2 ? 'garmin' : 'manual');
  }
  // Fotografia do plano ANTES da migração — é o que torna o teste comparativo
  // em vez de só afirmativo.
  planoAntes = antigo.prepare('EXPLAIN QUERY PLAN ' + SQL).all().map((r) => r.detail).join(' | ');
  antigo.close();
}

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = dir;
process.env.DB_PATH = dbPath;

// Se a migração estiver fora de ordem, este require já lança — o modo de falha
// que o deploy veria.
const db = require('../server/db/init.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

test('o banco antigo de fato caía em SCAN — a premissa da issue', () => {
  assert.match(planoAntes, /SCAN weights/);
  assert.match(planoAntes, /TEMP B-TREE/);
});

test('banco pré-#379 sobe e ganha o índice (fonte, data) no boot', () => {
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='weights'")
    .all().map((r) => r.name);
  assert.ok(idx.includes('idx_weights_fonte_data'), `índices: ${idx.join(',')}`);
  // O antigo continua: a query por data pura ainda depende dele.
  assert.ok(idx.includes('idx_weights_data'), `índices: ${idx.join(',')}`);
});

test('a query quente passa a usar o índice, sem ordenação temporária', () => {
  const plano = db.prepare('EXPLAIN QUERY PLAN ' + SQL).all().map((r) => r.detail).join(' | ');
  assert.match(plano, /USING INDEX idx_weights_fonte_data/, `plano: ${plano}`);
  assert.ok(!/TEMP B-TREE/.test(plano), `o ORDER BY ainda materializa: ${plano}`);
  assert.ok(!/SCAN weights/.test(plano), `ainda varre a tabela: ${plano}`);
});

test('a migração não altera o RESULTADO da query — só o caminho', () => {
  // Índice que muda resposta é índice errado. A ordem é `data DESC`, e o
  // desempate entre linhas de mesma data não é garantido pelo SQL — por isso a
  // asserção é sobre a DATA máxima da fonte, não sobre a linha.
  const esperado = db.prepare("SELECT MAX(data) d FROM weights WHERE fonte='garmin'").get().d;
  const linha = db.prepare("SELECT data, peso FROM weights WHERE fonte='garmin' ORDER BY data DESC LIMIT 1").get();
  assert.strictEqual(linha.data, esperado);
  assert.ok(db.prepare(SQL).get().peso > 0);
});

test('reaplicar a migração é inofensivo (IF NOT EXISTS)', () => {
  // O laço de `migrations` roda em TODO boot; só "duplicate column" é engolido,
  // qualquer outro erro derruba a aplicação. Um CREATE INDEX sem IF NOT EXISTS
  // aqui seria um deploy que sobe uma vez e falha no restart seguinte.
  db.exec('CREATE INDEX IF NOT EXISTS idx_weights_fonte_data ON weights(fonte, data DESC)');
  const n = db.prepare("SELECT COUNT(*) c FROM sqlite_master WHERE type='index' AND name='idx_weights_fonte_data'").get().c;
  assert.strictEqual(n, 1);
});
