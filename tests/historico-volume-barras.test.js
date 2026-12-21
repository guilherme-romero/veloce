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

/** alfa do rgba() de cada helper de cor, no ramo aceso e no apagado. */
function alfas(nomeHelper) {
  const re = new RegExp(`const ${nomeHelper}\\s*=\\s*\\(i\\)\\s*=>[^;]+;`);
  const m = re.exec(CORPO);
  assert.ok(m, `helper ${nomeHelper} não encontrado em renderVolume`);
  return [...m[0].matchAll(/rgba\([^)]*?,\s*\$?\{?([\d.]+|APAGADO)\}?\s*\)/g)].map((x) => x[1]);
}

test('as DUAS séries de barra nascem sólidas', () => {
  for (const helper of ['corBarra', 'corCount']) {
    const [acesa] = alfas(helper);
    assert.ok(Number(acesa) >= 0.9,
      `${helper} aceso em ${acesa}: barra cheia é o estado normal, não um tom médio`);
  }
});

test('as DUAS séries esmaecem com um mês filtrado, pelo MESMO alfa', () => {
  // Alfas diferentes fariam uma série parecer mais "desligada" que a outra no
  // mesmo mês — o defeito que a magenta fixa produzia, em outra forma.
  const apagados = ['corBarra', 'corCount'].map((h) => alfas(h)[1]);
  assert.deepEqual(apagados, ['APAGADO', 'APAGADO'],
    'as duas têm de ler a mesma constante de esmaecimento');
  assert.match(CORPO, /const APAGADO = 0\.15;/, 'a constante de esmaecimento saiu do lugar');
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
