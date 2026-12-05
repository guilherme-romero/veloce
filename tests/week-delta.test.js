'use strict';
/* ActivityStats.weekDelta — o delta do card "Esta semana vs. semana passada"
 * do Histórico (v2.12.41).
 *
 * Antes, o card mostrava só o delta RELATIVO ("▲ 12%"). O percentual sozinho
 * não diz de onde você veio: 111→124 km e 8→9 km dão a mesma seta e quase o
 * mesmo número, mas não são a mesma semana. A função passou a devolver também
 * o valor ABSOLUTO da semana passada, já formatado.
 *
 * A lógica morava dentro da IIFE de js/activities.js, que exige DOM — por isso
 * nunca teve teste. Mudou de casa para js/core/, que é onde o projeto guarda
 * cálculo puro e onde o loadCore alcança.
 */
const test = require('node:test');
const assert = require('node:assert');
const { loadCore } = require('./core-load.js');

const { ActivityStats } = loadCore('activity-stats.js');
const { weekDelta } = ActivityStats;

const fmtKm = (km) => km.toFixed(1).replace('.', ',') + ' km';

test('alta: seta para cima, percentual arredondado e o valor da semana passada', () => {
  const d = weekDelta(124.6, 111.2, fmtKm);
  assert.equal(d.txt, '▲ 12%');
  assert.equal(d.cls, 'up');
  assert.equal(d.prev, '111,2 km');
});

test('queda: seta para baixo e classe down, com o valor anterior presente', () => {
  const d = weekDelta(90, 120, fmtKm);
  assert.equal(d.txt, '▼ 25%');
  assert.equal(d.cls, 'down');
  assert.equal(d.prev, '120,0 km');
});

test('o valor formatado é o da SEMANA PASSADA, não o desta semana', () => {
  // A troca de argumento é o erro fácil aqui, e silencioso: o percentual
  // continuaria certo enquanto a tela afirmaria o número errado.
  const d = weekDelta(124.6, 111.2, fmtKm);
  assert.equal(d.prev, '111,2 km');
  assert.ok(!d.prev.includes('124'), `prev está mostrando o valor atual: ${d.prev}`);
});

test('duas semanas zeradas: travessão, sem cor e sem valor anterior', () => {
  const d = weekDelta(0, 0, fmtKm);
  assert.equal(d.txt, '—');
  assert.equal(d.cls, '');
  assert.equal(d.prev, '', 'não existe "· 0,0 km" — não houve semana passada');
});

test('semana passada zerada e esta com volume: "+nova", sem valor anterior', () => {
  // Não há base de comparação; "· 0 km" seria ruído, e o "+nova" já afirma.
  const d = weekDelta(42, 0, fmtKm);
  assert.equal(d.txt, '+nova');
  assert.equal(d.cls, 'up');
  assert.equal(d.prev, '');
});

test('sem formatador, prev vem vazio — o comportamento anterior continua alcançável', () => {
  const d = weekDelta(124.6, 111.2);
  assert.equal(d.txt, '▲ 12%');
  assert.equal(d.prev, '');
});

test('o valor anterior sai em pt-BR, com vírgula decimal', () => {
  const d = weekDelta(10, 7.25, fmtKm);
  assert.ok(d.prev.includes(','), `esperado decimal com vírgula, veio "${d.prev}"`);
  assert.ok(!d.prev.includes('.'), `ponto decimal vazou para a tela: "${d.prev}"`);
});
