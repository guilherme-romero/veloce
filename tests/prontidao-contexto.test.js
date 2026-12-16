'use strict';
/* Fatigue.readinessWindow e Fatigue.trainingStatusWindow — o contexto de
 * prontidão e estado de treino que vira linha do prompt do Treino IA (#288).
 *
 * Por que existem, sendo que `Fatigue.readiness` já estava lá: aquela devolve
 * o ÚLTIMO dia, já formatado para o card ("8h", "— "). O plano é semanal e
 * precisa de tendência, em número.
 */
const test = require('node:test');
const assert = require('node:assert');
const { loadCore } = require('./core-load.js');

const { Fatigue } = loadCore('fatigue.js');
const { readinessWindow, trainingStatusWindow } = Fatigue;

const dia = (n) => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);
const r = (n, score, level) => ({ data: dia(n), score, level });

test('amostra curta devolve null — média de dois dias não é tendência', () => {
  assert.equal(readinessWindow([]), null);
  assert.equal(readinessWindow([r(0, 50, 'MODERATE'), r(1, 60, 'MODERATE')]), null);
  assert.ok(readinessWindow([r(0, 50, 'MODERATE'), r(1, 60, 'MODERATE'), r(2, 40, 'LOW')]));
});

test('média e contagem de dias baixos', () => {
  const w = readinessWindow([
    r(0, 10, 'POOR'), r(1, 20, 'POOR'), r(2, 45, 'LOW'),
    r(3, 60, 'MODERATE'), r(4, 80, 'HIGH'),
  ]);
  assert.equal(w.dias, 5);
  assert.equal(w.scoreMedio, 43);          // (10+20+45+60+80)/5 = 43
  assert.equal(w.diasBaixos, 3, 'POOR e LOW contam; MODERATE e HIGH não');
});

test('corta na janela e pega os MAIS RECENTES', () => {
  const itens = [];
  for (let i = 0; i < 20; i++) itens.push(r(i, i < 7 ? 90 : 10, i < 7 ? 'HIGH' : 'POOR'));
  const w = readinessWindow(itens, 7);
  assert.equal(w.dias, 7);
  assert.equal(w.scoreMedio, 90, 'os antigos de score 10 não entraram');
  assert.equal(w.diasBaixos, 0);
});

test('nível em caixa baixa ainda conta como baixo', () => {
  const w = readinessWindow([r(0, 10, 'poor'), r(1, 20, 'Low'), r(2, 70, 'high')]);
  assert.equal(w.diasBaixos, 2);
});

test('linha sem score é descartada, não vira zero', () => {
  const w = readinessWindow([
    r(0, 60, 'MODERATE'), r(1, 60, 'MODERATE'), r(2, 60, 'MODERATE'),
    { data: dia(3), score: null, level: 'POOR' }, { data: dia(4) },
  ]);
  assert.equal(w.dias, 3);
  assert.equal(w.scoreMedio, 60, 'um null viraria média 45 e mentiria');
});

test('entrada não-array devolve null', () => {
  assert.equal(readinessWindow(null), null);
  assert.equal(readinessWindow('texto'), null);
  assert.equal(trainingStatusWindow(undefined), null);
});

/* ── estado de treino ────────────────────────────────────────────────── */

const st = (n, label) => ({ data: dia(n), status_label: label });

test('estado: pega o mais recente e conta os dias em OVERREACHING', () => {
  const w = trainingStatusWindow([
    st(0, 'OVERREACHING'), st(1, 'PRODUCTIVE'), st(2, 'OVERREACHING'),
    st(3, 'RECOVERY'), st(4, 'OVERREACHING'),
  ], 7);
  assert.equal(w.atual, 'OVERREACHING');
  assert.equal(w.dias, 5);
  assert.equal(w.diasSobrecarga, 3);
});

test('estado: um dia só já serve (ao contrário da prontidão)', () => {
  // Rótulo é categórico — não é média, não precisa de amostra para ter
  // sentido. Prontidão precisa, porque é tendência de um número.
  const w = trainingStatusWindow([st(0, 'PRODUCTIVE')], 7);
  assert.equal(w.atual, 'PRODUCTIVE');
  assert.equal(w.diasSobrecarga, 0);
});

test('estado: linha sem rótulo é ignorada', () => {
  const w = trainingStatusWindow([{ data: dia(0) }, st(1, 'MAINTAINING')], 7);
  assert.equal(w.atual, 'MAINTAINING');
  assert.equal(w.dias, 1);
});

test('estado: tudo sem rótulo devolve null, não um objeto vazio', () => {
  assert.equal(trainingStatusWindow([{ data: dia(0) }, { data: dia(1) }], 7), null);
});
