'use strict';
/* Lote G — dívida de padrão nos gráficos e a contagem da #270 (#266, #270).
 *
 * As duas não têm afinidade entre si: ficam juntas por serem as últimas dessa
 * natureza, então o ganho do lote é de ciclo, não de solução compartilhada.
 *
 * ⚠️ Duas das cinco partes da #266 já estavam resolvidas quando cheguei: a parte
 * 4 (cores de zona trocadas) caiu com a #364, ontem, e o `cutout` da parte 5 foi
 * feito num ciclo anterior. Medir antes de escrever evitou refazer as duas.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const { semComentarios } = require('./sem-comentarios.js');
const codigo = (rel) => semComentarios(fs.readFileSync(path.join(RAIZ, rel), 'utf8'));
const CHARTS = ['js/charts.js', 'js/routes.js', 'js/activities.js', 'js/insights.js'];

// ── #266 parte 1 · todos passam pelo ChartBase ────────────────────────

test('nenhum gráfico do desktop usa `new Chart` direto', () => {
  /* `ChartBase.criar()` existia com ZERO call sites, e por isso os 14 gráficos
     ficavam sem `animation: false` e sem o teto de `devicePixelRatio` — os dois
     cuidados que o ChartBase existe para dar. */
  for (const rel of CHARTS) {
    const src = codigo(rel);
    assert.ok(!/new Chart\(/.test(src), `${rel} ainda cria Chart direto (#266)`);
    assert.match(src, /ChartBase\.criar\(/, `${rel} precisa usar ChartBase.criar`);
  }
});

test('as opções que o ChartBase já define não são repetidas', () => {
  for (const rel of CHARTS) {
    const src = codigo(rel);
    assert.ok(!/responsive: true/.test(src), `${rel}: responsive duplicado`);
    assert.ok(!/maintainAspectRatio/.test(src), `${rel}: maintainAspectRatio duplicado`);
  }
});

test('o ChartBase entrega animation:false e teto de devicePixelRatio', () => {
  /* Verificado tambem num Chromium REAL com o Chart.js verdadeiro: dos canvases
     renderizados, TODOS vieram com `animation=false` e `devicePixelRatio`
     definido, e as seis legendas visíveis foram preservadas — o merge explícito
     de `plugins` no `opcoes()` é o que garante isso. */
  const src = codigo('js/core/chart-base.js');
  const fn = src.slice(src.indexOf('function opcoes'), src.indexOf('function escalaMobile'));
  assert.match(fn, /animation: false/);
  assert.match(fn, /devicePixelRatio: Math\.min/);
  assert.match(fn, /plugins: Object\.assign\(\{\}, base\.plugins, extra\.plugins/,
    'sem o merge explícito, quem passa `plugins` apagaria o legend:false do base');
});

// ── #266 parte 2 · a fonte que não existe ─────────────────────────────

test('nenhum eixo pede a fonte `Outfit`, que o projeto não carrega', () => {
  /* O projeto usa Archivo e Bebas Neue. Estes eixos caíam no fallback
     `sans-serif`, divergindo de toda a interface — e sem erro nenhum, porque
     fonte ausente é silenciosa. */
  for (const rel of [...CHARTS, 'css/routes.css']) {
    const src = fs.readFileSync(path.join(RAIZ, rel), 'utf8');
    const semComent = rel.endsWith('.css') ? src.replace(/\/\*[\s\S]*?\*\//g, '') : semComentarios(src);
    assert.ok(!/Outfit/.test(semComent), `${rel} ainda pede 'Outfit' (#266)`);
  }
});

// ── #266 parte 3 · a altura inline × a media query ───────────────────

test('a media query de telas estreitas vence a altura inline', () => {
  /* 10 dos 14 canvases do desktop NÃO encolhiam no celular: a regra
     `.chart-wrap { height: 160px }` perdia para `style="height:240px"` inline,
     que vence qualquer seletor por especificidade. É o uso CERTO de
     `!important` — a alternativa seria tirar a altura do HTML, mas é ela que
     define o desktop. */
  /* Busca as três REGRAS, não um recorte do bloco: fatiar por `}\n\n` cortava
     antes da terceira e o caso falhava com o CSS correto. */
  const css = fs.readFileSync(path.join(RAIZ, 'css', 'style.css'), 'utf8');
  for (const [seletor, altura] of [
    ['.chart-wrap', '160px'],
    ['.volume-card .chart-wrap', '180px'],
    ['.vt-chart-wrap .chart-wrap', '140px'],
  ]) {
    const re = new RegExp(`${seletor.replace(/[.\s]/g, (m) => (m === '.' ? '\\.' : '\\s+'))}\\s*\\{[^}]*${altura}\\s*!important`);
    assert.match(css, re, `faltou !important em ${seletor} { height: ${altura} } (#266)`);
  }
  // E o HTML continua com as alturas — elas é que definem o desktop.
  const html = fs.readFileSync(path.join(RAIZ, 'index.html'), 'utf8');
  // Com o ponto-e-vírgula: o HTML escreve `style="height:160px;"`.
  assert.ok(/style="height:\d+px;?"/.test(html), 'as alturas inline do desktop não podem sumir');
});

// ── #266 parte 5 · duplicação do tooltip ─────────────────────────────

test('o estilo do tooltip tem uma fonte só', () => {
  /* Estava copiado em dois arquivos, diferindo em UM campo: o `borderColor`,
     que num era o token e no outro o hex `#252830` cravado — duas caixas de
     tooltip com borda diferente na mesma interface. */
  const base = codigo('js/core/chart-base.js');
  assert.match(base, /function tooltip\(extra = \{\}\)/);
  assert.match(base, /borderColor: cor\('border'\)/,
    'hex cravado pintaria a cor errada numa view mobile, onde o :root diverge');
  for (const rel of ['js/insights.js', 'js/activities.js']) {
    const src = codigo(rel);
    assert.match(src, /TOOLTIP_STYLE = window\.ChartBase\.tooltip\(\)/, rel);
    assert.ok(!/backgroundColor: 'rgba\(19,21,26,0\.95\)'/.test(src), `${rel}: a cópia voltou`);
  }
});

// ── Achado do lote: isFinite(null) é true ────────────────────────────

test('as guardas de número usam Number.isFinite nos pontos de RENDER', () => {
  /* Achado ao verificar os gráficos num Chromium real: a lista de "últimas
     atividades" da Home quebrava inteira com
     `TypeError: Cannot read properties of null (reading 'toFixed')`.
     Causa: `isFinite(null)` é **true** (porque `Number(null)` é 0), então o
     valor passava pela guarda e estourava no `.toFixed`. Onde o método é
     `Math.round`, não quebra — mostra **0 em vez de "—"**, que é dado errado na
     tela em vez de erro.
     Produção tem zero nulos nessas colunas hoje, então era latente. */
  const alvos = ['js/home.js', 'js/rides.js', 'js/notifications.js', 'js/training-log.js',
                 'js/activities.js', 'js/mobile/home-mobile.js',
                 'js/mobile/activities-mobile.js', 'js/mobile/profile-mobile.js'];
  for (const rel of alvos) {
    const src = codigo(rel);
    const frouxas = [...src.matchAll(/(?<!Number\.)\bisFinite\(/g)].length;
    assert.strictEqual(frouxas, 0, `${rel}: ${frouxas} usos de isFinite global no render (#266)`);
  }
});

test('Number.isFinite rejeita null, isFinite não — a diferença que importa', () => {
  assert.strictEqual(isFinite(null), true, 'é esta a armadilha');
  assert.strictEqual(Number.isFinite(null), false);
  assert.strictEqual(Number.isFinite(undefined), false);
  assert.strictEqual(Number.isFinite(5), true);
});

// ── #270 · contar, sem mexer no caminho quente ───────────────────────

test('o status conta as atividades com distância incoerente', () => {
  /* Opção MENOS invasiva das três que a issue lista. Marcar sozinho ou corrigir
     sozinho mexe no sync para tratar um caso que aconteceu 1 vez em 166 — e
     auto-conserto silencioso pode alterar dado bom se o invariante falhar por
     outro motivo. */
  const src = codigo('server/routes/garmin.js');
  assert.match(src, /st\.distanciaIncoerente/);
  assert.match(src, /velocidade_avg > velocidade_max/);
  assert.match(src, /st\.distanciaCorrigidas/,
    'sem o par, "1 incoerente" é ambíguo: pode ser a que já foi tratada');
});
