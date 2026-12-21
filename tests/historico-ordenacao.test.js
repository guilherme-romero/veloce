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
    ['.section-head > div', 0],   // título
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
