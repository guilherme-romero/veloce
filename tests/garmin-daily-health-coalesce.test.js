'use strict';
/* Sync degradado não pode APAGAR histórico de saúde (#343).
 *
 * O defeito: 19 das 21 colunas do `DAILY_HEALTH_UPSERT_SQL` gravavam
 * `col=excluded.col` CRU. Do outro lado, `cmd_daily_health`
 * (server/garmin/garmin_cli.py) tem SEIS blocos `except Exception: pass`, um
 * por família de dado — com a sessão válida e as leituras falhando, ele emite
 * linhas só com `{"data"}` e **sai com código 0**.
 *
 * Juntando os dois: um sync com a Garmin degradada zerava sono, HRV, stress,
 * FC e passos em até 30 dias, reportando sucesso e sem logar nada.
 *
 * A janela de 30 dias e os 48 syncs/dia faziam a degradação passageira se
 * auto-reparar — e era isso que escondia o defeito. O caso que NÃO se repara
 * é um endpoint morrer de vez, como a rota `/details` fez em 21/12 (#298).
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const RAIZ = path.join(__dirname, '..');
/* O `services/garmin.js` alcança o `config`, que aborta sem estas variáveis.
   Mesmo preâmbulo que os testes de migração usam. */
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
const garmin = require('../server/services/garmin.js');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-dh-'));

/* ⚠️ Monta o banco pelo `db/init.js`, não pelo `schema-training.sql` direto:
   `spo2_medio`, `spo2_minimo` e `idade_fitness` nascem no bloco `migrations`,
   não no schema — é a regra do projeto para coluna acrescentada depois. Com o
   schema cru, o upsert falha com "no such column" e o teste mediria outra
   coisa. */
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 't.db');
const db = require('../server/db/init.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

const upsert = () => db.prepare(garmin.DAILY_HEALTH_UPSERT_SQL);

/** Dia completo, como um sync saudável traz. */
const DIA_BOM = {
  data: '2026-12-01', passos: 11234, kcal_total: 2500, kcal_ativa: 800,
  distancia_m: 8400, fc_repouso: 48, fc_min: 42, fc_max: 171,
  sono_total_s: 27000, sono_deep_s: 5400, sono_light_s: 16200, sono_rem_s: 5400,
  stress_avg: 31, stress_max: 88, body_battery_max: 97, body_battery_drain: 54,
  hrv_semanal_avg: 61, hrv_noite_avg: 58, hrv_status: 'BALANCED',
  spo2_medio: 95, spo2_minimo: 89, idade_fitness: 34,
};

/** O que o CLI emite quando as 6 leituras falham: só a data. */
const DIA_VAZIO = Object.fromEntries(Object.keys(DIA_BOM).map((k) => [k, k === 'data' ? DIA_BOM.data : null]));

test('um sync degradado NÃO apaga o dia já gravado', () => {
  upsert().run(DIA_BOM);
  upsert().run(DIA_VAZIO);   // a passada ruim

  const linha = db.prepare('SELECT * FROM garmin_daily_health WHERE data = ?').get(DIA_BOM.data);
  for (const [col, esperado] of Object.entries(DIA_BOM)) {
    assert.equal(linha[col], esperado,
      `${col} foi apagado por um sync que não trouxe o dado — é a perda silenciosa da #343`);
  }
});

test('TODAS as 21 colunas estão protegidas, não só duas', () => {
  /* Guarda estrutural: a regressão provável é alguém acrescentar coluna nova
     e esquecer o COALESCE, reabrindo o buraco para aquele campo só. */
  const sql = garmin.DAILY_HEALTH_UPSERT_SQL;
  const corpo = sql.slice(sql.indexOf('DO UPDATE SET'));
  const cruas = [...corpo.matchAll(/(\w+)=excluded\.\w+(?!\s*,\s*garmin_daily_health)/g)]
    .map((m) => m[1])
    .filter((c) => !corpo.includes(`${c}=COALESCE`));
  assert.deepEqual(cruas, [],
    `colunas gravando excluded CRU (apagam o histórico quando o sync não traz): ${cruas.join(', ')}`);
  // E a contagem bate com o INSERT, para coluna nova não passar despercebida.
  const noInsert = sql.slice(sql.indexOf('(') + 1, sql.indexOf(') VALUES')).split(',').length;
  const comCoalesce = [...corpo.matchAll(/=COALESCE\(/g)].length;
  assert.equal(comCoalesce, noInsert - 1, 'toda coluna do INSERT, menos a PK `data`, precisa de COALESCE');
});

test('valor NOVO continua sobrescrevendo o antigo', () => {
  /* O COALESCE não pode congelar o dado: quando a Garmin traz valor, ele
     entra. É o contraponto do primeiro teste. */
  const d = { ...DIA_BOM, data: '2026-12-02' };
  upsert().run(d);
  upsert().run({ ...DIA_VAZIO, data: '2026-12-02', passos: 15000, hrv_status: 'UNBALANCED' });

  const linha = db.prepare('SELECT * FROM garmin_daily_health WHERE data = ?').get('2026-12-02');
  assert.equal(linha.passos, 15000, 'valor novo tem de sobrescrever');
  assert.equal(linha.hrv_status, 'UNBALANCED', 'vale também para TEXT');
  assert.equal(linha.sono_total_s, DIA_BOM.sono_total_s, 'o que não veio continua preservado');
});
