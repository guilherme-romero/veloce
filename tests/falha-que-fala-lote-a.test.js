'use strict';
/* Lote A — "falha silenciosa": cinco issues da mesma família (#349–#353).
 *
 * O padrão que une as cinco: algo falha e o sistema reporta sucesso, ou perde o
 * registro de que falhou. É a terceira vez que o projeto trata essa classe —
 * #194 (carimbo cego), #228 (carimbo antes do sucesso), #343 (upsert que apagava
 * histórico reportando 200) —, e o `CLAUDE.md` já diz a regra: "log sem tela
 * ninguém lê".
 *
 * Cada caso abaixo nomeia a issue que cobre.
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

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-lote-a-'));
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 't.db');
const db = require('../server/db/init.js');
const jobMeta = require('../server/utils/job-meta.js');
const manutencao = require('../server/services/manutencao.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

// ── #351/#353 · o carimbo durável ─────────────────────────────────────

test('job_meta: sucesso carimba, e só em sucesso', () => {
  assert.strictEqual(jobMeta.jaFez(db, 'teste-ok', '2026-12'), false);
  jobMeta.marcarOk(db, 'teste-ok', '2026-12');
  assert.strictEqual(jobMeta.jaFez(db, 'teste-ok', '2026-12'), true);
  // Mês seguinte não herda o carimbo do anterior.
  assert.strictEqual(jobMeta.jaFez(db, 'teste-ok', '2027-01'), false);
});

test('falha NÃO carimba sucesso — é o defeito nº 2 da #351', () => {
  /* O `Set` antigo era marcado ANTES de enviar: falha de render ou de envio
     deixava o mês marcado como feito, o slot seguinte não retentava, e ficava
     só um log.error. Mês inteiro sem relatório. */
  jobMeta.marcarErro(db, 'teste-falha', 'renderPng explodiu');
  assert.strictEqual(jobMeta.jaFez(db, 'teste-falha', '2026-12'), false,
    'erro não pode contar como feito');
  const r = jobMeta.ler(db, 'teste-falha');
  assert.strictEqual(r.ultimo_erro, 'renderPng explodiu');
  assert.ok(r.erro_desde, 'a primeira falha da sequência fica registrada');
});

test('erro_desde guarda a PRIMEIRA falha, não a última', () => {
  /* É a distinção entre tropeço e problema instalado — e o defeito que a #163
     documentou: cada ciclo reiniciando o "desde quando" faz três dias de falha
     parecerem trinta segundos. */
  jobMeta.marcarErro(db, 'teste-seq', 'primeira');
  const primeiro = jobMeta.ler(db, 'teste-seq').erro_desde;
  jobMeta.marcarErro(db, 'teste-seq', 'segunda');
  const depois = jobMeta.ler(db, 'teste-seq');
  assert.strictEqual(depois.erro_desde, primeiro, 'erro_desde não pode andar');
  assert.strictEqual(depois.ultimo_erro, 'segunda', 'mas o último erro é o mais recente');
});

test('sucesso ENCERRA a sequência de falhas', () => {
  jobMeta.marcarErro(db, 'teste-cura', 'caiu');
  assert.ok(jobMeta.ler(db, 'teste-cura').erro_desde);
  jobMeta.marcarOk(db, 'teste-cura');
  const r = jobMeta.ler(db, 'teste-cura');
  assert.strictEqual(r.erro_desde, null, 'problema resolvido não pode ficar na tela para sempre');
  assert.strictEqual(r.ultimo_erro, null);
  assert.ok(r.ultimo_ok);
});

test('#351: o Set de memória do relatório foi embora, e o tick reavalia', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'scheduler.js'), 'utf8');
  assert.ok(!/_relatorioEnviado/.test(src), 'o Set voltou — restart duplica ou some com o mês');
  assert.match(src, /jobMeta\.jaFez\(db, JOB_RELATORIO, mesKey\)/);
  // `>=` e não `===`: servidor fora das 8h às 8h59 do dia 1º nunca enviava.
  assert.match(src, /now\.getHours\(\) >= RELATORIO_HORA/);
  // E o carimbo vem DEPOIS do envio, encadeado no `.then`.
  const bloco = src.slice(src.indexOf('JOB_RELATORIO, mesKey)'), src.indexOf('Digest de push'));
  assert.ok(bloco.indexOf('runRelatorioMensal') < bloco.indexOf('marcarOk'),
    'carimbar antes de enviar é exatamente o defeito da #228');
});

test('#353: cada fonte do sync carimba o próprio resultado', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'scheduler.js'), 'utf8');
  for (const fonte of ['garmin-acts', 'garmin-health', 'garmin-readiness', 'garmin-weights', 'strava']) {
    assert.ok(src.includes(`porFonte('${fonte}'`), `fonte sem telemetria própria: ${fonte}`);
  }
  const rota = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'garmin.js'), 'utf8');
  assert.match(rota, /st\.fontes =/, 'sem chegar à TELA, isto é só mais um log que ninguém lê');
});

// ── #352 · a manutenção que dizia "concluído" ─────────────────────────

test('#352: passo com erro é reportado, não engolido', () => {
  const r = {
    preRestore: { apagados: [], bytes: 0 },
    permissoes: { erro: 'EACCES: permission denied', corrigidos: [] },
    vacuum: { erro: 'database is locked', liberados: 0 },
    pushSent: { removidas: 0 },
  };
  const erros = manutencao.errosDosPassos(r);
  assert.strictEqual(erros.length, 2, JSON.stringify(erros));
  assert.ok(erros.some((e) => e.startsWith('permissoes:')), 'o log tem de dizer QUAL passo falhou');
  assert.ok(erros.some((e) => e.startsWith('vacuum:')));
});

test('#352: ciclo sem erro não inventa alarme', () => {
  const erros = manutencao.errosDosPassos({ preRestore: { apagados: [] }, pushSent: { removidas: 0 } });
  assert.deepStrictEqual(erros, []);
});

test('#352: o erro sai em log.error — "concluído" com contador zerado era o bug', async () => {
  /* O passo que mais pesa é o de SEGURANÇA (chmod 600 dos ZIPs, que carregam o
     banco inteiro). Falhar calado ali deixava o arquivo frouxo e o log dizendo
     "ciclo concluído". */
  const falas = [];
  const log = {
    info: (o, m) => falas.push(['info', m]),
    warn: (o, m) => falas.push(['warn', m]),
    error: (o, m) => falas.push(['error', m, o]),
  };
  // `fs` dublê: readdirSync explode, então os passos de arquivo devolvem { erro }.
  const fsRuim = {
    readdirSync: () => { throw new Error('EACCES: permission denied'); },
    statSync: () => ({ size: 0 }), unlinkSync: () => {}, chmodSync: () => {}, rmSync: () => {},
    existsSync: () => false,
  };
  const r = await manutencao.rodar(db, log, { fs: fsRuim, garmin: { podarCache: async () => ({ removidas: 0 }) } });
  assert.ok(r.erros.length > 0, 'os passos de arquivo tinham de ter falhado');
  const temError = falas.some(([nivel]) => nivel === 'error');
  assert.ok(temError, `falhou calado: ${JSON.stringify(falas.map((f) => f.slice(0, 2)))}`);
});
