'use strict';
/* Higiene de retenção: o que crescia sem dono (#382).
 *
 * Três das quatro partes da issue viraram código; a primeira e a quarta foram
 * medidas antes e o resultado mudou o escopo — está documentado nos casos.
 */
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-ret-382-'));
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 't.db');
const db = require('../server/db/init.js');
const manutencao = require('../server/services/manutencao.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

// ── Parte 2: fila do Calendar que morreu ──────────────────────────────

/* ⚠️ `rideId` tem de ser STRING. `calendar_outbox.ride_id` é TEXT, e o
   better-sqlite3 passa número como double: inserir `9002` grava literalmente
   `"9002.0"`, que nenhuma busca por `9002` nem por `'9002'` encontra. Não afeta
   produção (os ids de passeio nascem string em `novoRideId`), mas custou dois
   casos vermelhos aqui até eu imprimir o conteúdo da tabela. */
function enfileirar(rideId, status, updatedAt) {
  // Colunas reais: `op` e `event_id` (li o schema depois de a primeira versão
  // inventar uma coluna `acao` que não existe).
  db.prepare(`INSERT OR REPLACE INTO calendar_outbox (ride_id, op, event_id, status, tentativas, next_at, updated_at)
              VALUES (?, 'upsert', 'evt-falso', ?, 0, ?, ?)`).run(rideId, status, updatedAt, updatedAt);
}
const diasAtras = (n) => new Date(Date.now() - n * 86400000).toISOString();

test('linha morta HÁ MAIS de 30 dias é expurgada', () => {
  enfileirar('9001', 'morto', diasAtras(40));
  const r = manutencao.podarOutboxMorto(db);
  assert.strictEqual(r.removidas, 1, JSON.stringify(r));
});

test('linha morta RECENTE fica — dá tempo de investigar a causa', () => {
  enfileirar('9002', 'morto', diasAtras(5));
  const r = manutencao.podarOutboxMorto(db);
  assert.strictEqual(r.removidas, 0);
  assert.strictEqual(db.prepare("SELECT COUNT(*) c FROM calendar_outbox WHERE ride_id = '9002'").get().c, 1);
});

test('linha VIVA nunca é tocada, por mais velha que seja', () => {
  /* O expurgo não pode esvaziar a fila: `pendente` velho é trabalho atrasado,
     não lixo. */
  enfileirar('9003', 'pendente', diasAtras(400));
  const r = manutencao.podarOutboxMorto(db);
  assert.strictEqual(r.removidas, 0);
  assert.strictEqual(db.prepare("SELECT status FROM calendar_outbox WHERE ride_id = '9003'").get().status, 'pendente');
});

// ── A dívida que a v2.12.97 criou ─────────────────────────────────────

test('avatars.rollback-* antigos são removidos, o mais novo fica', () => {
  /* Dívida da própria correção da #344: o restore RENOMEIA `data/avatars` em vez
     de apagar, para que a falha seja reversível — e nada removia o rastro.
     Retenção 1: o único uso é desfazer o restore que acabou de falhar. */
  for (const ts of ['2026-12-01T10-00-00', '2026-12-10T10-00-00', '2026-12-20T10-00-00']) {
    const d = path.join(dir, `avatars.rollback-${ts}`);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'avatar.png'), 'x');
  }
  const r = manutencao.podarAvatarsRollback({ dir });
  assert.strictEqual(r.apagados.length, 2, JSON.stringify(r));
  assert.strictEqual(r.mantidos, 1);
  assert.ok(fs.existsSync(path.join(dir, 'avatars.rollback-2026-12-20T10-00-00')),
    'o mais recente é o único que serve para desfazer');
  assert.ok(!fs.existsSync(path.join(dir, 'avatars.rollback-2026-12-01T10-00-00')));
});

test('o diretório VIVO de avatares não é confundido com rollback', () => {
  const vivo = path.join(dir, 'avatars');
  fs.mkdirSync(vivo, { recursive: true });
  fs.writeFileSync(path.join(vivo, 'eu.png'), 'x');
  manutencao.podarAvatarsRollback({ dir });
  assert.ok(fs.existsSync(path.join(vivo, 'eu.png')),
    'apagar isto seria perder os avatares do usuário');
});

test('ausência de rollback nenhum não é erro', () => {
  const vazio = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-ret-vazio-'));
  const r = manutencao.podarAvatarsRollback({ dir: vazio });
  assert.deepStrictEqual(r, { apagados: [], mantidos: 0 });
  fs.rmSync(vazio, { recursive: true, force: true });
});

test('as duas podas novas entram no ciclo de manutenção', () => {
  /* Função escrita e não chamada é o modo de falha clássico aqui: a poda
     existiria, os testes passariam, e nada seria podado em produção. */
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'services', 'manutencao.js'), 'utf8');
  const rodar = src.slice(src.indexOf('async function rodar'));
  assert.match(rodar, /podarAvatarsRollback\(/);
  assert.match(rodar, /podarOutboxMorto\(/);
});

// ── Parte 4: só UM dos três índices era redundante ────────────────────

test('idx_activity_links_strava não existe mais; os de tipo continuam', () => {
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type='index'").all().map((r) => r.name);
  assert.ok(!idx.includes('idx_activity_links_strava'),
    'era prefixo exato da PK: o plano de WHERE strava_id = ? é idêntico sem ele');
  /* ⚠️ A issue pedia o DROP dos três. Medindo, `idx_garmin_tipo` e
     `idx_strava_tipo` SÃO usados: o `NOT IN` vira `SCAN … USING COVERING INDEX`,
     que lê só o índice, e cronometrado deu 1,5× mais rápido. Derrubá-los seria
     regressão — por isso o teste cobra que CONTINUEM existindo. */
  assert.ok(idx.includes('idx_garmin_tipo'), 'medido: ajuda 1,5x, não é índice morto');
  assert.ok(idx.includes('idx_strava_tipo'), 'idem');
});

// ⚠️ A parte 3 (DELETE de tipo em uso → 409) vive em
// `tests/component-types-em-uso.test.js`: ela precisa do `buildTestApp`, e o
// harness tem de ser o PRIMEIRO require do processo (config e db/init são
// singletons cacheados). Misturado aqui, o cookie assinado pelo harness não bate
// com o JWT_SECRET que este arquivo já havia fixado — 401 em vez de 201.
