'use strict';
/* Regressão do caminho de UPGRADE de `push_subscriptions` para a #181/#198.
 *
 * A coluna `vapid_key` nasce no `CREATE TABLE` do schema, então num banco novo
 * — que é o que a suíte inteira usa — ela existe por construção e o `ALTER` do
 * array `migrations` nunca é exercitado. O banco de produção é um banco que JÁ
 * EXISTE, com a subscription do aparelho do usuário dentro, e é só ali que o
 * ALTER roda. Mesmo ponto cego que derrubou o boot na #137.
 *
 * O que importa aqui, além de a coluna aparecer: a linha pré-existente fica
 * com `vapid_key` **NULL**, e NULL tem significado — "não há como saber contra
 * qual chave foi emitida", logo vale como válida no envio. Se a migração
 * preenchesse com a chave atual, estaria afirmando algo que não sabe.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(__dirname, '..', 'server')] }));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mig-vapid-'));
const dbPath = path.join(dir, 'training.db');

// Banco "pré-#181": `push_subscriptions` como era, com a subscription dentro.
{
  const antigo = new Database(dbPath);
  antigo.exec(`
    CREATE TABLE push_subscriptions (
      endpoint   TEXT PRIMARY KEY,
      p256dh     TEXT NOT NULL,
      auth       TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  antigo.prepare(`INSERT INTO push_subscriptions (endpoint, p256dh, auth, created_at)
    VALUES ('https://fcm.googleapis.com/sub/do-aparelho', 'pk-real', 'ak-real', '2026-11-20 10:00:00')`).run();
  antigo.close();
}

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.VAPID_PUBLIC_KEY = 'chave-atual';
process.env.VAPID_PRIVATE_KEY = 'priv';
process.env.DATA_DIR = dir;
process.env.DB_PATH = dbPath;

const db = require('../server/db/init.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

const colunas = () => db.prepare("PRAGMA table_info('push_subscriptions')").all();

test('a coluna vapid_key aparece no banco que já existia', () => {
  assert.ok(colunas().some(c => c.name === 'vapid_key'), 'vapid_key tem de existir após o ALTER');
});

test('a subscription pré-existente sobrevive, com vapid_key NULL', () => {
  const row = db.prepare('SELECT * FROM push_subscriptions').get();
  assert.equal(row.endpoint, 'https://fcm.googleapis.com/sub/do-aparelho');
  assert.equal(row.p256dh, 'pk-real');
  assert.equal(row.auth, 'ak-real');
  assert.equal(row.created_at, '2026-11-20 10:00:00', 'o carimbo original não é reescrito');
  assert.equal(row.vapid_key, null,
    'NULL é a resposta honesta: a chave de emissão não foi registrada na época');
});

test('rodar a migração duas vezes é inerte', () => {
  // Segundo boot: o ALTER falha com "duplicate column" e o laço engole, que é
  // o contrato do array `migrations`. Nada de linha perdida ou coluna dobrada.
  delete require.cache[require.resolve('../server/db/init.js')];
  const db2 = require('../server/db/init.js');
  const cols = db2.prepare("PRAGMA table_info('push_subscriptions')").all();
  assert.equal(cols.filter(c => c.name === 'vapid_key').length, 1);
  assert.equal(db2.prepare('SELECT COUNT(*) c FROM push_subscriptions').get().c, 1);
});
