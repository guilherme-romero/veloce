'use strict';
/* Ordenação alternativa do Histórico (#302).
 *
 * A aba HISTORICO TESTE é o MESMO DOM da aba Histórico, reordenado por CSS.
 * Esse desenho tem dois modos de falha que não dão sintoma na tela de quem
 * implementa, e são estes que o arquivo trava:
 *
 *  1. `display: contents` numa classe nossa VENCE o `[hidden]` do navegador,
 *     cuja especificidade é zero. Sem o par explícito, `#activities-content`
 *     — que nasce `hidden` e só abre quando existe atividade — apareceria
 *     vazio para quem ainda não sincronizou. É a armadilha da v2.12.14, aqui
 *     aplicada a um contêiner de página inteira.
 *     `tests/css-hidden-guard.test.js` NÃO pega este caso: ele só varre
 *     elementos que têm `hidden` E classe no markup, e o `#activities-content`
 *     é alvo por id.
 *
 *  2. Três blocos são alternados por `style="display:none"` INLINE
 *     (`#hist-kpis`, `#heatmap-card`, `#hist-month-filters`). Inline vence
 *     folha, então um `display` daqui sobre eles seria ignorado em silêncio —
 *     e, pior, quem escrevesse acharia que ligou algo. Para esses três, só
 *     `order`.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const CSS = fs.readFileSync(path.join(RAIZ, 'css', 'style.css'), 'utf8');
const HTML = fs.readFileSync(path.join(RAIZ, 'index.html'), 'utf8');
const ROUTER = fs.readFileSync(path.join(RAIZ, 'js', 'router.js'), 'utf8');

/** Corpo da regra cujo seletor casa exatamente `sel`. */
function regra(sel) {
  const re = new RegExp(`(^|\\n)\\s*${sel.replace(/[.#*[\]()]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
  const m = re.exec(CSS);
  return m ? m[2] : null;
}

test('todo display: contents tem o par [hidden] correspondente', () => {
  const comContents = [...CSS.matchAll(/([^\n{}]+)\{[^}]*display:\s*contents[^}]*\}/g)]
    .map((m) => m[1].trim())
    .filter((sel) => sel.startsWith('.ord-teste'));
  assert.ok(comContents.length >= 2, 'a ordenação alternativa sumiu do CSS');
  for (const sel of comContents) {
    // `.section-head` não é alternado por `hidden` em lugar nenhum; o
    // `#activities-content` é, e é o que importa.
    if (!/#activities-content/.test(sel)) continue;
    assert.ok(regra(`${sel}[hidden]`) !== null || /#activities-content\[hidden\]/.test(CSS),
      `${sel} define display sem guard [hidden] — o contêiner abriria vazio`);
  }
  assert.match(CSS, /\.ord-teste #activities-content\[hidden\]\s*\{\s*display:\s*none/,
    'o guard do #activities-content tem de ser explícito');
});

test('os blocos de display inline recebem SÓ order, nunca display', () => {
  // Quem é alternado por style="display:none" no markup.
  const inline = ['hist-kpis', 'heatmap-card', 'hist-month-filters'];
  for (const id of inline) {
    assert.match(HTML, new RegExp(`id="${id}"[^>]*style="[^"]*display:\\s*none`),
      `#${id} deixou de ser alternado por display inline — revise o comentário do CSS`);
    const corpo = regra(`.ord-teste #${id}`);
    assert.ok(corpo, `.ord-teste #${id} sumiu`);
    assert.doesNotMatch(corpo, /display\s*:/,
      `display em .ord-teste #${id} é ignorado pelo inline — só order funciona aqui`);
    assert.match(corpo, /order\s*:/, `.ord-teste #${id} precisa de order`);
  }
});

test('a ordem é a da #302, sem posição repetida', () => {
  const esperada = [
    ['.section-head > div:not(.hist-streak)', 0],   // título
    ['#heatmap-card', 2],         // 3 · atividades 90 dias
    ['.activities-grid', 3],      // 4 · última atividade
    ['#volume-training-card', 4], // 6 · volume treino
    ['#hist-year-filters', 5],    // 1 · filtros
    ['#hist-month-filters', 6],
    ['#hist-kpis', 7],            // 2 · volumes
    ['.volume-card', 8],          // 5 · volume mensal
    ['#last5-card', 9],           // 7 · atividades
    ['#review-card', 10],         // auto-registros, sempre por último
  ];
  const vistos = new Set();
  for (const [sel, pos] of esperada) {
    const corpo = regra(`.ord-teste ${sel}`);
    assert.ok(corpo, `.ord-teste ${sel} sumiu do CSS`);
    const m = /order:\s*(-?\d+)/.exec(corpo);
    assert.ok(m, `.ord-teste ${sel} sem order`);
    assert.equal(Number(m[1]), pos, `${sel} fora da ordem pedida na #302`);
    assert.ok(!vistos.has(pos), `order ${pos} repetido — empate cai na ordem do DOM`);
    vistos.add(pos);
  }
});

test('o selo divide a primeira linha com o título, à direita (#314)', () => {
  /* ⚠️ `.section-head > div` casa o SELO também — ele é um `div`. Sem o
     `:not()`, o selo herda a coluna 1 e estica na largura inteira; foi o que
     aconteceu na primeira tentativa. */
  const titulo = regra('.ord-teste .section-head > div:not(.hist-streak)');
  assert.ok(titulo, 'a regra do título sumiu');
  assert.match(titulo, /grid-column:\s*1\b/, 'o título ocupa a 1ª coluna');
  const selo = regra('.ord-teste .hist-streak');
  assert.ok(selo, 'a regra do selo na ordenação alternativa sumiu');
  assert.match(selo, /grid-column:\s*2\b/, 'o selo ocupa a 2ª coluna, na MESMA linha');
  assert.match(selo, /justify-self:\s*end/, 'sem isto o selo estica na coluna');
  const container = regra('#activities.ord-teste');
  assert.match(container, /grid-template-columns:\s*1fr auto/,
    'a 2ª coluna tem de ser `auto` — `1fr` daria metade da largura ao selo');
});

test('todo bloco que não é título nem selo atravessa as duas colunas', () => {
  // Esquecer um deixa o bloco espremido em metade da largura.
  for (const sel of ['#heatmap-card', '.activities-grid', '#volume-training-card',
                     '#hist-year-filters', '#hist-kpis', '.volume-card', '#last5-card']) {
    const corpo = regra(`.ord-teste ${sel}`);
    assert.match(corpo || '', /grid-column:\s*1 \/ -1/, `${sel} ficaria em metade da largura`);
  }
});

test('a rota de teste vem ANTES das de Histórico no array', () => {
  /* `SECTION_TO_SLUG` é montado com "o último vence". Com a rota de teste por
     último, `scrollToSection('activities')` — o caminho legado — passaria a
     levar para a aba de teste. */
  const iTeste = ROUTER.indexOf("slug: 'historico-teste'");
  const iHist  = ROUTER.indexOf("slug: 'historico'");
  assert.ok(iTeste > -1 && iHist > -1, 'as rotas de Histórico sumiram');
  assert.ok(iTeste < iHist, 'a rota de teste tem de preceder a de Histórico');
});

test('o botão ativo do nav é decidido por navBtn, não por seção', () => {
  // Duas rotas na mesma <section>: casar por seção acenderia os dois botões.
  assert.match(ROUTER, /classList\.toggle\('active',\s*r\.navBtn === route\.navBtn\)/,
    'voltar a comparar por section acende as duas abas de Histórico juntas');
  assert.match(HTML, /id="nav-activities-teste"/, 'o botão da aba de teste sumiu do nav');
});

test('as margens dos painéis NÃO são inline — senão o gap não manda (#320)', () => {
  /* Elas viviam em `style="margin-top:20px"` no markup, e inline vence folha:
     o `margin-top: 0` desta ordenação era descartado, e a aba de teste ficava
     com 40px entre cards (20 de gap + 20 de margem) contra os 20px da aba
     original — 64px depois dos volumes. Nada quebrava; só ficava frouxo.

     Medido com getBoundingClientRect nas duas abas, não estimado lendo CSS. */
  for (const alvo of ['hist-kpis', 'heatmap-card', 'volume-training-card', 'last5-card', 'review-card']) {
    const m = new RegExp(`id="${alvo}"[^>]*style="([^"]*)"`).exec(HTML);
    if (m) {
      assert.doesNotMatch(m[1], /margin/,
        `#${alvo} voltou a ter margem inline — o gap da ordenação para de valer`);
    }
  }
  assert.doesNotMatch(HTML, /class="card volume-card"[^>]*style="[^"]*margin/,
    '.volume-card voltou a ter margem inline');
  // E o lugar para onde elas foram.
  assert.match(CSS, /#activities \.volume-card,[\s\S]{0,160}margin-top:\s*20px/,
    'as margens têm de existir em CSS — a aba Histórico depende delas');
});

test('as zeragens de margem vencem as margens-base por especificidade (#322)', () => {
  /* As margens-base são `#activities .volume-card` (1,1,0) e
     `#activities #last5-card` (2,0,0). Uma zeragem escrita como
     `.ord-teste .volume-card` (0,2,0) PERDE e é descartada em silêncio: a
     tela só fica frouxa. Foi assim que a #320 saiu — e a minha verificação
     não pegou porque a simulação no navegador usou `!important`, que mascara
     exatamente este tipo de erro.

     Lição embutida aqui: simulação com `!important` não prova especificidade. */
  const bloco = /#activities\.ord-teste #hist-kpis,[\s\S]*?margin-top: 0; \}/.exec(CSS);
  assert.ok(bloco, 'o bloco de zeragem de margens sumiu');
  for (const alvo of ['#hist-kpis', '#heatmap-card', '.volume-card',
                      '#volume-training-card', '#last5-card', '#review-card']) {
    const re = new RegExp(`#activities\\.ord-teste ${alvo.replace(/[.#]/g, '\\$&')}\\b`);
    assert.match(bloco[0], re,
      `${alvo} precisa do prefixo #activities — sem ele a margem-base vence`);
  }
});
