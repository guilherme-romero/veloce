'use strict';
/* Layout da seção Histórico (#302 → promovido em #326).
 *
 * A ordem dos painéis atravessa três pais no markup, e quem a produz é CSS:
 * `display: contents` dissolve os contêineres intermediários e `order` faz o
 * resto. Esse desenho tem modos de falha que não dão sintoma para quem o
 * escreve — são estes que o arquivo trava.
 *
 * Nasceu como aba paralela de teste sobre o MESMO DOM (duplicar a seção
 * criaria ~40 IDs repetidos, e `getElementById` devolveria sempre o primeiro).
 * A aba foi apagada depois de doze releases de calibração; o que sobrou é o
 * layout, e as armadilhas continuam as mesmas.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const CSS = fs.readFileSync(path.join(RAIZ, 'css', 'style.css'), 'utf8');
const HTML = fs.readFileSync(path.join(RAIZ, 'index.html'), 'utf8');

/* Comentários viram espaço em branco do MESMO comprimento: os comentários
   daqui citam as formas defeituosas de propósito, e uma varredura crua as
   trataria como código. Preservar o comprimento mantém qualquer posição
   calculada sobre o texto ainda válida. */
const SEM_COMENT = CSS.replace(/\/\*[\s\S]*?\*\//g, (c) => ' '.repeat(c.length));

/** Corpo da regra cujo seletor casa exatamente `sel`. */
function regra(sel) {
  const re = new RegExp(`(^|\\n)\\s*${sel.replace(/[.#*[\]()>:-]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const m = re.exec(CSS);
  return m ? m[2] : null;
}

test('todo display: contents é ESCOPADO e tem o par [hidden]', () => {
  /* Duas coisas num teste só porque falham juntas.
     (1) `.section-head` é usado por Perfil, Passeios, Insights e Conexões:
         um `display: contents` solto dissolveria o cabeçalho daquelas telas.
     (2) O `[hidden]` do navegador tem especificidade zero e perde para
         qualquer seletor nosso — sem o par, o `#activities-content`, que
         nasce `hidden`, apareceria vazio para quem ainda não sincronizou. */
  const comContents = [...SEM_COMENT.matchAll(/([^\n{}]+)\{[^}]*display:\s*contents[^}]*\}/g)]
    .map((m) => m[1].trim());
  assert.ok(comContents.length >= 2, 'o layout do Histórico sumiu do CSS');
  for (const sel of comContents) {
    assert.match(sel, /^#activities\b/,
      `${sel} não está escopado em #activities — dissolve o cabeçalho de outras seções`);
  }
  assert.match(CSS, /#activities #activities-content\[hidden\]\s*\{\s*display:\s*none/,
    'o guard do #activities-content tem de ser explícito');
});

test('os blocos de display inline recebem SÓ order, nunca display', () => {
  // Quem é alternado por style="display:none" no markup: inline vence folha,
  // então um `display` daqui seria ignorado em silêncio.
  for (const id of ['hist-kpis', 'heatmap-card', 'hist-month-filters']) {
    assert.match(HTML, new RegExp(`id="${id}"[^>]*style="[^"]*display:\\s*none`),
      `#${id} deixou de ser alternado por display inline — revise o comentário do CSS`);
    const corpo = regra(`#activities #${id}`);
    assert.ok(corpo, `#activities #${id} sumiu`);
    assert.doesNotMatch(corpo, /display\s*:/,
      `display em #activities #${id} é ignorado pelo inline — só order funciona aqui`);
    assert.match(corpo, /order\s*:/, `#activities #${id} precisa de order`);
  }
});

test('a ordem dos painéis é a aprovada, sem posição repetida', () => {
  const esperada = [
    ['.section-head > div:not(.hist-streak)', 0],   // título
    ['#activities-empty', 1],
    ['#heatmap-card', 2],         // atividades 90 dias
    ['.activities-grid', 3],      // última atividade
    ['#volume-training-card', 4], // volume de treino
    ['#hist-year-filters', 5],    // filtros
    ['#hist-month-filters', 6],
    ['#hist-kpis', 7],            // volumes
    ['.volume-card', 8],          // volume mensal
    ['#last5-card', 9],           // atividades
    ['#review-card', 10],         // auto-registros, sempre por último
  ];
  const vistos = new Set();
  for (const [sel, pos] of esperada) {
    const corpo = regra(`#activities ${sel}`);
    assert.ok(corpo, `#activities ${sel} sumiu do CSS`);
    const m = /order:\s*(-?\d+)/.exec(corpo);
    assert.ok(m, `#activities ${sel} sem order`);
    assert.equal(Number(m[1]), pos, `${sel} fora da ordem aprovada`);
    assert.ok(!vistos.has(pos), `order ${pos} repetido — empate cai na ordem do DOM`);
    vistos.add(pos);
  }
});

test('o selo divide a primeira linha com o título, à direita', () => {
  /* ⚠️ `.section-head > div` casa o SELO também — ele é um `div`. Sem o
     `:not()`, o selo herda a coluna 1 e estica na largura inteira. */
  const titulo = regra('#activities .section-head > div:not(.hist-streak)');
  assert.ok(titulo, 'a regra do título sumiu');
  assert.match(titulo, /grid-column:\s*1\b/, 'o título ocupa a 1ª coluna');
  const selo = regra('.hist-streak');
  assert.ok(selo, 'a regra do selo sumiu');
  assert.match(selo, /grid-column:\s*2\b/, 'o selo ocupa a 2ª coluna, na MESMA linha');
  assert.match(selo, /justify-self:\s*end/, 'sem isto o selo estica na coluna');
  const container = regra('#activities');
  assert.match(container, /grid-template-columns:\s*1fr auto/,
    'a 2ª coluna tem de ser `auto` — `1fr` daria metade da largura ao selo');
});

test('todo bloco que não é título nem selo atravessa as duas colunas', () => {
  // Esquecer um deixa o bloco espremido em metade da largura.
  for (const sel of ['#heatmap-card', '.activities-grid', '#volume-training-card',
                     '#hist-year-filters', '#hist-kpis', '.volume-card', '#last5-card']) {
    const corpo = regra(`#activities ${sel}`);
    assert.match(corpo || '', /grid-column:\s*1 \/ -1/, `${sel} ficaria em metade da largura`);
  }
});

test('quem separa os painéis é o gap, e NADA tem margem própria', () => {
  /* As margens viviam inline no markup (`style="margin-top:20px"`) e, depois,
     em CSS — e nos dois casos SOMAVAM ao `gap`: 40px entre cards onde se
     esperava 20, 64px depois dos volumes. Nada quebrava; a tela só ficava
     frouxa, e a diferença só aparecia medindo (#320/#322). Uma fonte só. */
  const container = regra('#activities');
  assert.match(container, /gap:\s*20px/, 'o gap é o único separador — não pode sumir');

  for (const alvo of ['hist-kpis', 'heatmap-card', 'volume-training-card', 'last5-card', 'review-card']) {
    const m = new RegExp(`id="${alvo}"[^>]*style="([^"]*)"`).exec(HTML);
    if (m) assert.doesNotMatch(m[1], /margin/, `#${alvo} voltou a ter margem inline`);
    const corpo = regra(`#activities #${alvo}`);
    assert.doesNotMatch(corpo || '', /margin(-top|-bottom)?\s*:(?!\s*0)/,
      `#${alvo} ganhou margem em CSS — ela soma ao gap`);
  }
  assert.doesNotMatch(HTML, /class="card volume-card"[^>]*style="[^"]*margin/,
    '.volume-card voltou a ter margem inline');

  /* ⚠️ Margem também chega de CLASSE COMPARTILHADA, e aí nenhuma varredura
     deste arquivo a enxerga: o `#hist-kpis` usa `.home-kpis`, que o Início
     também usa e que traz `margin-bottom: 24px`. Dava 44px onde se esperava
     20 (#328) — a única defesa é zerar explicitamente, e exigir isso aqui. */
  const kpis = regra('#activities #hist-kpis');
  assert.match(kpis || '', /margin-bottom:\s*0/,
    '#hist-kpis precisa zerar a margem que herda de .home-kpis');
  assert.match(CSS, /\.home-kpis \{[^}]*margin-bottom:\s*24px/,
    'se .home-kpis parar de trazer margem, a zeragem acima pode sair junto');
});

test('a aba de teste não deixou resíduo', () => {
  // Classe órfã também seria pega por css-sem-uso.test.js; a rota e o botão,
  // não — e um botão sem rota é um item de nav que não faz nada.
  for (const [nome, fonte] of [['css/style.css', CSS], ['index.html', HTML],
                               ['js/router.js', fs.readFileSync(path.join(RAIZ, 'js', 'router.js'), 'utf8')]]) {
    for (const vestigio of ['ord-teste', 'historico-teste', 'nav-activities-teste']) {
      assert.ok(!fonte.includes(vestigio), `${vestigio} ainda aparece em ${nome}`);
    }
  }
});
