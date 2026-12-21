'use strict';
/* Volume mensal: barra cheia é o estado normal (#303).
 *
 * Até a v2.12.74 o gráfico tinha a leitura invertida. A lima nascia em
 * `rgba(...,0.5)` e caía para `0.12` com um mês filtrado — o esmaecer existia,
 * mas partindo de um tom que nunca foi sólido, então o gráfico SEM filtro já
 * parecia desbotado. E a magenta era `0.45` fixa: selecionar um mês destacava
 * metade do gráfico e deixava a outra metade como estava, o que lê como bug.
 *
 * `renderVolume` vive dentro da IIFE de js/activities.js e não é exportada —
 * o recorte testável é o fonte, como em mapa-estados.test.js e
 * garmin-causa-falha.test.js.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const JS = fs.readFileSync(path.join(__dirname, '..', 'js', 'activities.js'), 'utf8');
const CORPO = (() => {
  const i = JS.indexOf('function renderVolume');
  assert.ok(i > -1, 'renderVolume sumiu de js/activities.js');
  return JS.slice(i, JS.indexOf('\n  function ', i + 10));
})();

test('os tons normais são os MESMOS do gráfico Volume de treino (#324)', () => {
  /* Os dois gráficos de barra ficam na mesma tela, com a mesma legenda. Em
     tons diferentes, leem como se medissem coisas diferentes — e foi assim
     que a oscilação de opacidade deste arquivo começou. A referência está em
     renderVolumeTraining, no mesmo js/activities.js. */
  const treino = JS.slice(JS.indexOf('weeklyKmChart'));
  for (const tom of ['rgba(198,241,53,0.5)', 'rgba(236,58,139,0.45)']) {
    assert.ok(treino.includes(tom), `${tom} sumiu do Volume de treino — a referência mudou`);
    assert.match(CORPO, new RegExp(`'${tom.replace(/[().]/g, '\\$&')}'`),
      `o Volume mensal tem de usar o mesmo ${tom} do Volume de treino`);
  }
});

test('SEM mês selecionado nenhuma barra é sólida', () => {
  /* O gráfico é o do ano: destaque sem seleção não significa nada, e foi o
     que deixou o gráfico inteiro em 0.95 por uma release. */
  const m = /const destacado = \(i\) =>([^;]+);/.exec(CORPO);
  assert.ok(m, 'o predicado de destaque sumiu');
  assert.match(m[1], /mesDestaque != null/,
    'sem o teste de null, todas as barras entram como destacadas');
  assert.match(m[1], /\(i \+ 1\) === mesDestaque/, 'o destaque é do mês selecionado');
});

test('só o mês selecionado fica sólido', () => {
  for (const helper of ['corBarra', 'corCount']) {
    const m = new RegExp(`const ${helper}\\s*=\\s*\\(i\\) =>([^;]+);`).exec(CORPO);
    assert.ok(m, `helper ${helper} sumiu`);
    assert.match(m[1], /destacado\(i\) \? 'rgba\([^)]*0\.95\)'/,
      `${helper}: o destaque tem de ser sólido`);
  }
});

test('a cor das barras é POR BARRA nas duas séries, nunca uma string só', () => {
  /* Uma `backgroundColor` em string vale para o dataset inteiro: foi assim que
     a magenta ficou de fora do filtro por releases. Per-barra é o que torna o
     esmaecimento possível. */
  const datasets = [...CORPO.matchAll(/label:\s*'([^']+)'[\s\S]*?backgroundColor:\s*([^\n]+)/g)];
  const porLabel = new Map(datasets.map((m) => [m[1], m[2]]));
  for (const label of ['Distância (km)', 'Atividades']) {
    assert.match(porLabel.get(label) || '', /buckets\.map\(/,
      `${label} precisa de cor por barra para participar do filtro`);
  }
});

test('a linha de elevação NÃO esmaece', () => {
  // Série contínua: cortá-la em trechos opacos quebra a leitura da curva.
  const i = CORPO.indexOf("label: 'Elevação (m)'");
  assert.ok(i > -1, 'a série de elevação sumiu');
  const trecho = CORPO.slice(i, i + 400);
  assert.doesNotMatch(trecho, /aceso\(|APAGADO/,
    'a elevação é linha, não barra — ela não participa do esmaecimento');
});

test('"sem destaque" chega como null, nunca como a string \'all\' (#308)', () => {
  /* `_histMonth` vale 'all' enquanto nenhum mês é escolhido — o estado mais
     comum da tela. Repassado cru, `(i + 1) === 'all'` é falso para os doze
     meses e o gráfico INTEIRO sai apagado. O bug viveu desde a #245 escondido
     atrás de um tom apagado parecido demais com o normal (0.12 contra 0.5):
     parecia escolha de estilo. A ausência de destaque tem UMA representação. */
  const chamada = /renderVolume\(([\s\S]*?)\n    \);/.exec(JS);
  assert.ok(chamada, 'a chamada de renderVolume sumiu de applyYearFilter');
  assert.match(chamada[1], /_histMonth === 'all'\s*\)?\s*\?\s*null/,
    "o mês 'all' tem de virar null antes de chegar ao gráfico");
});
