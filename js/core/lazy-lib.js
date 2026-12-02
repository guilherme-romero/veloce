/* ═══════════════════════════════════════════════════════════════════════
   LAZY-LIB — carrega uma biblioteca <script> sob demanda, uma vez.

   Generaliza o `ensureChart` do mobile (js/mobile/shell.js), que existe desde
   o achado #14: a Home, sem gráfico, pagava o parse+eval do Chart.js no boot
   sem usar nada dele.

   O desktop pagava os DOIS — Chart.js (196 KB) e Leaflet (144 KB) — em toda
   abertura, inclusive em Início, que não tem gráfico nem mapa. O ganho NÃO é
   de download: os dois arquivos estão no SHELL do service worker e vêm do
   cache. O ganho é parse e execução de 340 KB, que é o custo que se sente.

   Memoiza por `src`. No erro limpa a memoização e remove a tag, para a
   próxima tentativa refazer em vez de herdar a promessa rejeitada.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const _promessas = new Map();   // src -> Promise

  /**
   * @param {string} src — caminho local do script (nunca CDN: #169).
   * @param {function():boolean} [jaCarregada] — teste rápido de presença, para
   *        não injetar quando a lib já veio por outro caminho (tag no HTML).
   */
  function load(src, jaCarregada) {
    if (typeof jaCarregada === 'function' && jaCarregada()) return Promise.resolve();
    if (_promessas.has(src)) return _promessas.get(src);
    const p = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = src;
      s.onload = resolve;
      s.onerror = () => {
        _promessas.delete(src);
        s.remove();
        reject(new Error(`falha ao carregar ${src}`));
      };
      document.head.appendChild(s);
    });
    _promessas.set(src, p);
    return p;
  }

  const CHART   = 'js/lib/chart-4.4.0.umd.min.js';
  const LEAFLET = 'js/lib/leaflet-1.9.4/leaflet.js';

  /* Tema escuro do Chart.js. Vivia em nível de módulo em js/charts.js, dentro
     de um `if (window.Chart)` — com carga tardia esse `if` passaria a ser
     falso e TODOS os gráficos perderiam a fonte Archivo e a cor do texto, sem
     lançar erro nenhum. Por isso o tema mudou para cá: aplicado logo depois
     da carga, uma vez, de onde quer que ela parta. */
  let _temaAplicado = false;
  function aplicarTemaChart() {
    if (_temaAplicado || !window.Chart) return;
    _temaAplicado = true;
    Chart.defaults.font.family = "'Archivo', system-ui, sans-serif";
    Chart.defaults.color = '#8b95a1';
  }

  function chart()   { return load(CHART, () => !!window.Chart).then(aplicarTemaChart); }
  function leaflet() { return load(LEAFLET, () => !!window.L); }

  window.LazyLib = { load, chart, leaflet, aplicarTemaChart, CHART, LEAFLET };
})();
