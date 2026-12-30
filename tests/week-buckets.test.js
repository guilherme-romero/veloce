'use strict';
/* ActivityStats.weekBuckets — as somas do card "Esta semana vs. semana passada".
 *
 * A função morava em `js/activities.js` como `bucketByWeek`, dentro da IIFE que
 * exige DOM, e por isso nunca teve teste — exatamente a história do `weekDelta`
 * (v2.12.41) e do `filtrarPorPeriodo` (#245), as duas outras regras desta mesma
 * tela que já tinham divergido em silêncio entre desktop e mobile. Ela mudou de
 * casa quando o Histórico mobile ganhou o card (v2.12.127): copiá-la seria a
 * terceira cópia livre para envelhecer.
 *
 * O caso que dá nome ao arquivo é o do sábado 23h30: com `new Date(iso)` cru o
 * pedal escorrega para domingo e muda de semana. É o BUG-#88, e a razão de a
 * data sair de `parseLocalDT`.
 */
const test = require('node:test');
const assert = require('node:assert');
const { loadCore } = require('./core-load.js');

const { ActivityStats } = loadCore('activity-stats.js');
const { weekBuckets } = ActivityStats;

/** Domingo 00:00 da semana corrente — a mesma origem que a função usa. */
function domingoDestaSemana() {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - d.getDay());
  return d;
}

/** ISO local "YYYY-MM-DDTHH:MM:SS" de `dias` após o domingo desta semana. */
function iso(dias, hora = '08:00:00') {
  const d = new Date(domingoDestaSemana());
  d.setDate(d.getDate() + dias);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${hora}`;
}

const ride = (dias, extra = {}) => ({
  inicio: iso(dias), distanciaKm: 30, tempoMovS: 3600, elevacaoM: 200, calorias: 800, ...extra,
});

test('separa a semana corrente da anterior, com DOMINGO como início', () => {
  const { curr, prev } = weekBuckets([
    ride(0),    // domingo desta semana — entra em curr
    ride(3),    // meio da semana
    ride(-1),   // sábado passado — último dia de prev
    ride(-7),   // domingo passado — primeiro dia de prev
    ride(-8),   // sábado retrasado — fora das duas
  ]);
  assert.strictEqual(curr.count, 2);
  assert.strictEqual(prev.count, 2, 'domingo passado e sábado passado são a MESMA semana');
  assert.strictEqual(curr.km, 60);
  assert.strictEqual(prev.km, 60);
});

test('o "Z" do Strava é hora LOCAL: a virada de semana não escorrega (BUG-#88)', () => {
  /* O Strava manda "...T00:30:00Z" onde o Z é, na verdade, hora local — e é por
     isso que `parseLocalDT` o remove em vez de confiar nele. Com `new Date(iso)`
     cru, este domingo 00h30 vira sábado 21h30 em São Paulo (−3) e a pedalada
     muda de semana sozinha; em +14 o estrago é o inverso.
     Os dois casos estão aqui de propósito: o de domingo pega a regressão em
     fuso NEGATIVO, o de sábado em POSITIVO — e a suíte roda nos cinco. */
  const domingo = weekBuckets([
    { inicio: iso(0, '00:30:00') + 'Z', distanciaKm: 42, tempoMovS: 3600 },
  ]);
  assert.strictEqual(domingo.curr.count, 1, 'domingo 00h30 é da semana CORRENTE');
  assert.strictEqual(domingo.prev.count, 0);
  assert.strictEqual(domingo.curr.km, 42);

  const sabado = weekBuckets([
    { inicio: iso(-1, '23:30:00') + 'Z', distanciaKm: 17, tempoMovS: 3600 },
  ]);
  assert.strictEqual(sabado.prev.count, 1, 'sábado 23h30 é da semana PASSADA');
  assert.strictEqual(sabado.curr.count, 0);
});

test('soma as seis métricas e deriva a velocidade média do total', () => {
  const { curr } = weekBuckets([
    ride(1, { distanciaKm: 30, tempoMovS: 3600 }),   // 30 km/h
    ride(2, { distanciaKm: 30, tempoMovS: 7200 }),   // 15 km/h
  ]);
  assert.strictEqual(curr.km, 60);
  assert.strictEqual(curr.time, 10800);
  assert.strictEqual(curr.elev, 400);
  assert.strictEqual(curr.calorias, 1600);
  assert.strictEqual(curr.count, 2);
  // 60 km / 3 h = 20 — a média do TOTAL, não a média das médias (que daria 22,5).
  assert.strictEqual(curr.velMedia, 20);
});

test('semana sem atividade: tudo zero e velMedia 0, nunca NaN', () => {
  /* `velMedia` divide por `time`; sem a guarda viria 0/0 = NaN e o card
     mostraria "NaN km/h" — e `weekDelta(NaN, …)` não resolve isso depois. */
  const { curr, prev } = weekBuckets([]);
  for (const b of [curr, prev]) {
    assert.deepStrictEqual(
      { km: b.km, time: b.time, elev: b.elev, calorias: b.calorias, count: b.count, velMedia: b.velMedia },
      { km: 0, time: 0, elev: 0, calorias: 0, count: 0, velMedia: 0 });
  }
});

test('campo ausente conta como zero e NÃO quebra a soma', () => {
  // A Garmin manda elevação nula (2 atividades em produção em 30/12/2026).
  const { curr } = weekBuckets([
    { inicio: iso(1), distanciaKm: 20, tempoMovS: 3600, elevacaoM: null, calorias: undefined },
  ]);
  assert.strictEqual(curr.km, 20);
  assert.strictEqual(curr.elev, 0);
  assert.strictEqual(curr.calorias, 0);
  assert.strictEqual(curr.count, 1, 'a atividade entra: falta o campo, não a pedalada');
});

test('data inválida ou ausente é pulada em vez de virar Invalid Date', () => {
  const { curr, prev } = weekBuckets([
    { inicio: 'não é data', distanciaKm: 99, tempoMovS: 60 },
    { distanciaKm: 99, tempoMovS: 60 },
    ride(1),
  ]);
  assert.strictEqual(curr.count, 1, 'só a atividade com data válida conta');
  assert.strictEqual(prev.count, 0);
});

test('aceita `data` quando não há `inicio`, como o resto do core', () => {
  const { curr } = weekBuckets([{ data: iso(1).slice(0, 10), distanciaKm: 10, tempoMovS: 1800 }]);
  assert.strictEqual(curr.count, 1, 'data sem hora entra ao meio-dia local');
  assert.strictEqual(curr.km, 10);
});

test('entrada que não é array devolve as duas semanas zeradas', () => {
  for (const v of [null, undefined, 'x', 42]) {
    const r = weekBuckets(v);
    assert.strictEqual(r.curr.count, 0);
    assert.strictEqual(r.prev.count, 0);
  }
});
