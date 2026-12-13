'use strict';
/* Padrão dos gráficos — guardas ESTÁTICAS sobre o código dos charts.
 *
 * Nasceu de um bug visível: o gráfico de calorias no mobile desenhava os
 * rótulos dos três eixos em PRETO sobre `--surface`, quase ilegíveis. A causa
 * era `ticks: { color: 'var(--muted)' }`. O canvas 2D não resolve `var()`:
 * um `fillStyle` inválido é IGNORADO e o contexto segue com o valor anterior,
 * que nasce `#000000`. Nada quebra, nada loga — só fica escuro.
 *
 * Então o teste não guarda o CASO, guarda a CLASSE: nenhuma opção entregue ao
 * Chart.js pode conter `var()`. Cor no canvas sai de `ChartBase.cor()`, que lê
 * o `:root` com getComputedStyle e devolve o valor já resolvido.
 *
 * `var()` em string segue sendo legítimo em TODO o resto do app (dezenas de
 * usos em `style="color:var(--muted2)"` e em `el.style.color`) — por isso a
 * varredura é delimitada aos blocos de opções e às chaves de cor do Chart.js,
 * e não a `var(--` solto.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');

function jsFiles(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    // js/lib/ é biblioteca de terceiros (Chart.js, Leaflet) — não é nosso código.
    if (e.isDirectory()) { if (e.name !== 'lib') jsFiles(p, out); }
    else if (e.name.endsWith('.js')) out.push(p);
  }
  return out;
}

// `semComentarios` mora em tests/sem-comentarios.js desde o BUG-103: a guarda
// de fatias do Storage precisa da mesma coisa, e duas cópias de um varredor de
// comentários divergem — foi o que as três cores de grade ensinaram.
const { semComentarios } = require('./sem-comentarios.js');

const ARQUIVOS = jsFiles(path.join(RAIZ, 'js'))
  .map(p => ({ rel: path.relative(RAIZ, p), src: semComentarios(fs.readFileSync(p, 'utf8')) }));

/** Trechos `options: { … }` com chaves balanceadas, ignorando chave em string. */
function blocosDeOpcoes(src) {
  const blocos = [];
  const re = /\boptions\s*:\s*\{/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    let i = m.index + m[0].length - 1, prof = 0, aspas = null;
    for (; i < src.length; i++) {
      const c = src[i];
      if (aspas) {
        if (c === '\\') i++;
        else if (c === aspas) aspas = null;
      } else if (c === '"' || c === "'" || c === '`') aspas = c;
      else if (c === '{') prof++;
      else if (c === '}' && --prof === 0) { i++; break; }
    }
    blocos.push({ inicio: m.index, texto: src.slice(m.index, i) });
  }
  return blocos;
}

test('nenhum bloco de options do Chart.js contém var() — o canvas não resolve', () => {
  const faltas = [];
  for (const { rel, src } of ARQUIVOS) {
    if (!/new\s+Chart\s*\(|\bmChart\s*\(/.test(src)) continue;   // só arquivos de gráfico
    for (const b of blocosDeOpcoes(src)) {
      if (!b.texto.includes('var(--')) continue;
      const linha = src.slice(0, b.inicio).split('\n').length;
      faltas.push(`${rel}:${linha} (bloco options:)`);
    }
  }
  assert.deepStrictEqual(faltas, [],
    'var() dentro das opções do Chart.js desenha PRETO em vez da cor pedida; ' +
    'use ChartBase.cor(). Ocorrências:\n  ' + faltas.join('\n  '));
});

test('nenhuma chave de cor do Chart.js recebe var()', () => {
  // Estas chaves só existem em config de Chart.js — não colidem com CSS inline.
  const CHAVES = ['borderColor', 'backgroundColor', 'pointBorderColor',
                  'pointBackgroundColor', 'hoverBackgroundColor', 'gridColor'];
  const re = new RegExp(`\\b(${CHAVES.join('|')})\\s*:\\s*['"\`]?\\s*var\\(--`, 'g');
  const faltas = [];
  for (const { rel, src } of ARQUIVOS) {
    const linhas = src.split('\n');
    linhas.forEach((l, i) => { if (re.test(l)) faltas.push(`${rel}:${i + 1}`); re.lastIndex = 0; });
  }
  assert.deepStrictEqual(faltas, [], 'use ChartBase.cor() / corAlpha():\n  ' + faltas.join('\n  '));
});

/* ── ChartBase.escalaMobile ──────────────────────────────────────────── */

test('escalaMobile devolve o padrão mobile e aceita override', () => {
  // getComputedStyle stubado vazio: exercita o caminho do fallback em TOKENS,
  // que é o que vale fora do browser (e no PDF headless antes do CSS aplicar).
  global.window = {};
  global.document = { documentElement: {} };
  global.getComputedStyle = () => ({ getPropertyValue: () => '' });
  delete require.cache[require.resolve('../js/core/chart-base.js')];
  require('../js/core/chart-base.js');
  const CB = global.window.ChartBase;

  const base = CB.escalaMobile();
  assert.strictEqual(base.ticks.font.size, 9, '390px não comporta a densidade do desktop');
  assert.strictEqual(base.ticks.maxTicksLimit, 4);
  assert.strictEqual(base.ticks.color, '#8b95a1', 'fallback do token --muted');
  assert.strictEqual(base.grid.color, CB.GRADE, 'uma única cor de grade no mobile');
  assert.strictEqual(base.border.display, false);
  assert.ok(!JSON.stringify(base).includes('var('), 'nada de var() para o canvas');

  const sobrescrito = CB.escalaMobile({ grid: { display: false } });
  assert.deepStrictEqual(sobrescrito.grid, { display: false }, 'extra vence o base');
  assert.strictEqual(sobrescrito.ticks.font.size, 9, 'e o resto do padrão fica');

  // --z1..--z5 só existem no :root do mobile; precisam de fallback no TOKENS,
  // senão cor('z1') devolveria a string 'z1' e a rosca sairia preta.
  for (const z of ['z1', 'z2', 'z3', 'z4', 'z5']) {
    assert.match(CB.cor(z), /^#[0-9a-f]{6}$/i, `token --${z} sem fallback`);
  }

  delete global.getComputedStyle; delete global.document; delete global.window;
});

/* ═══════════════════════════════════════════════════════════════════════
   generateLabels próprio TEM de devolver `fontColor` — BUG-107.

   Terceira vez que o mesmo alçapão de canvas morde este repo, e desta vez por
   uma porta que o teste de `var()` não cobria. O Chart.js 4.4 pinta o texto da
   legenda com `ctx.fillStyle = legendItem.fontColor`, **item a item e sem cair
   para `labels.color`** (conferido no js/lib/chart-4.4.0.umd.min.js:
   `this.legendItems.forEach((t,e)=>{u.strokeStyle=t.fontColor,u.fillStyle=t.fontColor`).

   Então um `generateLabels` próprio que não devolve `fontColor` entrega
   `undefined` ao canvas — que IGNORA valor inválido e mantém a cor anterior do
   contexto. O texto sai na cor que sobrou, e `labels.color` não adianta: eu
   troquei o token duas vezes (v2.12.60 e v2.12.62) sem nenhum efeito, porque
   aquela propriedade nunca chegava ao desenho.
═══════════════════════════════════════════════════════════════════════ */

/** Recorte do `generateLabels:` até o fecho do `.map(...)` que ele devolve.
 *  Janela fixa em caracteres não serve: `semComentarios` preserva o COMPRIMENTO,
 *  então um comentário grande empurra o campo para fora do recorte e a guarda
 *  passa a reprovar código correto — foi o que aconteceu na primeira versão. */
function blocoGenerateLabels(src) {
  const i = src.indexOf('generateLabels');
  if (i < 0) return '';
  const fim = src.indexOf('}),', i);
  return src.slice(i, fim < 0 ? src.length : fim + 3);
}

test('todo generateLabels próprio devolve fontColor', () => {
  const comGenerate = ARQUIVOS.filter(f => /\bgenerateLabels\s*:/.test(f.src));
  assert.ok(comGenerate.length >= 1,
    'nenhum generateLabels encontrado — se foram removidos, remova esta guarda');

  for (const f of comGenerate) {
    // Do `generateLabels:` até o fecho do `.map(...)` que ele devolve: basta
    // olhar o trecho, porque o objeto é montado ali mesmo.
    const trecho = blocoGenerateLabels(f.src);
    assert.ok(/fontColor\s*:/.test(trecho),
      `${f.rel}: generateLabels sem \`fontColor\`. O Chart.js pinta o texto com ` +
      '`fillStyle = legendItem.fontColor` e NÃO cai para `labels.color`; sem ele ' +
      'o canvas recebe undefined, ignora, e mantém a cor anterior do contexto ' +
      '(a mesma armadilha do BUG-099).');
  }
});

test('generateLabels próprio deriva `hidden` do chart, em vez de cravar', () => {
  // A lib risca o rótulo do item oculto com `{strikethrough: legendItem.hidden}`
  // (js/lib/chart-4.4.0.umd.min.js). Com `hidden: false` cravado, o clique
  // escondia a fatia — o `onClick` padrão chama `toggleDataVisibility` — e o
  // rótulo ficava intacto, destoando das outras três roscas do app, que usam o
  // generateLabels PADRÃO e por isso já riscavam. Relatado pelo usuário.
  for (const f of ARQUIVOS.filter(x => /\bgenerateLabels\s*:/.test(x.src))) {
    const trecho = blocoGenerateLabels(f.src);
    assert.ok(!/hidden\s*:\s*(false|true)\b/.test(trecho),
      `${f.rel}: \`hidden\` cravado em generateLabels — o risco do item oculto sai de lá`);
    assert.ok(/hidden\s*:\s*!?\w+\.(getDataVisibility|isDatasetVisible)/.test(trecho),
      `${f.rel}: \`hidden\` tem de vir de getDataVisibility/isDatasetVisible do chart`);
  }
});
