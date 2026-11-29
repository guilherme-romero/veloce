'use strict';
// Regressão do caminho de UPGRADE do banco para a #186.
//
// Por que este arquivo existe: toda a suíte cria SQLite vazio, e num banco
// novo o CREATE TABLE do schema-training.sql já traz as colunas — então as
// migrações nunca são exercitadas. O banco de produção é um banco que JÁ
// EXISTE, com 19 colunas em garmin_daily_health e 3 em garmin_sync_meta, e as
// seis colunas novas da #186 só aparecem ali via ALTER TABLE. Foi esse ponto
// cego que derrubou o boot na #137.
//
// Aqui as duas tabelas são montadas com o schema ANTIGO, com linha de dado
// real dentro, e só então o db/init.js é carregado — reproduzindo o deploy.
const test   = require('node:test');
const assert = require('node:assert');
const os     = require('os');
const path   = require('path');
const fs     = require('fs');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(__dirname, '..', 'server')] }));

const dir    = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-mig-gp-'));
const dbPath = path.join(dir, 'training.db');

// Banco "pré-#186": as duas tabelas como eram, e com dado dentro.
{
  const antigo = new Database(dbPath);
  antigo.exec(`
    CREATE TABLE garmin_daily_health (
      data              TEXT PRIMARY KEY,
      passos            INTEGER,
      kcal_total        REAL,
      kcal_ativa        REAL,
      distancia_m       INTEGER,
      fc_repouso        INTEGER,
      fc_min            INTEGER,
      fc_max            INTEGER,
      sono_total_s      INTEGER,
      sono_deep_s       INTEGER,
      sono_light_s      INTEGER,
      sono_rem_s        INTEGER,
      stress_avg        INTEGER,
      stress_max        INTEGER,
      body_battery_max  INTEGER,
      body_battery_drain INTEGER,
      hrv_semanal_avg   INTEGER,
      hrv_noite_avg     INTEGER,
      hrv_status        TEXT,
      imported_at       TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE garmin_sync_meta (
      id          INTEGER PRIMARY KEY CHECK (id = 1),
      last_sync   TEXT,
      last_count  INTEGER DEFAULT 0
    );
  `);
  antigo.prepare(`INSERT INTO garmin_daily_health
    (data, passos, fc_repouso, sono_total_s, hrv_noite_avg, hrv_status)
    VALUES ('2026-11-20', 7321, 54, 25200, 44, 'BALANCED')`).run();
  antigo.prepare("INSERT INTO garmin_sync_meta (id, last_sync, last_count) VALUES (1, '2026-11-20T10:00:00Z', 3)").run();
  antigo.close();
}

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = dir;
process.env.DB_PATH = dbPath;

// Migração fora de ordem faz este require lançar — o modo de falha que o
// deploy veria, com a API inteira não subindo.
const db = require('../server/db/init.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

const colunas = (tabela) => db.prepare(`PRAGMA table_info(${tabela})`).all().map((c) => c.name);

test('banco pré-#186 sobe e ganha spo2_medio, spo2_minimo e idade_fitness', () => {
  const cols = colunas('garmin_daily_health');
  for (const c of ['spo2_medio', 'spo2_minimo', 'idade_fitness']) {
    assert.ok(cols.includes(c), `faltou ${c} — colunas: ${cols.join(',')}`);
  }
});

test('garmin_sync_meta ganha as três colunas de provedor', () => {
  // Elas vivem no banco, e não em memória, porque a chave da Personal API
  // expira sem aviso e um restart zeraria o "indisponível desde".
  const cols = colunas('garmin_sync_meta');
  for (const c of ['ultimo_provedor', 'personal_api_falha_desde', 'personal_api_ultimo_erro']) {
    assert.ok(cols.includes(c), `faltou ${c} — colunas: ${cols.join(',')}`);
  }
});

test('garmin_sync_meta ganha extras_last_sync (#194)', () => {
  // A mesma lição, uma issue depois: os extras têm ciclo próprio (job diário)
  // e, sem esta coluna, a tabela congelar não aparece em lugar nenhum — foi
  // assim que os fitness scores ficaram cinco semanas parados. A coluna é o
  // guard de dedup, a telemetria e o que o card de Conexões mostra.
  const cols = colunas('garmin_sync_meta');
  assert.ok(cols.includes('extras_last_sync'), `faltou extras_last_sync — colunas: ${cols.join(',')}`);

  // E o upsert do service grava nela num banco MIGRADO, não só num novo.
  const garmin = require('../server/services/garmin.js');
  garmin.marcarExtrasSync(db, '2026-11-29T07:00:00.000Z');
  assert.equal(garmin.lerExtrasSync(db), '2026-11-29T07:00:00.000Z');
  assert.equal(db.prepare('SELECT last_count FROM garmin_sync_meta WHERE id=1').get().last_count, 3,
    'marcar extras não pode zerar o resto da linha de meta');
});

test('o dia que já existia sobrevive, com as colunas novas em NULL', () => {
  const row = db.prepare("SELECT * FROM garmin_daily_health WHERE data = '2026-11-20'").get();
  assert.equal(row.passos, 7321, 'dado antigo intacto');
  assert.equal(row.fc_repouso, 54);
  assert.equal(row.hrv_status, 'BALANCED');
  assert.equal(row.spo2_medio, null, 'coluna nova nasce vazia, não com 0');
  assert.equal(row.idade_fitness, null);
});

test('a linha de meta sobrevive e o provedor começa indefinido', () => {
  const row = db.prepare('SELECT * FROM garmin_sync_meta WHERE id = 1').get();
  assert.equal(row.last_count, 3);
  assert.equal(row.ultimo_provedor, null);
  assert.equal(row.personal_api_falha_desde, null);
});

test('o upsert compartilhado roda contra o schema migrado', () => {
  // O SQL real de services/garmin.js, não uma cópia — era a divergência que
  // esta issue também corrigiu (o upsert existia duplicado em dois arquivos).
  const garmin = require('../server/services/garmin.js');
  const upsert = db.prepare(garmin.DAILY_HEALTH_UPSERT_SQL);
  upsert.run(garmin.bindDailyHealth({
    data: '2026-11-21', passos: 100, spo2_medio: 97, spo2_minimo: 90, idade_fitness: 38.9,
  }));
  const row = db.prepare("SELECT * FROM garmin_daily_health WHERE data = '2026-11-21'").get();
  assert.equal(row.spo2_medio, 97);
  assert.equal(row.idade_fitness, 38.9);
});

test('upsert sem idade_fitness NÃO apaga a que já estava gravada', () => {
  // É a razão do COALESCE: a idade fitness só vem nos syncs em que a data
  // estava pendente. Um upsert com NULL apagaria o histórico a cada 30 min.
  const garmin = require('../server/services/garmin.js');
  const upsert = db.prepare(garmin.DAILY_HEALTH_UPSERT_SQL);
  upsert.run(garmin.bindDailyHealth({ data: '2026-11-21', passos: 250 }));
  const row = db.prepare("SELECT * FROM garmin_daily_health WHERE data = '2026-11-21'").get();
  assert.equal(row.passos, 250, 'o que vem sempre, sobrescreve');
  assert.equal(row.idade_fitness, 38.9, 'o que vem às vezes, é preservado');
});

test('upsert da API NÃO apaga a distancia_m que o Python gravou', () => {
  // Medido contra produção: o Python grava a distância do dia INTEIRA (pedal
  // incluído — 49.295 m em 19/11) e a Personal API não tem equivalente, só
  // distância a pé (841 m no mesmo dia). Em vez de mapear uma na outra, a API
  // não escreve a coluna e o COALESCE preserva o histórico. Sem isso, a série
  // ganharia uma descontinuidade de 50x exatamente no dia do deploy.
  const garmin = require('../server/services/garmin.js');
  const upsert = db.prepare(garmin.DAILY_HEALTH_UPSERT_SQL);
  upsert.run(garmin.bindDailyHealth({ data: '2026-11-19', passos: 10, distancia_m: 49295 }));
  upsert.run(garmin.bindDailyHealth({ data: '2026-11-19', passos: 20 }));   // sync via API
  const row = db.prepare("SELECT passos, distancia_m FROM garmin_daily_health WHERE data = '2026-11-19'").get();
  assert.equal(row.passos, 20, 'o que a API traz, sobrescreve');
  assert.equal(row.distancia_m, 49295, 'o que ela não traz, sobrevive');
});

test('o SQL de datas sem idade fitness enxerga a sentinela -1 como preenchida', () => {
  // Sem isso, um dia que a Garmin genuinamente não tem seria rebuscado em
  // todo sync — 48 vezes por dia.
  const garmin = require('../server/services/garmin.js');
  const hoje = db.prepare("SELECT date('now','localtime') AS d").get().d;
  db.prepare(`INSERT INTO garmin_daily_health (data, idade_fitness) VALUES (?, -1)
    ON CONFLICT(data) DO UPDATE SET idade_fitness = -1`).run(hoje);

  const faltam = db.prepare(garmin.DATAS_SEM_IDADE_FITNESS_SQL).all({ days: 3 }).map((r) => r.data);
  assert.ok(!faltam.includes(hoje), `hoje não deveria constar: ${faltam.join(',')}`);
  assert.ok(faltam.length >= 1, 'os outros dias do período seguem pendentes');
  assert.ok(faltam.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d)));
});

test('rodar o boot de novo é idempotente', () => {
  // Restart do serviço no mesmo banco: o ALTER falha com "duplicate column" e
  // o catch do init tem de engolir exatamente esse erro.
  assert.throws(() => db.exec('ALTER TABLE garmin_daily_health ADD COLUMN spo2_medio INTEGER'),
    /duplicate column/i, 'é este erro que o catch do init filtra');
});
