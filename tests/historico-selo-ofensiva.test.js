'use strict';
/* Selo de ofensiva do Histórico (#304).
 *
 * O risco desta feature não é visual — é a métrica DOBRAR. O modelo que a
 * originou (treino_bike_docs/Melhorias/ofensiva_dias.txt) conta DIAS; o
 * projeto conta SEMANAS, em `Utils.calcTrainingStreak`, e essa função é fonte
 * única de heatmap.js, home.js, home-mobile.js e do relatório mensal. Um selo
 * com contagem própria criaria dois números para o mesmo conceito na MESMA
 * tela — exatamente a classe de defeito que js/utils.js existe para impedir
 * (as 13 cópias de `dataLocalISO`, as 4 de formatação de data).
 *
 * O resto são os dois modos de falha de sempre em CSS alternado por atributo:
 * o `[hidden]` sem par, e animação que ignora `prefers-reduced-motion`.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const CSS  = fs.readFileSync(path.join(RAIZ, 'css', 'style.css'), 'utf8');
const HTML = fs.readFileSync(path.join(RAIZ, 'index.html'), 'utf8');
const HEAT = fs.readFileSync(path.join(RAIZ, 'js', 'heatmap.js'), 'utf8');

test('o selo NÃO calcula sequência própria — reusa o current do heatmap', () => {
  const corpo = HEAT.slice(HEAT.indexOf('function renderSelo'), HEAT.indexOf('function render()'));
  assert.ok(corpo.length > 50, 'renderSelo sumiu de js/heatmap.js');
  assert.doesNotMatch(corpo, /calcTrainingStreak|buildDayMap|new Date\(/,
    'o selo tem de receber a sequência pronta, não recalculá-la');
  assert.match(HEAT, /renderSelo\(current\)/, 'o selo precisa ler o mesmo `current` dos totais');
});

test('os limiares das 3 fases são 2, 4 e 5+', () => {
  const m = /const FASES = \[([\s\S]*?)\];/.exec(HEAT);
  assert.ok(m, 'a tabela de fases sumiu');
  const mins = [...m[1].matchAll(/min:\s*(\d+)/g)].map((x) => Number(x[1]));
  assert.deepEqual(mins, [5, 4, 2],
    'a tabela é percorrida com `find`, então tem de estar em ordem decrescente');
});

test('a chama CRESCE: acende de dentro para fora (#312)', () => {
  /* O erro que isto trava já aconteceu: a #304 acendia a camada EXTERNA
     primeiro e ia acrescentando miolo, então a chama nascia no tamanho máximo
     e só mudava de recheio — o oposto de uma escada. Agora a fase 1 mostra só
     a menor, a 2 acrescenta a média, a 3 acrescenta a maior. */
  const escondidas = /\.hist-streak\[data-fase="0"\] \.hs-c2,[\s\S]*?\{ display: none; \}/.exec(CSS);
  assert.ok(escondidas, 'o bloco que decide quem acende sumiu');
  assert.match(escondidas[0], /\[data-fase="1"\] \.hs-c1/, 'a fase 1 esconde a MAIOR');
  assert.match(escondidas[0], /\[data-fase="1"\] \.hs-c2/, 'a fase 1 esconde a média');
  assert.match(escondidas[0], /\[data-fase="2"\] \.hs-c1/, 'a fase 2 esconde a MAIOR');
  assert.doesNotMatch(escondidas[0], /\[data-fase="[123]"\] \.hs-c3/,
    'a menor acende em TODAS as fases acesas — é o primeiro degrau');
  for (const c of ['hs-c1', 'hs-c2', 'hs-c3']) {
    assert.match(HTML, new RegExp(`class="hs-camada ${c}"`), `a camada ${c} sumiu do markup`);
  }
});

test('o tamanho cresce com a fase', () => {
  const px = (sel) => {
    const m = new RegExp(`\\.${sel} \\{ width: (\\d+)px`).exec(CSS);
    assert.ok(m, `.${sel} sem largura`);
    return Number(m[1]);
  };
  assert.ok(px('hs-c3') < px('hs-c2') && px('hs-c2') < px('hs-c1'),
    'menor → média → maior: se a ordem inverter, a escada anda para trás');
});

test('a cor acompanha o tamanho: menor dourada, maior vermelha', () => {
  /* As cores são as do arquivo-modelo e não mudaram; o que a #312 corrigiu
     foi QUAL camada acende. Como a menor é a primeira a acender, o dourado é
     o estágio inicial e o vermelho o conquistado — sem inverter cor nenhuma. */
  const c3 = /\.hist-streak:not\(\[data-fase="0"\]\) \.hs-c3 \{([^}]*)\}/.exec(CSS);
  const c1 = /\.hist-streak\[data-fase="3"\] \.hs-c1 \{([^}]*)\}/.exec(CSS);
  assert.ok(c1 && c3, 'as camadas menor e maior sumiram');
  assert.match(c3[1], /#ffe600 0%, #ffae00 100%/, 'a MENOR (2 semanas) é dourada');
  assert.match(c1[1], /#ff5e00 0%, #d91e00 100%/, 'a MAIOR (5+ semanas) é vermelha');
});

test('a chama apagada fica CINZA e não some', () => {
  // Some = ninguém descobre que existe, e some justamente quando o incentivo
  // teria serventia.
  assert.match(CSS, /\.hs-camada \{[^}]*background:\s*var\(--border\)/,
    'a camada base precisa nascer cinza');
  assert.match(CSS, /\.hist-streak:not\(\[data-fase="0"\]\) \.hs-c3/,
    'a cor de fogo só pode valer fora da fase 0');
  assert.doesNotMatch(CSS, /\.hist-streak\[data-fase="0"\]\s*\{[^}]*display:\s*none/,
    'fase 0 não esconde o selo');
});

test('o display do selo tem o par [hidden]', () => {
  assert.match(CSS, /\.hist-streak\[hidden\]\s*\{\s*display:\s*none/,
    'sem o par, o selo aparece antes de haver dado — [hidden] tem especificidade zero');
  assert.match(HTML, /id="hist-streak"[^>]*\bhidden\b/, 'o selo tem de nascer hidden');
});

test('as camadas pulsam DEFASADAS, e a defasagem sobrevive à especificidade', () => {
  /* A regra do pulso usa o ATALHO `animation`, que reescreve
     `animation-delay` para zero. Escrita como `.hist-streak .hs-c2` (0,2,0),
     a defasagem perdia para ela (0,3,0) e era descartada EM SILÊNCIO: as três
     camadas pulsavam em bloco e a chama dava zoom em vez de tremular. Medido
     no navegador — as três escalas vinham idênticas no mesmo instante. */
  for (const [c, atraso] of [['hs-c2', '-0.5s'], ['hs-c3', '-1s']]) {
    const re = new RegExp(`\\.hist-streak:not\\(\\[data-fase="0"\\]\\) \\.${c} \\{[^}]*animation-delay:\\s*${atraso}`);
    assert.match(CSS, re,
      `a defasagem de ${c} precisa repetir o :not([data-fase="0"]) para vencer o atalho`);
  }
});

test('a animação para em prefers-reduced-motion', () => {
  /* A folha tem MAIS DE UM bloco de reduced-motion (o `.notif-pop` é anterior),
     então casar o primeiro testaria outra regra. O alvo é o bloco que fala do
     selo. */
  const blocos = [...CSS.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n?\}/g)]
    .map((x) => x[1]);
  assert.ok(blocos.length, 'o bloco de prefers-reduced-motion sumiu');
  assert.ok(blocos.some((b) => /\.hist-streak \.hs-camada \{ animation: none/.test(b)),
    'a chama pulsa em loop infinito — precisa desligar em reduced-motion');
  // E o pulso só existe acesa.
  assert.match(CSS, /\.hist-streak:not\(\[data-fase="0"\]\) \.hs-camada \{\s*animation: hs-pulso/,
    'chama apagada não pulsa');
});

test('o selo é informativo: sem handler de clique, com rótulo acessível', () => {
  assert.doesNotMatch(HEAT, /hist-streak[^\n]*addEventListener/, 'o selo não tem clique');
  assert.match(HEAT, /setAttribute\('aria-label'/, 'o selo precisa de rótulo acessível');
  assert.match(HEAT, /2 ou mais dias de treino/, 'o rótulo tem de explicar a regra da semana');
});
