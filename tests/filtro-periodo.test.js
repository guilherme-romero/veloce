'use strict';
/* ActivityStats.filtrarPorPeriodo / rotuloPeriodo — o filtro de mês do
 * Histórico (#245).
 *
 * A regra vive em js/core/ e não em js/activities.js por dois motivos, e os
 * dois são testados aqui: o desktop e o mobile chamam a MESMA função (antes
 * cada um tinha a sua cópia do filtro de ano, prontas para divergir), e a
 * armadilha de fuso tem como falhar silenciosamente — uma atividade de 23h30
 * do dia 31 cai no mês seguinte se alguém resolver a data em UTC (BUG-#88).
 */
const test = require('node:test');
const assert = require('node:assert');
const { loadCore } = require('./core-load.js');

const { ActivityStats } = loadCore('activity-stats.js');
const { filtrarPorPeriodo, rotuloPeriodo, MESES_CURTOS } = ActivityStats;

const ids = (lista) => lista.map(a => a.id).sort();

const AMOSTRA = [
  { id: 'mar-dia',   inicio: '2026-03-14 06:30:00' },
  { id: 'mar-noite', inicio: '2026-03-31 23:30:00' },   // o caso do fuso
  { id: 'abr',       inicio: '2026-04-02 08:00:00' },
  { id: 'dez',       inicio: '2026-12-31 21:00:00' },
  { id: 'ano-ant',   inicio: '2025-03-10 08:00:00' },
  // Formato do STRAVA: rotulado com "Z" mas JÁ em horário local (a nota em
  // server/services/activities.js:27-33 documenta a mentira). 01:00 de 1º de
  // abril: `new Date()` leria como UTC, viraria 31/03 22:00 em UTC-3 e a
  // atividade seria arquivada em MARÇO. É este caso que distingue
  // `parseLocalDT` de `new Date` cru — com o formato de espaço do Garmin os
  // dois concordam, então ele não prova nada.
  { id: 'strava-abr', inicio: '2026-04-01T01:00:00Z' },
];

test('sem filtro de ano devolve tudo, e a lista não é copiada à toa', () => {
  assert.equal(filtrarPorPeriodo(AMOSTRA, 'all', 'all').length, 6);
  assert.equal(filtrarPorPeriodo(AMOSTRA).length, 6);
});

test('filtra por ano', () => {
  assert.deepEqual(ids(filtrarPorPeriodo(AMOSTRA, 2026, 'all')),
    ['abr', 'dez', 'mar-dia', 'mar-noite', 'strava-abr']);
  assert.deepEqual(ids(filtrarPorPeriodo(AMOSTRA, 2025, 'all')), ['ano-ant']);
});

test('filtra por mês DENTRO do ano', () => {
  assert.deepEqual(ids(filtrarPorPeriodo(AMOSTRA, 2026, 3)), ['mar-dia', 'mar-noite']);
  assert.deepEqual(ids(filtrarPorPeriodo(AMOSTRA, 2026, 4)), ['abr', 'strava-abr']);
  assert.deepEqual(ids(filtrarPorPeriodo(AMOSTRA, 2026, 8)), []);
});

test('atividade de 23h30 do último dia do mês NÃO escorrega para o mês seguinte', () => {
  // É o BUG-#88 pelo lado do mês: `new Date(iso).toISOString()` em UTC-3 leva
  // 2026-03-31T23:30 para 2026-04-01, e a atividade sumiria de março para
  // aparecer em abril. parseLocalDT mantém o fuso local.
  const marco = filtrarPorPeriodo(AMOSTRA, 2026, 3);
  assert.ok(marco.some(a => a.id === 'mar-noite'), 'a de 23h30 pertence a março');
  const abril = filtrarPorPeriodo(AMOSTRA, 2026, 4);
  assert.ok(!abril.some(a => a.id === 'mar-noite'), 'e não pode aparecer em abril');
});

test('o "Z" mentiroso do Strava não joga a atividade para o mês anterior', () => {
  // Sem parseLocalDT, `new Date('2026-04-01T01:00:00Z')` em UTC-3 vira
  // 31/03 22:00 e a atividade de ABRIL apareceria em MARÇO.
  assert.ok(filtrarPorPeriodo(AMOSTRA, 2026, 4).some(a => a.id === 'strava-abr'),
    'atividade do Strava de 1º de abril pertence a abril');
  assert.ok(!filtrarPorPeriodo(AMOSTRA, 2026, 3).some(a => a.id === 'strava-abr'),
    'e nunca a março');
});

test('dezembro às 21h não vaza para o ano seguinte', () => {
  const dez = filtrarPorPeriodo(AMOSTRA, 2026, 12);
  assert.deepEqual(ids(dez), ['dez']);
  assert.deepEqual(ids(filtrarPorPeriodo(AMOSTRA, 2027, 1)), []);
});

test('mês é IGNORADO quando o ano é "all" — é a decisão de produto', () => {
  // "março de todos os anos" é análise de sazonalidade, outro conceito. Se um
  // dia virar feature, este teste cai e aí é decisão, não acidente.
  assert.equal(filtrarPorPeriodo(AMOSTRA, 'all', 3).length, 6);
});

test('aceita mês como string (vem do dataset do chip)', () => {
  assert.deepEqual(ids(filtrarPorPeriodo(AMOSTRA, '2026', '4')), ['abr', 'strava-abr']);
});

test('cai no campo `data` quando não há `inicio`', () => {
  const lista = [{ id: 'so-data', data: '2026-05-20' }];
  assert.deepEqual(ids(filtrarPorPeriodo(lista, 2026, 5)), ['so-data']);
});

test('entrada ruim não derruba nem entra no resultado', () => {
  assert.deepEqual(filtrarPorPeriodo(null, 2026, 3), []);
  assert.deepEqual(filtrarPorPeriodo(undefined, 2026, 3), []);
  const sujo = [{ id: 'sem-data' }, { id: 'lixo', inicio: 'nao-e-data' }, { id: 'ok', inicio: '2026-03-01 10:00:00' }];
  assert.deepEqual(ids(filtrarPorPeriodo(sujo, 2026, 3)), ['ok']);
});

test('rotuloPeriodo monta a badge dos quatro KPIs e do gráfico', () => {
  assert.equal(rotuloPeriodo('all', 'all'), 'Total');
  assert.equal(rotuloPeriodo(2026, 'all'), '2026');
  assert.equal(rotuloPeriodo(2026, 3), 'mar/2026');
  assert.equal(rotuloPeriodo(2026, 12), 'dez/2026');
  assert.equal(rotuloPeriodo(2026, '7'), 'jul/2026');
});

test('MESES_CURTOS tem 12 rótulos em minúsculas e sem ponto', () => {
  assert.equal(MESES_CURTOS.length, 12);
  assert.deepEqual(MESES_CURTOS, ['jan', 'fev', 'mar', 'abr', 'mai', 'jun',
                                  'jul', 'ago', 'set', 'out', 'nov', 'dez']);
  for (const m of MESES_CURTOS) assert.match(m, /^[a-z]{3}$/);
});
