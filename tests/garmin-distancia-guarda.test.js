'use strict';
// Guarda de distância manual em garmin_activities (BUG-102).
//
// A atividade 21591570301 (18/01/2026) veio da Garmin com `distance: 15300`
// sobre 317 s de movimento — 170,7 km/h — enquanto o `maxSpeed` da MESMA
// resposta diz 7,399 m/s (26,6 km/h). A corrupção é da própria Garmin, não de
// leitura nossa: os dois endpoints de resumo dela repetem 15300, e só o fluxo
// de amostras (`sumDistance` final = 1303,67 m) e a polyline (~1,33 km) contam
// a verdade. Como a Garmin não expõe edição de distância, o conserto vive no
// nosso banco — e sem esta marca ele sumiria no primeiro sync de janela longa
// (o automático pega 90 dias e não alcança janeiro, mas o manual aceita 1095).
//
// Mesma mecânica de `calorias_ignorada` (#192), com uma diferença que é a razão
// deste arquivo existir: a marca protege DUAS colunas. A Garmin deriva
// `velocidade_avg` da distância, então ela veio errada pelo mesmo fator;
// proteger só a distância devolveria o par incoerente a cada sync.
//
// O banco é montado com o schema ANTIGO (sem a coluna) e com dado dentro, e só
// então db/init.js é carregado — o deploy num banco que já existe, que é o modo
// de falha que a suíte não vê quando cria SQLite vazio (a lição da #137).
const test   = require('node:test');
const assert = require('node:assert');
const os     = require('os');
const path   = require('path');
const fs     = require('fs');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(__dirname, '..', 'server')] }));

const dir    = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-dist-guarda-'));
const dbPath = path.join(dir, 'training.db');

// Os números reais de produção, medidos em 13/12/2026.
const ID_PODRE      = 21591570301;
const DIST_GARMIN   = 15300;              // o que a Garmin insiste em devolver
const DIST_REAL     = 1303.6700439453125; // sumDistance final do fluxo de amostras
const VEL_GARMIN    = 47.413045095074;    // 170,7 km/h
const VEL_REAL      = DIST_REAL / 317;    // 4,1125 m/s = 14,8 km/h
const VMAX          = 7.39900016784668;   // 26,6 km/h — MENOR que a média "oficial"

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
    (id_garmin, nome, tipo, data_inicio, inicio_local, distancia_m, tempo_mov_s,
     fc_media, fc_max, velocidade_avg, velocidade_max, calorias)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  ins.run(ID_PODRE, 'São Paulo Bicicleta', 'cycling', '2026-01-18', '2026-01-18 18:00:00',
          DIST_GARMIN, 317, 119, 135, VEL_GARMIN, VMAX, 48);
  // Ride de controle: tem de continuar espelhando a Garmin em tudo.
  ins.run(25220748700, 'ride normal', 'road_biking', '2026-11-27', '2026-11-27 20:10:43',
          47859, 8297, 139, 174, 5.77, 13.2, 1156);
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

// O que o sync faz: o mesmo SQL, com o payload que a Garmin devolveria hoje.
function sincronizar(id, campos = {}) {
  db.prepare(garmin.ACTIVITY_UPSERT_SQL).run({
    id_garmin: id, nome: 'São Paulo Bicicleta', tipo: 'cycling',
    data_inicio: '2026-01-18', inicio_local: '2026-01-18 18:00:00', inicio_gmt: null,
    distancia_m: DIST_GARMIN, tempo_mov_s: 317, tempo_total_s: 323, elevacao_m: 4,
    fc_media: 119, fc_max: 135, watts_avg: null, watts_max: null, cadencia_avg: null,
    velocidade_avg: VEL_GARMIN, velocidade_max: VMAX, calorias: 48, device_id: 3417741260,
    payload: '{}', ...campos,
  });
}

const ler = (id) => db.prepare('SELECT * FROM garmin_activities WHERE id_garmin = ?').get(id);

/* ── Migração ─────────────────────────────────────────────────────────── */

test('banco antigo sobe e ganha distancia_ignorada com DEFAULT 0', () => {
  const col = db.prepare('PRAGMA table_info(garmin_activities)').all()
    .find((c) => c.name === 'distancia_ignorada');
  assert.ok(col, 'a coluna tem de existir');
  assert.strictEqual(col.dflt_value, '0');
  assert.strictEqual(col.notnull, 1, 'NOT NULL — nada de três estados');
});

test('nenhuma linha nasce marcada, e o dado ruim continua lá até ser tratado', () => {
  // Marcar na migração seria a migração decidir sozinha qual distância é boa —
  // com um invariante que ela não tem como checar em cada linha.
  const linhas = db.prepare('SELECT id_garmin, distancia_ignorada FROM garmin_activities ORDER BY id_garmin').all();
  assert.deepStrictEqual(linhas.map((l) => l.distancia_ignorada), [0, 0]);
  assert.strictEqual(ler(ID_PODRE).distancia_m, DIST_GARMIN);
});

/* ── A guarda ─────────────────────────────────────────────────────────── */

test('sem a marca, o sync sobrescreve a distância — comportamento de sempre', () => {
  sincronizar(25220748700, {
    id_garmin: 25220748700, data_inicio: '2026-11-27', inicio_local: '2026-11-27 20:10:43',
    distancia_m: 48000, velocidade_avg: 5.8,
  });
  const r = ler(25220748700);
  assert.strictEqual(r.distancia_m, 48000, 'atividade normal segue espelhando a Garmin');
  assert.strictEqual(r.velocidade_avg, 5.8);
});

test('COM a marca, o sync não sobrescreve nem a distância nem a média', () => {
  // O tratamento real: grava o valor da própria Garmin (o fluxo de amostras) e
  // marca a linha.
  db.prepare(`UPDATE garmin_activities
                 SET distancia_m = ?, velocidade_avg = ?, distancia_ignorada = 1
               WHERE id_garmin = ?`).run(DIST_REAL, VEL_REAL, ID_PODRE);

  sincronizar(ID_PODRE);   // a Garmin insiste nos 15300

  const r = ler(ID_PODRE);
  assert.strictEqual(r.distancia_m, DIST_REAL, 'a distância corrigida sobrevive ao sync');
  assert.strictEqual(r.velocidade_avg, VEL_REAL, 'a média vem junto — senão o par volta a ser incoerente');
  assert.strictEqual(r.distancia_ignorada, 1, 'e a marca também — senão o próximo sync desfaz');
});

test('a linha corrigida satisfaz o invariante físico que a rota de recordes cobra', () => {
  // É o mesmo filtro de /api/activities/ride-records: média <= pico. Antes do
  // conserto esta atividade o violava, e era o único registro do banco a fazê-lo.
  const r = ler(ID_PODRE);
  assert.ok(r.velocidade_avg <= r.velocidade_max,
    `média ${r.velocidade_avg} precisa caber sob o pico ${r.velocidade_max}`);
  assert.strictEqual(+(r.velocidade_avg * 3.6).toFixed(1), 14.8);
});

test('a marca protege a distância, mas o RESTO continua espelhando a Garmin', () => {
  // A ride é real: tempo, FC e elevação estão corretos e devem seguir
  // atualizando. Só a distância (e a média derivada dela) é que não.
  sincronizar(ID_PODRE, { fc_max: 141, elevacao_m: 9, velocidade_max: 7.5, calorias: 51 });

  const r = ler(ID_PODRE);
  assert.strictEqual(r.distancia_m, DIST_REAL, 'protegida');
  assert.strictEqual(r.velocidade_avg, VEL_REAL, 'protegida');
  assert.strictEqual(r.fc_max, 141, 'FC atualizou');
  assert.strictEqual(r.elevacao_m, 9, 'elevação atualizou');
  assert.strictEqual(r.velocidade_max, 7.5, 'o PICO não é protegido — é o campo que estava certo');
  assert.strictEqual(r.calorias, 51, 'caloria segue a Garmin: esta linha não tem a marca de #192');
});

test('as duas marcas são independentes', () => {
  // Uma atividade pode ter distância corrigida e caloria da Garmin, ou o
  // contrário. Elas não se confundem.
  const r = ler(ID_PODRE);
  assert.strictEqual(r.distancia_ignorada, 1);
  assert.strictEqual(r.calorias_ignorada, 0);
});

test('atividade NOVA nasce desmarcada e é sobrescrita normalmente', () => {
  const nova = { id_garmin: 99999999999, data_inicio: '2026-03-02', inicio_local: '2026-03-02 07:00:00' };
  sincronizar(99999999999, { ...nova, distancia_m: 20000 });
  assert.strictEqual(ler(99999999999).distancia_ignorada, 0);
  sincronizar(99999999999, { ...nova, distancia_m: 21000 });
  assert.strictEqual(ler(99999999999).distancia_m, 21000);
});

/* ── Efeito nos totais (o que a issue #268 reclamava) ─────────────────── */

test('o total de janeiro deixa de carregar os 14 km que não existiram', () => {
  const jan = db.prepare(`
    SELECT COUNT(*) AS atividades, ROUND(SUM(distancia_m) / 1000.0, 1) AS km
      FROM garmin_activities WHERE substr(data_inicio, 1, 7) = '2026-01'`).get();
  assert.strictEqual(jan.atividades, 1, 'a atividade continua existindo — ela aconteceu');
  assert.strictEqual(jan.km, 1.3, 'com a distância real, não com os 15,3 km');
});
