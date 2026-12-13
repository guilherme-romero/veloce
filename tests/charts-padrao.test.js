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

/**
 * Zera comentários preservando o COMPRIMENTO (troca por espaço), pra que os
 * números de linha do arquivo original continuem valendo. Um comentário que
 * documenta o bug — e este repo tem um, em cima do eixo consertado — citaria a
 * forma defeituosa e acusaria falso-positivo; comentário não chega ao canvas.
 */
function semComentarios(src) {
  let out = '', i = 0;
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++; }
    } else if (c === '/' && d === '*') {
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      out += '  '; i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      out += c; i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') { out += src[i]; i++; }
        if (i < src.length) { out += src[i]; i++; }
      }
      if (i < src.length) { out += src[i]; i++; }
    } else { out += c; i++; }
  }
  return out;
}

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
