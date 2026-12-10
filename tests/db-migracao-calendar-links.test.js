'use strict';
/* Regressão do caminho de UPGRADE do `calendar_links` para a #251.
 *
 * Por que este arquivo existe: a #251 troca a PK da tabela de `event_id` para
 * `ride_id`, e SQLite não faz isso com ALTER — é reconstrução. O banco de
 * produção é um banco que JÁ EXISTE, com 29 vínculos dentro, e a reconstrução
 * só roda ali. Num banco novo o `CREATE TABLE` do schema já nasce na forma
 * nova, então a suíte inteira passaria por cima deste caminho (o mesmo ponto
 * cego que derrubou o boot na #137 e que a #186 documentou).
 *
 * Aqui a tabela é montada na forma ANTIGA, com vínculo real dentro e o passeio
 * correspondente, e só então o `db/init.js` é carregado — reproduzindo o
 * deploy.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(__dirname, '..', 'server')] }));

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mig-cl-'));
const dbPath = path.join(dir, 'training.db');

// Banco "pré-#251": `calendar_links` como era, com dado dentro.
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
    CREATE UNIQUE INDEX idx_calendar_links_ride ON calendar_links(ride_id);
    CREATE TABLE rides (
      id   TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      destino TEXT
    );
  `);
  antigo.prepare("INSERT INTO rides (id, data, destino) VALUES ('ride_a', '2026-12-24', 'Rapha 500')").run();
  antigo.prepare("INSERT INTO rides (id, data, destino) VALUES ('ride_b', '2026-12-20', 'CRITZ')").run();
  antigo.prepare(`INSERT INTO calendar_links (event_id, ride_id, origem, marcador, updated_at)
    VALUES ('ev_google', 'ride_a', 'google', 'hash-a', '2026-12-10T19:30:00Z')`).run();
  antigo.prepare(`INSERT INTO calendar_links (event_id, ride_id, origem, marcador, updated_at)
    VALUES ('ev_veloce', 'ride_b', 'veloce', 'hash-b', '2026-12-10T19:30:00Z')`).run();
  // Vínculo órfão: o passeio não existe mais. A migração não pode derrubar o
  // boot por causa dele — `dia` fica nulo e o inbox trata (cai no `data` do
  // passeio, que também não existe, e o dia é ignorado).
  antigo.prepare(`INSERT INTO calendar_links (event_id, ride_id, origem, marcador, updated_at)
    VALUES ('ev_orfao', 'ride_sumiu', 'veloce', 'hash-c', '2026-12-10T19:30:00Z')`).run();
  antigo.close();
}

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = dir;
process.env.DB_PATH = dbPath;

// Reconstrução malfeita faz este require lançar — o modo de falha que o deploy
// veria, com a API inteira não subindo.
const db = require('../server/db/init.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

test('a PK passa a ser ride_id, e event_id deixa de ser único', () => {
  const info = db.prepare('PRAGMA table_info(calendar_links)').all();
  assert.deepEqual(info.filter((c) => c.pk).map((c) => c.name), ['ride_id']);

  // O que a #251 precisa: DOIS vínculos para o MESMO evento (um por dia).
  const ins = db.prepare(`INSERT INTO calendar_links
    (ride_id, event_id, origem, marcador, dia, span_dias, updated_at)
    VALUES (?, 'ev_span', 'google', 'h', ?, 8, '2026-12-10T20:00:00Z')`);
  ins.run('ride_d1', '2026-12-24');
  ins.run('ride_d2', '2026-12-25');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM calendar_links WHERE event_id = 'ev_span'").get().n, 2);
});

test('o invariante que protege a ida sobrevive: UM passeio, UM evento', () => {
  // Era o `UNIQUE(ride_id)`, cuja razão está documentada no schema: um
  // "Duplicar" na interface do Google copia o `extendedProperties` e criaria
  // um segundo vínculo para o mesmo passeio, fazendo `eventIdDe` escrever num
  // evento arbitrário dos dois. Agora é a PK que trava.
  assert.throws(() => {
    db.prepare(`INSERT INTO calendar_links (ride_id, event_id, origem, updated_at)
      VALUES ('ride_a', 'ev_copia', 'google', '2026-12-10T20:00:00Z')`).run();
  }, /UNIQUE constraint failed/i);
});

test('os vínculos que existiam continuam lá, com origem e marcador intactos', () => {
  const a = db.prepare("SELECT * FROM calendar_links WHERE ride_id = 'ride_a'").get();
  assert.equal(a.event_id, 'ev_google');
  assert.equal(a.origem, 'google', 'perder a origem faria a ida dar PUT num evento do usuário');
  assert.equal(a.marcador, 'hash-a', 'perder o marcador faria tudo voltar do pull como "editado"');
  assert.equal(a.updated_at, '2026-12-10T19:30:00Z');

  const b = db.prepare("SELECT * FROM calendar_links WHERE ride_id = 'ride_b'").get();
  assert.equal(b.origem, 'veloce');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM calendar_links').get().n, 5,
    'os 3 antigos + os 2 do span inserido acima');
});

test('o `dia` nasce com a data do passeio — o span de 1 é o dia dele', () => {
  // Sem isso o primeiro pull depois do deploy veria "dia do intervalo sem
  // passeio" e criaria um SEGUNDO passeio para 24/12.
  assert.equal(db.prepare("SELECT dia FROM calendar_links WHERE ride_id = 'ride_a'").get().dia, '2026-12-24');
  assert.equal(db.prepare("SELECT dia FROM calendar_links WHERE ride_id = 'ride_b'").get().dia, '2026-12-20');
  assert.equal(db.prepare("SELECT span_dias FROM calendar_links WHERE ride_id = 'ride_a'").get().span_dias, 1);
});

test('vínculo órfão não derruba a migração — só fica sem dia', () => {
  const o = db.prepare("SELECT * FROM calendar_links WHERE ride_id = 'ride_sumiu'").get();
  assert.ok(o, 'o vínculo órfão sobreviveu; ele é a memória que impede ressurreição');
  assert.equal(o.dia, null);
});

test('rodar a reconstrução DUAS vezes não quebra (todo restart do serviço)', () => {
  // O guard é a própria PK. Sem ele, o segundo boot tentaria recriar a tabela
  // e cairia em "table calendar_links_novo already exists" — ou, pior,
  // reconstruiria a tabela já boa e zeraria os `dia` que o pull preencheu.
  const antes = db.prepare('SELECT * FROM calendar_links ORDER BY ride_id').all();
  delete require.cache[require.resolve('../server/db/init.js')];
  const db2 = require('../server/db/init.js');
  const depois = db2.prepare('SELECT * FROM calendar_links ORDER BY ride_id').all();
  assert.deepEqual(depois, antes);
  try { db2.close(); } catch (_) {}
});
