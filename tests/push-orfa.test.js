'use strict';
/* ═══════════════════════════════════════════════════════════════════════
   SUBSCRIPTION ÓRFÃ NO ENVIO (#181 / #198)

   Uma subscription de Web Push só vale contra o par VAPID que a emitiu.
   Trocar o par — recriação da LXC, perda do `.env` — não "reconecta" nada:
   o serviço de push passa a recusar o envio com **403**, que não é 410, então
   a linha nem seria limpa pela auto-limpeza. O sintoma é o digest das 18h
   parar de chegar sem erro visível em lugar nenhum.

   Aqui se fixa o comportamento: `sendToAll` PULA a órfã e CONTA, sem apagar
   a linha (o device se reassina sozinho e o ON CONFLICT da rota reaproveita
   a mesma linha), e trata `vapid_key` NULL como válida — é a linha anterior
   à migração, e não há como saber contra qual chave ela foi emitida.

   `sendToAll` nunca tinha teste: os testes do digest injetam um stub de
   `push` inteiro (`tests/push-digest.test.js:90-150`), então a função real
   era área cega. O `web-push` é falseado substituindo `sendNotification` no
   objeto do módulo — o serviço guarda a referência do módulo, não da função.
═══════════════════════════════════════════════════════════════════════ */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-push-orfa-'));
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.VAPID_PUBLIC_KEY = 'chave-atual';
process.env.VAPID_PRIVATE_KEY = 'priv';
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 'training.db');

const db = require('../server/db/init.js');
// `web-push` mora em server/node_modules; daqui o require nu não resolve. É o
// MESMO objeto de módulo que o serviço usa (mesma entrada no require.cache),
// e é isso que faz a substituição de `sendNotification` valer lá dentro.
const webpush = require(require.resolve('web-push', { paths: [path.join(__dirname, '..', 'server')] }));
const push = require('../server/services/push.js');

test.after(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {} });

// setVapidDetails valida formato de chave; aqui as chaves são de mentira.
webpush.setVapidDetails = () => {};

const LOG = { info: () => {}, warn: () => {}, log: () => {} };

function semear(linhas) {
  db.prepare('DELETE FROM push_subscriptions').run();
  const ins = db.prepare(
    'INSERT INTO push_subscriptions (endpoint, p256dh, auth, vapid_key) VALUES (?, ?, ?, ?)');
  for (const [endpoint, chave] of linhas) ins.run(endpoint, 'pk', 'ak', chave);
}

/** Falseia o envio e devolve a lista de endpoints que foram de fato tentados. */
function interceptarEnvio({ status = null } = {}) {
  const tentados = [];
  webpush.sendNotification = async (sub) => {
    tentados.push(sub.endpoint);
    if (status) throw Object.assign(new Error('recusado'), { statusCode: status });
    return { statusCode: 201 };
  };
  return tentados;
}

test('subscription com a chave vigente é enviada', async () => {
  semear([['https://push.example.com/a', 'chave-atual']]);
  const tentados = interceptarEnvio();
  const r = await push.sendToAll(db, { titulo: 'x' }, LOG);
  assert.deepEqual(tentados, ['https://push.example.com/a']);
  assert.equal(r.sent, 1);
  assert.equal(r.orfas, 0);
});

test('subscription assinada com OUTRA chave é pulada, contada e NÃO apagada', async () => {
  semear([['https://push.example.com/velha', 'chave-de-antes']]);
  const tentados = interceptarEnvio();
  const r = await push.sendToAll(db, { titulo: 'x' }, LOG);

  assert.deepEqual(tentados, [], 'não deve nem tentar enviar para a órfã');
  assert.equal(r.orfas, 1);
  assert.equal(r.sent, 0);
  assert.equal(r.failed, 0, 'órfã não é falha de envio — é estado conhecido');

  const row = db.prepare('SELECT * FROM push_subscriptions WHERE endpoint = ?')
    .get('https://push.example.com/velha');
  assert.ok(row, 'a linha fica: o device se reassina e o upsert reaproveita ela');
});

test('`vapid_key` NULL (linha anterior à migração) continua recebendo', async () => {
  semear([['https://push.example.com/antiga', null]]);
  const tentados = interceptarEnvio();
  const r = await push.sendToAll(db, { titulo: 'x' }, LOG);
  assert.deepEqual(tentados, ['https://push.example.com/antiga']);
  assert.equal(r.orfas, 0);
});

test('mistura: só a órfã é pulada', async () => {
  semear([
    ['https://push.example.com/a', 'chave-atual'],
    ['https://push.example.com/b', 'chave-de-antes'],
    ['https://push.example.com/c', null],
  ]);
  const tentados = interceptarEnvio();
  const r = await push.sendToAll(db, { titulo: 'x' }, LOG);
  assert.deepEqual(tentados.sort(), ['https://push.example.com/a', 'https://push.example.com/c']);
  assert.equal(r.sent, 2);
  assert.equal(r.orfas, 1);
});

test('410 segue limpando a linha — a auto-limpeza não foi afetada', async () => {
  semear([['https://push.example.com/expirada', 'chave-atual']]);
  interceptarEnvio({ status: 410 });
  const r = await push.sendToAll(db, { titulo: 'x' }, LOG);
  assert.equal(r.removed, 1);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM push_subscriptions').get().c, 0);
});
