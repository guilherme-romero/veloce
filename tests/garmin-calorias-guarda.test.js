'use strict';
// Guarda de caloria manual em garmin_activities (#192).
//
// A Garmin devolve caloria impossível de vez em quando: duas rides de
// fev/2026 vieram com 2.364 e 2.098 kcal/h contra uma base de 540–571, e o
// resto dos campos (distância, tempo, FC) estava correto. Zerar a caloria no
// banco não bastava: o upsert fazia `calorias=excluded.calorias`, o sync
// automático pega 90 dias — que não alcança fevereiro — mas o manual aceita
// **1095**, então um sync de janela longa traria os valores de volta em
// silêncio.
//
// Aqui o banco é montado com o schema ANTIGO (sem a coluna) e com dado dentro,
// e só então db/init.js é carregado — reproduzindo o deploy num banco que já
// existe, que é o modo de falha que a suíte não vê porque cria SQLite vazio
// (a lição da #137).
const test   = require('node:test');
const assert = require('node:assert');
const os     = require('os');
const path   = require('path');
const fs     = require('fs');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(__dirname, '..', 'server')] }));

const dir    = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-cal-guarda-'));
const dbPath = path.join(dir, 'training.db');

// Banco "pré-#192": garmin_activities como era, com as duas rides reais.
{
  const antigo = new Database(dbPath);
  antigo.exec(`
    CREATE TABLE garmin_activities (
      id_garmin       INTEGER PRIMARY KEY,
      nome            TEXT,
      tipo            TEXT,
      data_inicio     TEXT NOT NULL,
      inicio_local    TEXT NOT NULL,
      inicio_gmt      TEXT,
      distancia_m     REAL,
      tempo_mov_s     INTEGER,
      tempo_total_s   INTEGER,
      elevacao_m      REAL,
      fc_media        REAL,
      fc_max          REAL,
      watts_avg       REAL,
      watts_max       REAL,
      cadencia_avg    REAL,
      velocidade_avg  REAL,
      velocidade_max  REAL,
      calorias        REAL,
      device_id       INTEGER,
      polyline        TEXT,
      payload         TEXT,
      imported_at     TEXT DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const ins = antigo.prepare(`INSERT INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, distancia_m, tempo_mov_s, fc_media, fc_max, calorias)
    VALUES (?,?,?,?,?,?,?,?,?,?)`);
  // Os dois registros reais de produção, com FC plausível — a ride é boa, só
  // a caloria é que não.
  ins.run(21878343551, 'São Paulo Ciclismo', 'cycling', '2026-02-15', '2026-02-15 07:00:00', 12700, 2940, 160, 179, 1970);
  ins.run(21923306488, 'São Paulo Ciclismo', 'cycling', '2026-02-19', '2026-02-19 07:00:00', 26000, 4980, 151, 181, 2903);
  // Uma ride normal, de controle: ela TEM de continuar sendo sobrescrita.
  ins.run(25220748700, 'ride normal', 'road_biking', '2026-11-27', '2026-11-27 20:10:43', 47859, 8297, 139, 174, 1156);
  antigo.close();
}

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = dir;
process.env.DB_PATH = dbPath;

const db = require('../server/db/init.js');
const garmin = require('../server/services/garmin.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

// Simula o que o sync faz: o mesmo SQL, com o payload que a Garmin devolveria.
function sincronizar(id, campos = {}) {
  db.prepare(garmin.ACTIVITY_UPSERT_SQL).run({
    id_garmin: id, nome: 'São Paulo Ciclismo', tipo: 'cycling',
    data_inicio: '2026-02-15', inicio_local: '2026-02-15 07:00:00', inicio_gmt: null,
    distancia_m: 12700, tempo_mov_s: 2940, tempo_total_s: 3000, elevacao_m: 120,
    fc_media: 160, fc_max: 179, watts_avg: null, watts_max: null, cadencia_avg: 70,
    velocidade_avg: 4.3, velocidade_max: 11.0, calorias: 1970, device_id: null,
    payload: '{}', ...campos,
  });
}

const ler = (id) => db.prepare('SELECT * FROM garmin_activities WHERE id_garmin = ?').get(id);

/* ── Migração ─────────────────────────────────────────────────────────── */

test('banco pré-#192 sobe e ganha calorias_ignorada com DEFAULT 0', () => {
  const col = db.prepare('PRAGMA table_info(garmin_activities)').all()
    .find((c) => c.name === 'calorias_ignorada');
  assert.ok(col, 'a coluna tem de existir');
  assert.equal(col.dflt_value, '0');
  assert.equal(col.notnull, 1, 'NOT NULL — nada de três estados');
});

test('as atividades que já existiam sobrevivem, e nenhuma nasce marcada', () => {
  // Marcar na migração seria decidir por conta própria quais calorias são
  // boas. A migração só cria a coluna; marcar é ato deliberado.
  const linhas = db.prepare('SELECT id_garmin, calorias, calorias_ignorada FROM garmin_activities ORDER BY id_garmin').all();
  assert.equal(linhas.length, 3);
  assert.deepEqual(linhas.map((l) => l.calorias_ignorada), [0, 0, 0]);
  assert.equal(ler(21878343551).calorias, 1970, 'o dado continua lá até ser tratado');
  assert.equal(ler(25220748700).fc_media, 139, 'a ride de controle, intacta');
});

/* ── A guarda ─────────────────────────────────────────────────────────── */

test('sem a marca, o sync sobrescreve a caloria — comportamento de sempre', () => {
  sincronizar(25220748700, { id_garmin: 25220748700, calorias: 2222 });
  assert.equal(ler(25220748700).calorias, 2222, 'atividade normal segue espelhando a Garmin');
});

test('COM a marca, o sync NÃO sobrescreve a caloria', () => {
  // É o tratamento real: zera a caloria e marca a linha.
  db.prepare('UPDATE garmin_activities SET calorias = NULL, calorias_ignorada = 1 WHERE id_garmin = ?')
    .run(21878343551);

  sincronizar(21878343551, { calorias: 1970 });   // a Garmin insiste no valor ruim

  const r = ler(21878343551);
  assert.equal(r.calorias, null, 'a caloria zerada sobrevive ao sync');
  assert.equal(r.calorias_ignorada, 1, 'e a marca também — senão o próximo sync desfaz');
});

test('a marca protege a caloria, mas o RESTO continua espelhando a Garmin', () => {
  // A ride é real: distância, tempo e FC estão corretos e devem seguir
  // atualizando. Só a caloria é que não.
  sincronizar(21878343551, { calorias: 9999, distancia_m: 13500, fc_max: 182, elevacao_m: 199 });

  const r = ler(21878343551);
  assert.equal(r.calorias, null, 'protegida');
  assert.equal(r.distancia_m, 13500, 'distância atualizou');
  assert.equal(r.fc_max, 182, 'FC atualizou');
  assert.equal(r.elevacao_m, 199, 'elevação atualizou');
});

test('a guarda preserva o valor gravado, seja ele NULL ou um número corrigido', () => {
  // Se um dia você quiser pôr uma estimativa no lugar do NULL, a guarda vale
  // igual — ela protege o que está no banco, não especificamente o NULL.
  db.prepare('UPDATE garmin_activities SET calorias = 600, calorias_ignorada = 1 WHERE id_garmin = ?')
    .run(21923306488);
  sincronizar(21923306488, { id_garmin: 21923306488, calorias: 2903 });
  assert.equal(ler(21923306488).calorias, 600);
});

test('atividade NOVA nasce desmarcada e é sobrescrita normalmente', () => {
  // Fora de fevereiro de propósito: o teste de agregação abaixo conta o mês.
  const nova = { id_garmin: 99999999999, data_inicio: '2026-03-02', inicio_local: '2026-03-02 07:00:00' };
  sincronizar(99999999999, { ...nova, calorias: 800 });
  assert.equal(ler(99999999999).calorias_ignorada, 0);
  sincronizar(99999999999, { ...nova, calorias: 850 });
  assert.equal(ler(99999999999).calorias, 850);
});

/* ── Efeito no gráfico (#182) ────────────────────────────────────────── */

test('a agregação mensal ignora a caloria zerada mas mantém a atividade', () => {
  // O endpoint de /calorias-mensal usa COALESCE(SUM(calorias),0) e COUNT(*):
  // a ride tratada continua contando como atividade e como TEMPO, só não soma
  // caloria. É o que faz fevereiro cair de 7.712 para o valor real sem o mês
  // sumir do gráfico.
  const fev = db.prepare(`
    SELECT COUNT(*) AS atividades, COALESCE(SUM(calorias), 0) AS kcal, COALESCE(SUM(tempo_mov_s), 0) AS segundos
      FROM garmin_activities WHERE substr(data_inicio, 1, 7) = '2026-02'`).get();
  assert.equal(fev.atividades, 2, 'as duas rides continuam existindo');
  assert.equal(fev.kcal, 600, 'só a que tem valor corrigido soma; a NULL não');
  assert.ok(fev.segundos > 0, 'o tempo das duas continua contando');
});
