/* ═══════════════════════════════════════════════════════════════════════
   CORE / CHART-BASE — paleta, opções e ciclo de vida dos gráficos (#206)

   Havia 15 `new Chart(` em cinco arquivos repetindo a mesma configuração
   (`responsive`, `maintainAspectRatio`, `legend:false`), 29 blocos de
   `grid:`/`ticks:` e **17 variações** de destruição (`if (_x) _x.destroy()`,
   com e sem `= null`, com e sem `try`). E `CHART_COLORS`, em js/charts.js,
   não era usado por nenhum outro arquivo: as cores viviam cravadas em hex —
   37 em js/activities.js, 21 em js/insights.js, 21 em js/ferramentas.js —
   duplicando tokens que o CSS já define em `:root`.

   A paleta aqui LÊ do CSS. Não é purismo: é que o `:root` de css/style.css é
   onde a identidade visual mora, e uma troca de acento lá não tinha como
   chegar aos gráficos. O hex no fallback existe para o caso de a folha ainda
   não ter sido aplicada (e para rodar fora do browser, em teste).

   O molde das opções é o `mChart` do mobile (js/mobile/shell.js), que já
   trazia dois cuidados que o desktop não tinha: `animation: false` e o teto de
   `devicePixelRatio` — num celular, desenhar em 3× custa e não se vê.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  /* Token do CSS → fallback. O fallback é o valor atual do `:root`; se os dois
     divergirem, o CSS ganha, que é o ponto. */
  const TOKENS = {
    lime:    '#c6f135',
    amber:   '#f5d523',
    magenta: '#ec3a8b',
    blue:    '#4e9ef5',
    green:   '#22c55e',
    red:     '#f0523a',
    purple:  '#a855f7',
    muted:   '#8b95a1',
    muted2:  '#c4ccd4',
    text:    '#eef2f4',
    surface: '#14181d',
    border:  '#2a313a',
    bg:      '#0d0f12',
    /* Zonas de FC: tokens que SÓ existem no `:root` do mobile
       (css/mobile.css:75). No desktop as roscas de zona montam a paleta na
       mão; aqui o fallback é o valor do mobile, de propósito. */
    z1:      '#3b82f6',
    z2:      '#e5c024',
    z3:      '#22c55e',
    z4:      '#ef4444',
    z5:      '#a855f7',
    z6:      '#ec3a8b',
  };

  /* Cores de MARCA, não de tema: identidade de Garmin e Strava. Não vêm do
     `:root` porque não são nossas e não mudam com o tema. */
  const MARCA = { garmin: '#007cc3', strava: '#fc4c02' };

  const _cache = new Map();

  /**
   * Cor por nome de token do CSS (`--lime`, `--amber`, …), com fallback.
   * @param {string} nome — chave de TOKENS, ou nome de marca ('garmin'/'strava').
   */
  function cor(nome) {
    if (MARCA[nome]) return MARCA[nome];
    if (_cache.has(nome)) return _cache.get(nome);
    let v = TOKENS[nome] || nome;
    try {
      if (typeof document !== 'undefined' && document.documentElement) {
        const lido = getComputedStyle(document.documentElement).getPropertyValue('--' + nome).trim();
        if (lido) v = lido;
      }
    } catch (_) { /* fora do browser, ou folha ainda não aplicada */ }
    _cache.set(nome, v);
    return v;
  }

  /** `rgba()` a partir de um token, para preenchimento de área. */
  function corAlpha(nome, alpha) {
    const hex = cor(nome);
    const m = /^#?([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(hex.replace('#', '#'));
    if (!m) return hex;
    const [r, g, b] = [1, 2, 3].map((i) => parseInt(m[i], 16));
    return `rgba(${r},${g},${b},${alpha})`;
  }

  const GRADE = 'rgba(255,255,255,0.06)';

  /**
   * Opções base + merge com as do chamador.
   *
   * ⚠️ O merge de `plugins` e `scales` é EXPLÍCITO porque `Object.assign` é
   * raso: um chamador que passa `plugins` (para um tooltip, p.ex.) apagaria o
   * `legend:false` do base e o Chart.js voltaria a desenhar a legenda dentro do
   * canvas. O comentário disso já estava no `mChart` do mobile.
   */
  function opcoes(extra = {}) {
    const base = {
      responsive: true,
      maintainAspectRatio: false,
      animation: false,
      devicePixelRatio: Math.min((typeof window !== 'undefined' && window.devicePixelRatio) || 1, 2),
      plugins: { legend: { display: false } },
    };
    return Object.assign({}, base, extra, {
      plugins: Object.assign({}, base.plugins, extra.plugins || {}),
      ...(extra.scales ? { scales: extra.scales } : {}),
    });
  }

  /**
   * Escala padrão dos eixos nos gráficos MOBILE. `extra` sobrescreve.
   *
   * Substituiu a antiga `escalaDark()`, que tinha zero call sites: manter duas
   * escalas quase iguais foi o que deixou o mobile com TRÊS cores de grade
   * (`#1c2128`, `#2a313a` e esta) e DUAS de tick.
   *
   * Por que o mobile tem escala própria, e não a mesma do desktop: 390px não
   * comporta a densidade de rótulos de uma tela larga — daí `font.size: 9` e
   * o `maxTicksLimit` por padrão.
   *
   * ⚠️ As cores saem de `cor()`, nunca de hex cravado: o `:root` do mobile
   * DIVERGE do desktop de propósito (css/mobile.css:53-56) — `--amber` é
   * `#e5c024` ali contra `#f5d523` aqui. Hex do desktop numa view mobile
   * pinta a cor errada e o tema deixa de ser a fonte da verdade.
   */
  function escalaMobile(extra = {}) {
    return Object.assign({
      grid:   { color: GRADE },
      ticks:  { color: cor('muted'), font: { size: 9 }, maxTicksLimit: 4 },
      border: { display: false },
    }, extra);
  }

  /**
   * Destrói o gráfico que estiver NAQUELE canvas, qualquer que seja o estado da
   * variável de módulo que o chamador guarda.
   *
   * É mais robusto que as 17 variações de `if (_x) _x.destroy()`: se um render
   * lançou entre o destroy e a atribuição, a variável aponta para um gráfico
   * morto e o canvas pode ter outro vivo. `Chart.getChart` pergunta ao Chart.js
   * quem está ali — é a lição da #188, de ler a instância viva em vez de
   * confiar no que se acha que está lá.
   */
  function destruirEm(canvasOuId) {
    if (typeof window === 'undefined' || !window.Chart) return;
    const el = typeof canvasOuId === 'string' ? document.getElementById(canvasOuId) : canvasOuId;
    if (!el) return;
    try { window.Chart.getChart(el)?.destroy(); } catch (_) { /* já destruído */ }
  }

  /* Estilo do tooltip, idêntico em todos os gráficos (#266).
     Estava copiado em `js/insights.js:46` e `js/activities.js:13`, diferindo em
     UM campo: o `borderColor`, que num era o token e no outro o hex `#252830`
     cravado — duas caixas de tooltip com borda diferente na mesma interface.
     Mais dois tooltips manuais equivalentes viviam em `js/charts.js` e
     `js/routes.js`.
     A borda sai de `cor('border')`: hex cravado aqui pintaria a cor errada numa
     view mobile, onde o `:root` diverge de propósito. */
  function tooltip(extra = {}) {
    return Object.assign({
      backgroundColor: 'rgba(19,21,26,0.95)',
      borderColor: cor('border'),
      borderWidth: 1,
      titleColor: '#e6e8ec',
      bodyColor: '#c4c9d4',
      padding: 10,
      cornerRadius: 8,
      usePointStyle: true,
      boxWidth: 8,
      boxHeight: 8,
      boxPadding: 4,
    }, extra);
  }

  /** Cria o gráfico com as opções base aplicadas, destruindo o anterior. */
  function criar(canvasOuId, cfg) {
    if (typeof window === 'undefined' || !window.Chart) return null;
    const el = typeof canvasOuId === 'string' ? document.getElementById(canvasOuId) : canvasOuId;
    if (!el) return null;
    destruirEm(el);
    const conf = Object.assign({}, cfg, { options: opcoes(cfg.options || {}) });
    return new window.Chart(el.getContext('2d'), conf);
  }

  window.ChartBase = { cor, corAlpha, opcoes, escalaMobile, tooltip, destruirEm, criar, GRADE, TOKENS, MARCA };
})();
