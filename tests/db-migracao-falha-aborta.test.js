'use strict';
/* A migração que FALHA não pode deixar a conexão em transação aberta (#342).
 *
 * O defeito: a reconstrução do `calendar_links` (#251) rodava como
 * `BEGIN; ...; COMMIT;` TEXTUAL dentro de um único `db.exec`, embrulhada num
 * catch mudo. `db.exec` para no erro e **não desfaz o BEGIN** — reproduzido em
 * better-sqlite3 11.10.0:
 *
 *     inTransaction DEPOIS do catch : true
 *     a escrita seguinte entrou na transação órfã
 *
 * Como `module.exports = db`, era a conexão da APLICAÇÃO INTEIRA que ficava
 * assim: todo write do dia num escopo que nunca comita, perdido por rollback
 * no primeiro `exit`, crash ou restart — com o boot anunciando
 * "integrity=ok, wal flushed".
 *
 * ⚠️ Processo FILHO porque o conserto aborta o boot (`process.exit(1)`), que
 * mataria o runner. Abortar é o comportamento certo e é o mesmo critério do
 * `integrity_check`: banco sem a tabela de vínculos faz todo evento do Google
 * voltar como passeio novo, e subir assim é pior que não subir.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(RAIZ, 'server')] }));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mig-falha-'));
const dbPath = path.join(dir, 'training.db');

/* Banco pré-#251 com a migração SABOTADA: `calendar_links_novo` já existe,
   então o `CREATE TABLE` da reconstrução falha no primeiro statement, depois
   do BEGIN. É o cenário exato do defeito. */
{
  const antigo = new Database(dbPath);
  antigo.exec(`
    CREATE TABLE calendar_links (
      event_id   TEXT PRIMARY KEY,
      ride_id    TEXT NOT NULL,
      origem     TEXT NOT NULL,
      marcador   TEXT,
      updated_at TEXT
    );
    CREATE TABLE rides (id TEXT PRIMARY KEY, data TEXT NOT NULL, destino TEXT);
    CREATE TABLE calendar_links_novo (sabotagem INTEGER);
  `);
  antigo.prepare(`INSERT INTO calendar_links (event_id, ride_id, origem, marcador, updated_at)
    VALUES ('ev_a', 'ride_a', 'google', 'hash-a', '2026-12-10T19:30:00Z')`).run();
  antigo.close();
}

const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(RAIZ, 'server', 'db', 'init.js'))})`], {
  env: { ...process.env, DATA_DIR: dir, DB_PATH: dbPath,
         ADMIN_USER: 'tester', JWT_SECRET: 'test-secret',
         ADMIN_PASS_HASH: '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2' },
  encoding: 'utf8',
});

test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

test('migração que falha ABORTA o boot em vez de seguir calada', () => {
  assert.equal(r.status, 1, `boot devia sair 1; saiu ${r.status}. stderr: ${r.stderr}`);
  assert.match(r.stderr, /FALHA na migração de calendar_links/,
    'a falha tem de FALAR — o catch mudo é o defeito original');
  assert.doesNotMatch(r.stdout, /integrity=ok/,
    'não pode anunciar banco pronto depois de a migração falhar');
});

test('o banco NÃO fica com transação aberta nem com lixo da reconstrução', () => {
  /* Se o rollback não tivesse acontecido, o arquivo ficaria com o lock da
     transação órfã e/ou com a tabela parcial. */
  const db = new Database(dbPath);
  try {
    assert.equal(db.inTransaction, false, 'conexão nova não pode herdar transação');
    const linhas = db.prepare('SELECT COUNT(*) c FROM calendar_links').get().c;
    assert.equal(linhas, 1, 'o vínculo original tem de sobreviver intacto');
    const pk = db.prepare('PRAGMA table_info(calendar_links)').all().filter((c) => c.pk).map((c) => c.name);
    assert.deepEqual(pk, ['event_id'], 'sem migração aplicada, a PK antiga continua — e isso é o certo');
    // E a escrita volta a funcionar normalmente neste arquivo.
    db.prepare("INSERT INTO rides (id, data) VALUES ('r1', '2026-12-23')").run();
    assert.equal(db.prepare('SELECT COUNT(*) c FROM rides').get().c, 1);
  } finally { db.close(); }
});
