/* ═══════════════════════════════════════════════════════════════════════
   ROUTER — SPA com hash routing (Fase 8.1)

   Comportamento:
     - Cada seção <section id="X"> é mostrada/escondida via JS
     - URL #/perfil, #/atividades, #/insights, etc.
     - hashchange listener troca a seção visível
     - scrollToSection() (legado) agora vira navigate()
     - Botão ativo no nav é atualizado automaticamente

   Rotas suportadas (ID da seção ↔ slug do hash):
     #/                ou (vazio) → primeira seção configurada como default
     #/perfil          → profile (inclui zonas FC agrupado dentro)
     #/zonas           → profile (alias retrocompatível)
     #/fortalecimento  → plan (alias retrocompatível)
     #/treinos         → plan (inclui Fortalecimento em casa agrupado dentro)
     #/passeios        → rides
     #/rotas           → routes
     #/atividades      → activities
     #/insights        → insights

   Rotas futuras (Fase 8.2-8.5):
     #/                → home (landing)
     #/integracoes     → integrations
     #/historico       → history
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const ROUTES = [
    { slug: '',                section: 'home',         navBtn: 'nav-home',         label: 'Início' },
    { slug: 'inicio',          section: 'home',         navBtn: 'nav-home',         label: 'Início' },
    { slug: 'home',            section: 'home',         navBtn: 'nav-home',         label: 'Início' },
    { slug: 'perfil',          section: 'profile',      navBtn: 'nav-profile',      label: 'Perfil' },
    { slug: 'zonas',           section: 'profile',      navBtn: 'nav-profile',      label: 'Perfil' },
    { slug: 'bike',            section: 'bikes',        navBtn: 'nav-bikes',        label: 'Bike' },
    { slug: 'bikes',           section: 'bikes',        navBtn: 'nav-bikes',        label: 'Bike' },
    { slug: 'passeios',        section: 'rides',        navBtn: 'nav-rides',        label: 'Passeios' },
    { slug: 'rotas',           section: 'routes',       navBtn: 'nav-routes',       label: 'Rotas' },
    /* #302 — aba descartável de teste de ordenação. Aponta para a MESMA
       <section id="activities">: o `ordem` abaixo é o que a diferencia, e o
       router traduz isso numa classe. Fica ANTES das rotas de Histórico de
       propósito — o `SECTION_TO_SLUG` é montado com "o último vence", e com
       esta entrada por último o `scrollToSection('activities')` legado passaria
       a cair na aba de teste. */
    { slug: 'historico-teste', section: 'activities',   navBtn: 'nav-activities-teste', label: 'Histórico teste', ordem: 'teste' },
    { slug: 'atividades',      section: 'activities',   navBtn: 'nav-activities',   label: 'Histórico' },
    { slug: 'historico',       section: 'activities',   navBtn: 'nav-activities',   label: 'Histórico' },
    { slug: 'insights',        section: 'insights',     navBtn: 'nav-insights',     label: 'Insights' },
    { slug: 'proximo-treino',  section: 'proximo-treino', navBtn: 'nav-proximo-treino', label: 'Desempenho' },
    { slug: 'treino-ia',       section: 'treino-ia',   navBtn: 'nav-treino-ia',    label: 'Treino' },
    { slug: 'ferramentas',     section: 'ferramentas',  navBtn: 'nav-ferramentas',  label: 'Ferramentas' },
    { slug: 'conexoes',        section: 'integrations', navBtn: 'nav-integrations', label: 'Conexões' },
    // Adicionar aqui novas seções (historico, home)
  ];

  // Aliases por section ID (para legacy scrollToSection)
  const SECTION_TO_SLUG = {};
  ROUTES.forEach(r => { if (r.slug) SECTION_TO_SLUG[r.section] = r.slug; });

  const DEFAULT_SLUG = 'inicio';

  function parseHash() {
    const h = (location.hash || '').replace(/^#\/?/, '').trim();
    return h || DEFAULT_SLUG;
  }

  function findRoute(slug) {
    return ROUTES.find(r => r.slug === slug) || ROUTES.find(r => r.slug === DEFAULT_SLUG);
  }

  // Esconde todas as seções, mostra só a do route
  /* ── Carga de seção com cache de 5 min ────────────────────────────
     Até a v2.12.31 cada entrada numa seção refazia TODA a carga de rede, e o
     boot ainda carregava Atividades/Insights/Conexões por antecipação: medido
     em 01/12/2026, abrir o app em Início custava 39 requisições, e cada
     reentrada em Insights outras 7.

     É o mesmo defeito que o mobile corrigiu na BUG-073/BUG-074; a
     implementação agora é compartilhada (js/core/data-cache.js). Cachear o
     load INTEIRO — rede + render — é seguro porque a seção é uma <section>
     que continua no DOM quando sai de vista: com dado igual, o render anterior
     ainda está correto na tela. É o padrão que o bikes-mobile já usa.

     ⚠️ Quem sincroniza invalida (js/garmin.js, js/strava.js, js/home.js),
     senão o usuário sincroniza e segue vendo o de antes. */
  function carregarSecao(chave, fn) {
    if (!window.DataCache) return Promise.resolve(fn());
    return window.DataCache
      .cached(`secao:${chave}`, window.DataCache.TTL_DADOS, async () => { await fn(); return true; })
      .catch((e) => console.error(`[router] carga da seção ${chave}:`, e));
  }

  function showSection(route) {
    if (!route) return;
    ROUTES.forEach(r => {
      const el = document.getElementById(r.section);
      if (!el) return;
      if (r.section === route.section) {
        el.style.display = '';
        el.removeAttribute('aria-hidden');
      } else {
        el.style.display = 'none';
        el.setAttribute('aria-hidden', 'true');
      }
    });

    /* Atualiza nav: marca botão ativo.
       Com duas rotas na MESMA seção (#302), casar por `section` acenderia os
       dois botões — o desempate é o `navBtn` da rota corrente. */
    ROUTES.forEach(r => {
      const btn = document.getElementById(r.navBtn);
      if (btn) btn.classList.toggle('active', r.navBtn === route.navBtn);
    });

    /* #302 — ordenação alternativa da seção. A classe é toda a diferença entre
       as duas abas de Histórico: o DOM é um só, e quem reordena é o CSS. */
    const secao = document.getElementById(route.section);
    if (secao) secao.classList.toggle('ord-teste', route.ordem === 'teste');

    // A Issue #93 escondia aqui o lápis da top bar fora da aba Perfil. A #138
    // removeu esse botão: o lápis do cartão de Perfil é permanente e vive
    // DENTRO da seção, então some junto com ela sem precisar de gate no router.

    // Atualiza título da página
    document.title = `${route.label} · VELOCE LABS`;

    // Rola para o topo da seção
    window.scrollTo({ top: 0, behavior: 'auto' });

    // Callbacks de entrada por seção

    /* Perfil: o Chart.js e o Charts.init() saíram do boot (v2.12.32). O init
       cria a estrutura vazia dos dois gráficos (peso e intensidade) e o
       renderAll preenche — primeiro a projeção no ritmo atual, depois a
       potencial, pelo renderWeightAnalysis. É a mesma sequência que o boot
       fazia, só que paga por quem abre a seção. */
    if (route.section === 'profile' && window.Charts?.init) {
      carregarSecao('perfil-charts', async () => {
        // `weights` não vem mais no boot (#216): é lida só por seções.
        await window.Storage?.ensure(['weights']);
        await window.LazyLib?.chart();
        window.Charts.init();
        window.renderAll?.();
      });
    }

    /* As seções que o `renderAll()` pintava no boot (#216) passaram a pintar na
       entrada. O `renderAll` segue sendo um só e idempotente; o que mudou é
       QUANDO ele roda — antes, quatro superfícies escondidas eram pintadas na
       abertura do app e nenhuma delas era a tela visível. */
    if (route.section === 'activities') {
      // O mini-relatório de 90 dias e o heatmap vivem aqui, e o primeiro lê
      // `weights` (média de peso).
      carregarSecao('atividades-render', async () => {
        await window.Storage?.ensure(['weights']);
        window.renderAll?.();
      });
    }
    if (route.section === 'rides' && window.Rides?.render) {
      // Pinta já, do cache — a lista é o conteúdo da tela e não pode esperar
      // rede. Em seguida o `ensure` revalida: desde a fatia 1 da #240 o
      // Google pode CRIAR passeio, então a verdade deixou de vir só do que
      // esta aba sabe. O TTL de 5 min vive em js/storage.js, e o `ensure`
      // custa ZERO enquanto a marca está fresca — repinta só se buscou de
      // fato (o mobile já tinha esta guarda, em js/mobile/rides-mobile.js).
      try { window.Rides.render(); } catch (e) { console.error('[router] Rides.render:', e); }
      // `precisaBuscar` e não a resposta do `ensure`: ele devolve a lista de
      // FALHAS, e `[]` quer dizer tanto "estava fresco" quanto "buscou e deu
      // certo" — repintar pela resposta repintaria sempre.
      if (window.Storage?.precisaBuscar?.(['rides'])?.length) {
        window.Storage.ensure(['rides'])
          .then(() => { try { window.Rides.render(); } catch (_) {} })
          .catch((e) => console.error('[router] ensure(rides):', e));
      }
    }
    if (route.section === 'routes') {
      carregarSecao('rotas-colecao', () => window.Storage?.ensure(['routes'])
        .then(() => { try { window.Routes?.renderSaved?.(); } catch (_) {} }));
    }
    if (route.section === 'proximo-treino') {
      // O comparativo lê Storage.getWeights() desde a #215.
      carregarSecao('desempenho-colecao', () => window.Storage?.ensure(['weights']));
    }

    if (route.section === 'rides' && window.Rides?.loadWeather) {
      window.Rides.loadWeather();
    }
    if (route.section === 'bikes' && window.Bikes?.load) {
      carregarSecao('bikes', () => window.Bikes.load());
    }
    // Atividades saiu do boot na v2.12.32: as 11 requisições dela (incluindo
    // hr-zones e polyline por atividade das últimas 5) eram pagas por quem
    // abria o app em Início e nunca vinha para cá.
    if (route.section === 'activities' && window.Activities?.load) {
      carregarSecao('atividades', () => window.Activities.load())
        // Leaflet criado em seção display:none renderiza com 0x0; refresh ao entrar.
        .then(() => setTimeout(() => window.Activities.refreshMaps?.(), 60));
    }
    if (route.section === 'insights' && window.Insights?.load) {
      carregarSecao('insights', () => window.Insights.load());
    }

    // Conexões: o status dos dois provedores também saiu do boot.
    if (route.section === 'integrations') {
      if (window.Garmin?.load) carregarSecao('garmin-status', () => window.Garmin.load());
      if (window.Strava?.load) carregarSecao('strava-status', () => window.Strava.load());
    }
    if (route.section === 'proximo-treino' && window.ProximoTreino?.load) {
      window.ProximoTreino.load();
    }
    if (route.section === 'proximo-treino' && window.PerformanceAnalysisUI?.load) {
      window.PerformanceAnalysisUI.load();
    }
    if (route.section === 'proximo-treino' && window.ComparativePerformanceUI?.load) {
      window.ComparativePerformanceUI.load();
    }
    if (route.section === 'ferramentas' && window.Ferramentas?.load) {
      window.Ferramentas.load();
    }
    if (route.section === 'treino-ia' && window.WeeklyTrainingPlanUI?.load) {
      window.WeeklyTrainingPlanUI.load();
    }
  }

  function navigate(slugOrHashOrSection) {
    let slug = slugOrHashOrSection;
    if (typeof slug !== 'string') return;
    slug = slug.replace(/^#\/?/, '').trim();
    // Se foi passado um section ID em vez de slug, traduz
    if (SECTION_TO_SLUG[slug]) slug = SECTION_TO_SLUG[slug];
    if (!slug) slug = DEFAULT_SLUG;

    const route = findRoute(slug);
    if (!route) return;
    const targetHash = '#/' + route.slug;
    if (location.hash === targetHash) {
      // Mesmo hash — força render (útil ao boot)
      showSection(route);
    } else {
      location.hash = targetHash; // dispara hashchange → onHashChange
    }
  }

  function onHashChange() {
    const slug = parseHash();
    const route = findRoute(slug);
    showSection(route);
  }

  function init() {
    window.addEventListener('hashchange', onHashChange);
    initDrawer();
    // Render inicial baseado no hash atual (ou default)
    const slug = parseHash();
    const route = findRoute(slug);
    showSection(route);
  }

  // Re-bind dos botões da nav para usar navigate() em vez de scrollToSection legado
  function rebindNav() {
    ROUTES.forEach(r => {
      const btn = document.getElementById(r.navBtn);
      if (!btn) return;
      // Liga via propriedade JS (não atributo inline — issue #19/CSP). Desde
      // #19, index.html não tem mais onclick algum nos botões de nav; esta é
      // a ÚNICA ligação de clique deles.
      btn.onclick = (e) => {
        e.preventDefault();
        navigate(r.slug || DEFAULT_SLUG);
        closeDrawer(); // fecha drawer ao navegar em mobile
      };
    });
  }

  // ── Mobile drawer (Fase 8.8 → BUG-001 v2: detecção robusta + debug) ──
  // Detecção robusta: testa se métodos showPopover/hidePopover existem
  // como função NO ELEMENTO criado, não na prototype (que pode ter o
  // método via accessor em alguma classe intermediária).
  const _supportsPopover = (() => {
    try {
      const el = document.createElement('div');
      return typeof el.showPopover === 'function'
          && typeof el.hidePopover === 'function';
    } catch { return false; }
  })();

  // Debug: ative com ?debug=drawer na URL. Mostra estado num overlay
  // fixo no canto inferior esquerdo + log no console.
  const _debug = /[?&]debug=drawer\b/.test(location.search);
  const _dbg = (...args) => {
    if (!_debug) return;
    console.log('[drawer]', ...args);
    _dbgOverlay(args.join(' '));
  };
  let _dbgEl = null;
  function _dbgOverlay(line) {
    if (!_debug) return;
    if (!_dbgEl) {
      _dbgEl = document.createElement('pre');
      _dbgEl.id = 'drawer-debug';
      _dbgEl.style.cssText = 'position:fixed;left:8px;bottom:8px;max-width:90vw;max-height:40vh;overflow:auto;background:rgba(0,0,0,0.85);color:#0f0;font:11px/1.3 monospace;padding:8px;z-index:2147483647;border:1px solid #0f0;border-radius:4px;margin:0;white-space:pre-wrap;pointer-events:auto;';
      document.body && document.body.appendChild(_dbgEl);
    }
    const ts = new Date().toISOString().slice(11,19);
    _dbgEl.textContent = `[${ts}] ${line}\n` + (_dbgEl.textContent || '').slice(0, 4000);
  }
  // Log inicial: contexto que importa
  _dbg(`supportsPopover=${_supportsPopover}`,
       `userAgent=${navigator.userAgent.slice(0,120)}`);

  function _isPopoverActive() {
    if (!_supportsPopover) return false;
    const navLinks = document.getElementById('nav-links');
    return !!(navLinks && navLinks.hasAttribute('popover') && navLinks.matches(':popover-open'));
  }

  function _setBurgerIcon(open) {
    const burger = document.getElementById('nav-hamburger');
    if (!burger) return;
    const icon = burger.querySelector('i');
    if (icon) icon.className = open ? 'fa-solid fa-xmark' : 'fa-solid fa-bars';
  }

  function openDrawer() {
    const navLinks = document.getElementById('nav-links');
    let promoted = false;
    if (_supportsPopover && navLinks && navLinks.hasAttribute('popover')) {
      try {
        navLinks.showPopover();
        promoted = navLinks.matches(':popover-open');
      } catch (err) {
        _dbg(`showPopover ERROR: ${err.name}: ${err.message}`);
      }
    }
    document.body.classList.add('nav-open');
    _setBurgerIcon(true);
    _dbg(`open: popover=${promoted}`,
         `parent=${navLinks?.parentElement?.tagName}`,
         `hasAttr=${navLinks?.hasAttribute('popover')}`);
  }
  function closeDrawer() {
    const navLinks = document.getElementById('nav-links');
    if (_supportsPopover && navLinks && navLinks.hasAttribute('popover')) {
      try { navLinks.hidePopover(); } catch (err) {
        _dbg(`hidePopover ERROR: ${err.name}: ${err.message}`);
      }
    }
    document.body.classList.remove('nav-open');
    _setBurgerIcon(false);
  }
  function toggleDrawer() {
    if (document.body.classList.contains('nav-open')) closeDrawer();
    else openDrawer();
  }

  // Em mobile mantém popover="auto" ativo; em desktop remove o atributo
  // para o layout flex normal do <nav> funcionar (popover força display:none).
  // Detecta "mobile" pela visibilidade real do hamburger no CSS — fonte
  // única de verdade. Antes usávamos window.innerWidth <= 700, mas há
  // devices onde innerWidth pode reportar 767 enquanto o CSS mobile está
  // ativo (DPR, viewport-fit=cover, PWA standalone).
  function _isMobileNav() {
    const burger = document.getElementById('nav-hamburger');
    if (!burger) return window.innerWidth <= 700; // fallback
    return getComputedStyle(burger).display !== 'none';
  }
  // #153 — liga/desliga o fade das pontas da faixa de links conforme exista,
  // ou nao, conteudo fora da area visivel. O mask em si mora no CSS
  // (.is-overflow-left / .is-overflow-right em css/style.css); aqui so se
  // decide quais lados merecem.
  //
  // A tolerancia de 1px nao e' supersticao: scrollWidth e clientWidth sao
  // inteiros arredondados de larguras fracionarias (zoom, DPR, scrollbar
  // vertical aparecendo), entao numa faixa que cabe justa a diferenca oscila
  // em ±1 e o fade piscaria a cada reflow.
  function updateNavFade() {
    const navLinks = document.getElementById('nav-links');
    if (!navLinks) return;
    // Em mobile a faixa e' o drawer (popover, coluna vertical): nao ha
    // rolagem horizontal para sinalizar e o mask so atrapalharia.
    const rolavel = !_isMobileNav() && navLinks.scrollWidth > navLinks.clientWidth + 1;
    const fim = navLinks.scrollLeft + navLinks.clientWidth;
    navLinks.classList.toggle('is-overflow-left',  rolavel && navLinks.scrollLeft > 1);
    navLinks.classList.toggle('is-overflow-right', rolavel && fim < navLinks.scrollWidth - 1);
  }

  function ensureDrawerPosition() {
    const navLinks = document.getElementById('nav-links');
    if (!navLinks) return;
    const isMobile = _isMobileNav();
    _dbg(`ensureDrawerPosition: mobile=${isMobile} (width=${window.innerWidth})`);
    if (_supportsPopover) {
      if (isMobile) {
        if (!navLinks.hasAttribute('popover')) navLinks.setAttribute('popover', 'auto');
      } else {
        if (navLinks.hasAttribute('popover')) {
          try { navLinks.hidePopover(); } catch (_) {}
          navLinks.removeAttribute('popover');
        }
      }
      return;
    }
    // Fallback (sem Popover API): move para body em mobile pra escapar do
    // stacking context do <nav> (parcialmente eficaz em Android — motivo
    // original do BUG-001).
    const navInner = document.querySelector('nav .nav-inner');
    if (isMobile && navLinks.parentElement !== document.body) {
      document.body.appendChild(navLinks);
    } else if (!isMobile && navLinks.parentElement === document.body && navInner) {
      const navRight = navInner.querySelector('.nav-right');
      navInner.insertBefore(navLinks, navRight);
    }
  }

  function initDrawer() {
    const burger = document.getElementById('nav-hamburger');
    if (burger) burger.addEventListener('click', toggleDrawer);

    // Posiciona o drawer corretamente baseado no tamanho da tela
    ensureDrawerPosition();

    // Log estado inicial do drawer
    const _initNav = document.getElementById('nav-links');
    _dbg(`init: width=${window.innerWidth}`,
         `parent=${_initNav?.parentElement?.tagName}`,
         `hasAttr=${_initNav?.hasAttribute('popover')}`,
         `attr=${_initNav?.getAttribute('popover')}`);

    // Sincroniza classe/ícone com light dismiss (clicar fora ou ESC)
    // do popover. Evento 'toggle' dispara em qualquer mudança de estado.
    const navLinks = document.getElementById('nav-links');
    if (navLinks && _supportsPopover) {
      navLinks.addEventListener('toggle', (e) => {
        const open = e.newState === 'open';
        document.body.classList.toggle('nav-open', open);
        _setBurgerIcon(open);
      });
    }

    // #153 — fade das pontas. O ResizeObserver cobre o caso que o evento
    // 'resize' da janela NAO cobre: a faixa encolher sem a janela mudar de
    // tamanho (scrollbar vertical da pagina aparecendo, drawer saindo do
    // fluxo, fonte recarregando e mudando a largura dos botoes).
    if (navLinks) {
      navLinks.addEventListener('scroll', updateNavFade, { passive: true });
      if (window.ResizeObserver) new ResizeObserver(updateNavFade).observe(navLinks);
    }
    updateNavFade();

    // Backdrop: cria div fixo atrás do drawer e fecha ao clicar
    let backdrop = document.getElementById('nav-backdrop');
    if (!backdrop) {
      backdrop = document.createElement('div');
      backdrop.id = 'nav-backdrop';
      backdrop.className = 'nav-backdrop';
      backdrop.addEventListener('click', closeDrawer);
      document.body.appendChild(backdrop);
    }

    // Resize: fecha drawer + reposiciona elemento se cruzou breakpoint
    window.addEventListener('resize', () => {
      if (!_isMobileNav()) closeDrawer();
      ensureDrawerPosition();
      updateNavFade();   // #153 — o breakpoint pode ter mudado o modo da faixa
    });

    // Fecha com tecla ESC
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeDrawer();
    });
  }

  // Override compatibilidade: scrollToSection passa a navegar
  window.scrollToSection = function (sectionId) {
    navigate(sectionId);
  };

  window.Router = { init, navigate, rebindNav, updateNavFade, ROUTES };
})();
