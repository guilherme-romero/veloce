'use strict';
/* O `hill-score` busca a partir do último sucesso, não a janela toda (#361).
 *
 * `listFitnessScores` "parece uma chamada" e faz TRÊS por data
 * (`get_hill_score`, `get_endurance_score`, `get_max_metrics`). Com
 * `EXTRAS_DIAS = 7` são 21 requisições por execução — 42 no dia em que o job
 * falha e o tick de :30 repete.
 *
 * ⚠️ Aqui NÃO serve o filtro por "data ausente" que o daily-health usa (#359).
 * Medido no banco de produção em 23/12/2026: `garmin_fitness_scores` tem 1.099
 * BURACOS em 1.636 dias — 67% das datas não têm linha, porque a Garmin só
 * calcula score em dia com atividade suficiente e o `cmd_hill_score` pula a data
 * quando os três vêm vazios. Buscar "o que falta" rebuscaria essas datas para
 * sempre, 3 chamadas cada.
 *
 * O piso é `extras_last_sync`, carimbado SOMENTE em sucesso desde a #194: ele
 * diz "até aqui eu busquei e os dados chegaram" — a informação que a tabela não
 * tem. E preserva o auto-conserto que a janela de 7 dias existe para dar.
 */
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { EventEmitter } = require('node:events');

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';

const cp = require('node:child_process');
let spawns = [];
cp.spawn = (bin, args) => {
  spawns.push(args.slice(1));
  const child = new EventEmitter();
  child.stdout = new EventEmitter();
  child.stderr = new EventEmitter();
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.emit('data', Buffer.from(JSON.stringify({ items: [] })));
    child.emit('close', 0);
  });
  return child;
};

const garmin = require('../server/services/garmin.js');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-fs-piso-'));
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 't.db');
const db = require('../server/db/init.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

const hoje = db.prepare("SELECT date('now','localtime') d").get().d;
const diaAtras = (n) => db.prepare("SELECT date('now','localtime','-' || ? || ' days') d").get(n).d;
const pendentes = (days = 7) =>
  db.prepare(garmin.DATAS_FITNESS_SCORES_PENDENTES_SQL).all({ days }).map((r) => r.data);

function carimbar(quando) {
  db.prepare(`INSERT INTO garmin_sync_meta (id, extras_last_sync) VALUES (1, ?)
              ON CONFLICT(id) DO UPDATE SET extras_last_sync=excluded.extras_last_sync`).run(quando);
}

test('sem carimbo: janela inteira — é o backfill do primeiro deploy', () => {
  const p = pendentes(7);
  assert.strictEqual(p.length, 7, `vieram ${p.length}: ${p.join(',')}`);
  assert.strictEqual(p[p.length - 1], hoje);
});

test('job que rodou ontem: 2 datas — o corte que vale 71%', () => {
  carimbar(`${diaAtras(1)}T07:30:00.000Z`);
  const p = pendentes(7);
  assert.deepStrictEqual(p, [diaAtras(1), hoje],
    'inclui a data do carimbo de novo porque o score daquele dia ainda podia mudar');
  assert.strictEqual(p.length * 3, 6, '3 requisições por data');
});

test('job parado há 4 dias: pede as 5 — o auto-conserto da #194 fica de pé', () => {
  carimbar(`${diaAtras(4)}T07:30:00.000Z`);
  const p = pendentes(7);
  assert.strictEqual(p.length, 5, p.join(','));
  assert.strictEqual(p[0], diaAtras(4));
  assert.strictEqual(p[p.length - 1], hoje);
});

test('carimbo MUITO antigo é limitado pela janela, não vira rajada', () => {
  carimbar('2022-01-01T00:00:00.000Z');
  const p = pendentes(7);
  assert.strictEqual(p.length, 7, `o teto da janela tem de valer: ${p.length}`);
  assert.strictEqual(p[0], diaAtras(6));
});

test('carimbo no FUTURO não gera datas à frente de hoje', () => {
  // Relógio adiantado, ou carimbo escrito por outra instância em outro fuso.
  carimbar('2030-01-01T00:00:00.000Z');
  const p = pendentes(7);
  assert.deepStrictEqual(p, [hoje], `só hoje: ${p.join(',')}`);
});

test('buraco na tabela NÃO entra na conta — foi o que derrubou o filtro por ausência', () => {
  /* 67% das datas do histórico de produção não têm linha. Se o filtro olhasse a
     tabela, cada dia sem pedalada custaria 3 requisições por execução, para
     sempre. Aqui a tabela nem é consultada. */
  carimbar(`${diaAtras(1)}T07:30:00.000Z`);
  db.prepare('DELETE FROM garmin_fitness_scores').run();
  const semNada = pendentes(7);
  db.prepare(`INSERT INTO garmin_fitness_scores (data, hill_score) VALUES (?, 42)`).run(diaAtras(3));
  assert.deepStrictEqual(pendentes(7), semNada,
    'o conteúdo da tabela não pode influenciar as datas pedidas');
});

test('o CLI recebe --datas; sem lista, mantém --days', async () => {
  spawns = [];
  await garmin.listFitnessScores(7, { datas: [diaAtras(1), hoje] });
  assert.deepStrictEqual(spawns[0].slice(0, 3), ['hill-score', '--datas', `${diaAtras(1)},${hoje}`]);
  assert.ok(!spawns[0].includes('--days'));

  spawns = [];
  await garmin.listFitnessScores(7, {});
  assert.deepStrictEqual(spawns[0].slice(0, 3), ['hill-score', '--days', '7'],
    'chamador não migrado (a rota manual de extras) continua pedindo a janela');
});

test('o scheduler usa o filtro; a rota manual NÃO', () => {
  /* A assimetria é deliberada: na rota o usuário pediu N dias explicitamente, e
     filtrar pelo carimbo devolveria menos do que ele pediu. */
  const RAIZ = path.join(__dirname, '..');
  const sched = fs.readFileSync(path.join(RAIZ, 'server', 'scheduler.js'), 'utf8');
  const rota = fs.readFileSync(path.join(RAIZ, 'server', 'routes', 'garmin.js'), 'utf8');
  assert.match(sched, /DATAS_FITNESS_SCORES_PENDENTES_SQL/);
  assert.match(sched, /listFitnessScores\(EXTRAS_DIAS, \{ datas: datasScores \}\)/);
  assert.ok(!/DATAS_FITNESS_SCORES_PENDENTES_SQL/.test(rota),
    'a rota manual não pode passar a filtrar pelo carimbo');
});
