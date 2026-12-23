'use strict';
/* O backup leva o dado COMITADO, e não o `.db` vivo sem o `-wal` (#354).
 *
 * O defeito: os três pontos que arquivavam o banco faziam
 * `wal_checkpoint(TRUNCATE)` e então liam o `training.db` como arquivo. Dois
 * modos de falha, e o segundo é DETERMINÍSTICO:
 *
 *   1. `archive.file()` lê em chunks, async — entre dois chunks o scheduler
 *      grava e reescreve páginas que o archiver ainda não leu;
 *   2. o ZIP não inclui o `-wal`, então TODA escrita comitada depois do
 *      checkpoint fica de fora.
 *
 * ⚠️ O que torna isso grave é o `integrity_check` responder **ok** nos dois
 * casos: o banco é válido, só está velho. O `assertValidDb()` do restore passa
 * feliz, e a perda só aparece quando alguém procura o dado que não está lá.
 *
 * Medido em 23/12/2026 (SQLite 3.49.2): uma linha comitada após o TRUNCATE
 * vive num `-wal` de 4.152 bytes e some de uma cópia do `.db` sozinho.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const RAIZ = path.join(__dirname, '..');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(RAIZ, 'server')] }));
const { criarSnapshot, verificarBanco, descartarSnapshot } = require('../server/utils/db-snapshot.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-snap-'));
const dbPath = path.join(dir, 'training.db');

const db = new Database(dbPath);
db.pragma('journal_mode = WAL');
db.exec(`
  CREATE TABLE user_profile (id INTEGER PRIMARY KEY, nome TEXT);
  CREATE TABLE rides (id TEXT PRIMARY KEY, destino TEXT);
`);
db.exec("INSERT INTO user_profile (id, nome) VALUES (1, 'tester')");

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

test('o dado comitado DEPOIS do checkpoint entra no snapshot', () => {
  db.exec("INSERT INTO rides (id, destino) VALUES ('r1', 'antes do checkpoint')");
  db.pragma('wal_checkpoint(TRUNCATE)');            // o que o código antigo fazia

  // A janela do defeito: o scheduler grava aqui.
  db.exec("INSERT INTO rides (id, destino) VALUES ('r2', 'comitado apos o checkpoint')");
  assert.ok(fs.statSync(dbPath + '-wal').size > 0, 'premissa: o dado novo vive no -wal');

  /* O jeito ANTIGO — copiar só o `.db` — perde a segunda linha, e o
     integrity_check NÃO denuncia. É o que o teste precisa provar junto, senão
     não se sabe que a asserção seguinte está medindo alguma coisa. */
  const copiaCrua = path.join(dir, 'crua.db');
  fs.copyFileSync(dbPath, copiaCrua);
  const crua = new Database(copiaCrua, { readonly: true });
  try {
    assert.equal(crua.pragma('integrity_check', { simple: true }), 'ok',
      'o banco rasgado se diz íntegro — é por isso que o defeito era invisível');
    assert.equal(crua.prepare('SELECT COUNT(*) c FROM rides').get().c, 1,
      'premissa do defeito: a cópia crua perde o que foi comitado depois');
  } finally { crua.close(); }

  // O jeito NOVO leva as duas.
  const snap = criarSnapshot(db, dir);
  try {
    assert.equal(verificarBanco(snap), 'ok');
    const p = new Database(snap, { readonly: true });
    try {
      const destinos = p.prepare('SELECT destino FROM rides ORDER BY id').all().map((r) => r.destino);
      assert.deepEqual(destinos, ['antes do checkpoint', 'comitado apos o checkpoint'],
        'o snapshot transacional tem de enxergar o WAL comitado');
    } finally { p.close(); }
  } finally { descartarSnapshot(snap); }
});

test('o snapshot convive com outra conexão escrevendo', () => {
  /* O caso do `scripts/snapshot.js`: outro PROCESSO, com o veloce-api
     segurando o banco. O `wal_checkpoint(TRUNCATE)` exige lock exclusivo e
     podia voltar SQLITE_BUSY — que o código engolia num console.warn. */
  const outra = new Database(dbPath);
  try {
    outra.exec("INSERT INTO rides (id, destino) VALUES ('r3', 'outra conexao')");
    const snap = criarSnapshot(db, dir);
    try {
      assert.equal(verificarBanco(snap), 'ok');
      const p = new Database(snap, { readonly: true });
      try {
        assert.equal(p.prepare("SELECT COUNT(*) c FROM rides WHERE id='r3'").get().c, 1,
          'a escrita da outra conexão tem de estar no snapshot');
      } finally { p.close(); }
    } finally { descartarSnapshot(snap); }
  } finally { outra.close(); }
});

test('resto de execução abortada não derruba o backup seguinte', () => {
  /* VACUUM INTO RECUSA destino existente. Sem o unlink defensivo, um
     temporário deixado para trás derrubaria todo backup futuro — e o nome
     inclui pid e timestamp, então só colidiria consigo mesmo. */
  const snap = criarSnapshot(db, dir);
  const resto = snap;                       // finge que a execução anterior morreu aqui
  assert.ok(fs.existsSync(resto));
  assert.doesNotThrow(() => {
    const novo = criarSnapshot(db, dir);
    descartarSnapshot(novo);
  }, 'um temporário remanescente não pode impedir o snapshot seguinte');
  descartarSnapshot(resto);
});

test('o temporário nasce 600 e é apagado', () => {
  const snap = criarSnapshot(db, dir);
  const modo = fs.statSync(snap).mode & 0o777;
  assert.equal(modo, 0o600, `cópia integral do banco não pode nascer ${modo.toString(8)}`);
  descartarSnapshot(snap);
  assert.equal(fs.existsSync(snap), false, 'descartarSnapshot tem de apagar');
});

test('verificarBanco recusa arquivo que não é banco do Veloce', () => {
  const lixo = path.join(dir, 'lixo.db');
  fs.writeFileSync(lixo, 'isto nao e um banco');
  assert.throws(() => verificarBanco(lixo));

  const semPerfil = path.join(dir, 'sem-perfil.db');
  const d = new Database(semPerfil);
  d.exec('CREATE TABLE outra (id INTEGER)');
  d.close();
  assert.throws(() => verificarBanco(semPerfil), /user_profile/,
    'banco íntegro mas de outro app tem de ser recusado');

  assert.throws(() => verificarBanco(path.join(dir, 'nao-existe.db')), /ausente/);
});

/* ───────────────────────────────────────────────────────────────────────────
   PONTA A PONTA, pela rota real.

   Os casos acima exercitam o módulo; este é o único que pegaria alguém
   trocando `archive.file(snap)` de volta por `archive.file(DB_FILE)` — que é
   a regressão provável, porque a forma antiga parece mais simples e o ZIP
   continua abrindo.
   ─────────────────────────────────────────────────────────────────────────── */
const { execFileSync } = require('node:child_process');
const { buildTestApp, cleanup } = require('./app-harness.js');

/* ⚠️ UM harness para os dois casos, de propósito. `server/routes/backup.js`
   captura `BACKUPS_DIR` do config no CARREGAMENTO do módulo, e o require é
   cacheado: um segundo `buildTestApp()` recebe um `h.dir` novo, mas a rota
   segue escrevendo no diretório do PRIMEIRO. Dois harness no mesmo arquivo
   fazem o teste medir o diretório errado — custou uma depuração aqui. */
let h, cookie;
test.before(() => { h = buildTestApp(); cookie = h.authCookie(); });
test.after(() => cleanup(h));

test('POST /api/backup/snapshot: o ZIP leva o dado comitado depois do checkpoint', async () => {
  h.app.db.prepare("INSERT INTO rides (id, data, destino) VALUES ('e2e_1', '2026-12-23', 'antes')").run();
  h.app.db.pragma('wal_checkpoint(TRUNCATE)');
  // A janela do defeito: comitado DEPOIS do checkpoint, vive no -wal.
  h.app.db.prepare("INSERT INTO rides (id, data, destino) VALUES ('e2e_2', '2026-12-23', 'depois')").run();

  const res = await h.app.inject({ method: 'POST', url: '/api/backup/snapshot', headers: { cookie } });
  assert.equal(res.statusCode, 200, res.body);
  const zip = path.join(h.dir, 'backups', res.json().file);

  const saida = path.join(h.dir, 'conferir');
  fs.mkdirSync(saida, { recursive: true });
  execFileSync('unzip', ['-q', '-o', zip, '-d', saida]);

  const p = new Database(path.join(saida, 'training.db'), { readonly: true });
  try {
    const ids = p.prepare("SELECT id FROM rides WHERE id LIKE 'e2e_%' ORDER BY id").all().map((r) => r.id);
    assert.deepEqual(ids, ['e2e_1', 'e2e_2'],
      'o ZIP perdeu o passeio comitado depois do checkpoint — é o defeito da #354');
  } finally { p.close(); }

  // O METADATA tem de registrar COMO o banco foi tirado e que foi conferido.
  const meta = JSON.parse(fs.readFileSync(path.join(saida, 'METADATA.json'), 'utf8'));
  assert.equal(meta.snapshot, 'VACUUM INTO');
  assert.equal(meta.integrityCheck, 'ok');

  // E nenhum temporário pode sobrar em data/backups/.
  const restos = fs.readdirSync(path.join(h.dir, 'backups')).filter((n) => n.startsWith('.snap-'));
  assert.deepEqual(restos, [], 'o snapshot temporário tem de ser apagado depois de arquivar');
});

test('GET /api/backup/data-zip: mesmo invariante no download direto', async () => {
  h.app.db.prepare("INSERT INTO rides (id, data, destino) VALUES ('dz_1', '2026-12-23', 'antes')").run();
  h.app.db.pragma('wal_checkpoint(TRUNCATE)');
  h.app.db.prepare("INSERT INTO rides (id, data, destino) VALUES ('dz_2', '2026-12-23', 'depois')").run();

  const res = await h.app.inject({ method: 'GET', url: '/api/backup/data-zip', headers: { cookie } });
  assert.equal(res.statusCode, 200);

  const zip = path.join(h.dir, 'baixado.zip');
  fs.writeFileSync(zip, res.rawPayload);
  const saida = path.join(h.dir, 'conferir-dz');
  fs.mkdirSync(saida, { recursive: true });
  execFileSync('unzip', ['-q', '-o', zip, '-d', saida]);

  const p = new Database(path.join(saida, 'training.db'), { readonly: true });
  try {
    const ids = p.prepare("SELECT id FROM rides WHERE id LIKE 'dz_%' ORDER BY id").all().map((r) => r.id);
    assert.deepEqual(ids, ['dz_1', 'dz_2'], 'o download direto tinha o defeito idêntico');
  } finally { p.close(); }

  const restos = fs.readdirSync(path.join(h.dir, 'backups')).filter((n) => n.startsWith('.snap-'));
  assert.deepEqual(restos, [], 'o temporário tem de sumir mesmo quando o destino é a resposta HTTP');
});
