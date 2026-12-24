'use strict';
/* ActivityStats.executionShape — o FORMATO de treino que o atleta sustenta
 * (#287).
 *
 * Por que existe: o plano era prescrito com `diasDisponiveis ×
 * duracaoSessaoMin` — muitas sessões curtas — enquanto a execução real eram
 * poucas sessões longas, toda semana, na mesma direção. A IA não estava
 * errando: o intake fixava o formato e não havia latitude. Este número é o
 * que dá latitude com base em fato.
 */
const test = require('node:test');
const assert = require('node:assert');
const { loadCore, loadUtils } = require('./core-load.js');

// executionShape usa Utils.dataLocalISO para o corte da janela (#151).
loadUtils();
const { ActivityStats } = loadCore('activity-stats.js');
const { executionShape } = ActivityStats;

const DIA_MS = 86400000;
const AGORA = new Date('2026-12-16T10:00:00');
/* `Utils.dataLocalISO`, não `toISOString()` (#410). `executionShape` corta a
   janela com `dataLocalISO`, e o helper cortava com UTC: em fuso +14 os dois
   divergem um dia, o `ride(7)` caía fora da janela de 1 semana, sobravam 3
   sessões (menos que o mínimo de 4), a função devolvia `null` e o caso estourava
   com `Cannot read properties of null`.
   Aqui o defeito era do TESTE, não do código — ao contrário dos outros três da
   #410. Dado de teste tem de ser construído com a MESMA regra que a função usa
   para lê-lo, senão o teste mede a diferença entre as duas. */
const diasAtras = (n) => window.Utils.dataLocalISO(new Date(AGORA.getTime() - n * DIA_MS));
const ride = (atras, min) => ({ data: diasAtras(atras), tempoMovS: min * 60 });

test('amostra curta demais devolve null — melhor nada que um hábito inventado', () => {
  assert.equal(executionShape([], 8, AGORA), null);
  assert.equal(executionShape([ride(1, 60), ride(3, 60), ride(5, 60)], 8, AGORA), null,
    '3 sessões não caracterizam hábito');
  assert.ok(executionShape([ride(1, 60), ride(3, 60), ride(5, 60), ride(7, 60)], 8, AGORA),
    '4 já caracterizam');
});

test('dilui nas SEMANAS DA JANELA, não nas semanas em que treinou', () => {
  // 4 pedaladas em 8 semanas é 0,5/semana. Contar "4 por semana" prescreveria
  // para um atleta que não existe — é o erro que a #287 corrige.
  const r = executionShape([ride(1, 60), ride(8, 60), ride(20, 60), ride(40, 60)], 8, AGORA);
  assert.equal(r.sessoes, 4);
  assert.equal(r.semanas, 8);
  assert.equal(r.sessoesPorSemana, 0.5);
});

test('duração é MEDIANA: o passeio-fantasma e a epopeia não distorcem', () => {
  // Média seria (2+90+95+100+360)/5 = 129 min — número que não descreve
  // nenhuma das cinco saídas. A mediana devolve 95.
  const r = executionShape(
    [ride(1, 2), ride(3, 90), ride(6, 95), ride(9, 100), ride(12, 360)], 8, AGORA);
  assert.equal(r.duracaoMedianaMin, 95);
});

test('mediana com número PAR de sessões é a média das duas centrais', () => {
  const r = executionShape([ride(1, 60), ride(3, 80), ride(6, 100), ride(9, 120)], 8, AGORA);
  assert.equal(r.duracaoMedianaMin, 90);
});

test('atividade fora da janela não entra', () => {
  const dentro = [ride(1, 60), ride(5, 60), ride(10, 60), ride(15, 60)];
  const r = executionShape([...dentro, ride(200, 600)], 8, AGORA);
  assert.equal(r.sessoes, 4, 'a de 200 dias atrás ficou de fora');
  assert.equal(r.duracaoMedianaMin, 60, 'e não puxou a mediana');
});

test('janela menor muda o denominador', () => {
  const items = [ride(1, 60), ride(3, 60), ride(5, 60), ride(7, 60)];
  assert.equal(executionShape(items, 8, AGORA).sessoesPorSemana, 0.5);
  assert.equal(executionShape(items, 1, AGORA).sessoesPorSemana, 4);
});

test('entrada suja não derruba nem contamina', () => {
  const r = executionShape([
    ride(1, 60), ride(3, 60), ride(5, 60), ride(7, 60),
    null, {}, { data: diasAtras(2) }, { data: diasAtras(2), tempoMovS: 0 },
    { data: diasAtras(2), tempoMovS: -500 }, { data: diasAtras(2), tempoMovS: NaN },
  ], 8, AGORA);
  assert.equal(r.sessoes, 4, 'só as quatro válidas contam');
  assert.equal(r.duracaoMedianaMin, 60);
});

test('o caso que motivou a issue: poucas sessões longas', () => {
  // ~2 sessões por semana de ~100 min. O intake prescrevia 5 × 60.
  const items = [];
  for (let s = 0; s < 8; s++) {
    items.push(ride(s * 7 + 1, 95), ride(s * 7 + 4, 110));
  }
  const r = executionShape(items, 8, AGORA);
  assert.equal(r.sessoesPorSemana, 2);
  assert.equal(r.duracaoMedianaMin, 103, 'mediana de 95 e 110, arredondada');
});
