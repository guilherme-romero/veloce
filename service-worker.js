/* ═══════════════════════════════════════════════════════════════════════
   SERVICE WORKER — cache offline + atualização controlada por mensagem
   IMPORTANTE: ao publicar nova versão, atualize APP_VERSION em /js/version.js
   E o número CACHE_VERSION abaixo. Os dois precisam bater (ou apenas mantenha
   o CACHE_VERSION sincronizado manualmente — ele é a fonte da verdade do SW).
═══════════════════════════════════════════════════════════════════════ */

const CACHE_VERSION = 'v2.12.116';
const CACHE_NAME = `veloce-${CACHE_VERSION}`;

// Cache das respostas de dados (/api/* GET). SEM versao de proposito: uma
// release nova nao pode apagar o offline do usuario. Limpo no logout, pelas
// duas variantes (js/app.js e js/mobile/more-mobile.js).
const DATA_CACHE = 'veloce-data';

// Prefixos de cache legados a limpar na transição treino-bike → veloce (#16).
const CACHE_PREFIXES = ['veloce-', 'treino-bike-'];

// Arquivos que compõem o "shell" do app — pré-cacheados na instalação
const SHELL = [
  './',
  './index.html',
  './mobile.html',
  './login.html',
  './manifest.json',
  './manifest-mobile.json',
  './robots.txt',
  './icons/favicon.svg',
  './icons/favicon-16.png',
  './icons/favicon-32.png',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-192-maskable.png',
  './icons/icon-512-maskable.png',
  './css/style.css',
  './css/rides.css',
  './css/routes.css',
  './css/chama.css',
  './css/bikes.css',
  './css/ferramentas.css',
  './css/treino-ia.css',
  './css/mobile-treino-ia.css',
  './css/login.css',
  './css/fonts/archivo-variable.woff2',
  './css/fonts/bebas-neue-400.woff2',
  './css/font-awesome.min.css',
  // @font-face é lazy — só pré-cacheia o que o projeto usa de fato (fa-solid
  // + fa-brands, confirmado via grep). fa-regular/fa-v4compatibility ficam
  // em disco (css/webfonts/) sem entrar no SHELL: se algum dia usar um
  // ícone fa-regular, o navegador busca sob demanda (fora do offline-first
  // até alguém lembrar de adicionar aqui) — trade-off aceito, achado em
  // revisão.
  './css/webfonts/fa-solid-900.woff2',
  './css/webfonts/fa-brands-400.woff2',
  './css/mobile.css',
  './css/mobile-sheet.css',
  './css/mobile-bikes.css',
  './css/mobile-desempenho.css',
  './js/version.js',
  './js/variant.js',
  './js/utils.js',
  './js/router.js',
  './js/api.js',
  './js/storage.js',
  './js/profile.js',
  './js/charts.js',
  './js/modals.js',
  './js/rides.js',
  './js/bikes.js',
  './js/training-log.js',
  './js/backup.js',
  './js/gpx.js',
  './js/routes.js',
  './js/heatmap.js',
  './js/strava.js',
  './js/garmin.js',
  './js/activities.js',
  './js/insights.js',
  './js/proximo-treino.js',
  './js/performance-analysis.js',
  './js/comparative-performance.js',
  './js/weekly-training-plan.js',
  './js/ferramentas.js',
  './js/home.js',
  './js/notifications.js',
  './js/push-optin.js',
  './js/app.js',
  './js/login.js',
  './js/pwa.js',
  './js/core/lazy-lib.js',
  './js/core/data-cache.js',
  './js/core/render-guard.js',
  './js/core/chart-base.js',
  './js/core/treino-plano.js',
  './js/core/metrics.js',
  './js/core/activity-stats.js',
  './js/core/weight-stats.js',
  './js/core/fatigue.js',
  './js/core/records.js',
  './js/core/weather-rating.js',
  './js/core/air-quality.js',
  './js/core/rides-schedule.js',
  './js/core/training-suggestion.js',
  './js/core/suggestion-history.js',
  './js/core/performance-analysis.js',
  './js/core/comparative-performance.js',
  './js/core/session.js',
  './js/core/unified-activities.js',
  './js/core/route-viability.js',
  './js/mobile/router-mobile.js',
  './js/mobile/shell.js',
  './js/mobile/home-mobile.js',
  './js/mobile/activities-mobile.js',
  './js/mobile/insights-mobile.js',
  './js/mobile/treino-ia-mobile.js',
  './js/mobile/performance-analysis-mobile.js',
  './js/mobile/comparative-performance-mobile.js',
  './js/mobile/desempenho-mobile.js',
  './js/mobile/bikes-mobile.js',
  './js/mobile/profile-mobile.js',
  './js/mobile/rides-mobile.js',
  './js/mobile/more-mobile.js',
  './js/mobile/config-mobile.js',
  './js/mobile/boot.js',
  // #169: Chart.js auto-hospedado entra no SHELL. Custa ~196 KB no install,
  // uma vez, e em troca o gráfico funciona offline em tela NUNCA visitada —
  // que é o que o pré-cache opaco do CDN (EXTERNAL_ASSETS) não garantia.
  './js/lib/chart-4.4.0.umd.min.js',
  // #169 etapa 2: Leaflet auto-hospedado. As imagens entram porque o
  // leaflet.css as referencia por url(images/...) — sem elas o CSS pede um
  // arquivo que não existe assim que o mapa desenha o controle de camadas.
  './js/lib/leaflet-1.9.4/leaflet.js',
  './js/lib/leaflet-1.9.4/leaflet.css',
  './js/lib/leaflet-1.9.4/images/layers.png',
  './js/lib/leaflet-1.9.4/images/layers-2x.png',
  './js/lib/leaflet-1.9.4/images/marker-icon.png',
  // dados_usuario.txt entra como cache opcional — não falha install se faltar
];

/* ── O que o pré-cache REALMENTE busca (#229) ────────────────────────────
   O array acima lista os ARQUIVOS. O que as páginas pedem é outra coisa: o
   HTML carrega tudo com `?v=` (`./js/app.js?v=2.12.42`), e o handler de asset
   casa com `caches.match(req)` **sem** `ignoreSearch`. Pré-cachear a URL nua,
   portanto, guardava algo que nunca era servido.

   Medido na v2.12.41, com `tests/sw-offline.js`: 84 das 103 entradas (1.189 KB
   de 2.027 KB) eram inalcançáveis por construção. O app subia offline só
   porque o `fetch()` do SW era atendido pelo CACHE HTTP do navegador (o nginx
   serve js/css com `expires 7d; immutable`); isolado o cache HTTP, sobrava o
   HTML cru — sem CSS, sem JS, `APP_VERSION` null.

   ⚠️ `ignoreSearch: true` foi considerado e DESCARTADO: ele passaria a servir
   as cópias nuas, e as da borda estavam velhas (`version.js` em 2.12.24).

   ⚠️ Nem tudo leva `?v=`. Quem é pedido NU tem de ficar nu, ou volta a ser
   peso morto — agora do outro lado. São quatro famílias, e cada uma tem um
   requerente diferente do HTML:
     · a navegação (`./`, os três HTML) — o fallback offline casa por nome;
     · os ícones do manifest e o do push (`showNotification` pede nu);
     · as webfonts, pedidas pelo `url()` dentro do CSS;
     · as libs de `js/lib/`, que o `js/core/lazy-lib.js` injeta sem versão.

   `tests/shell-versionado.test.js` confere esta classificação contra os três
   HTML a cada CI — se um `?v=` novo aparecer no HTML, ou um sumir, o teste
   falha em vez de a entrada virar peso morto em silêncio. */
const SHELL_NU = new Set([
  './',
  './index.html',
  './mobile.html',
  './login.html',
  './robots.txt',
  './icons/icon-192.png',          // manifest + ícone do push (nu, no showNotification)
  './icons/icon-512.png',
  './icons/icon-192-maskable.png',
  './icons/icon-512-maskable.png',
  './css/fonts/archivo-variable.woff2',
  './css/fonts/bebas-neue-400.woff2',
  './css/webfonts/fa-solid-900.woff2',
  './css/webfonts/fa-brands-400.woff2',
  './js/lib/chart-4.4.0.umd.min.js',
  './js/lib/leaflet-1.9.4/leaflet.js',
  './js/lib/leaflet-1.9.4/leaflet.css',
  './js/lib/leaflet-1.9.4/images/layers.png',
  './js/lib/leaflet-1.9.4/images/layers-2x.png',
  './js/lib/leaflet-1.9.4/images/marker-icon.png',
]);

// Pedidos das DUAS formas: o HTML pede com `?v=`, os dois manifests listam a
// URL nua em `icons[].src`. Entra duas vezes — são 2 KB para não escolher.
const SHELL_AMBOS = [
  './icons/favicon.svg',
];

// `?v=` igual ao do HTML. O CACHE_VERSION é a fonte da verdade do SW; o `v` do
// prefixo sai fora porque o HTML escreve `?v=2.12.42`, não `?v=v2.12.42`.
const VERSAO_QS = '?v=' + CACHE_VERSION.replace(/^v/, '');

// É ISTO que o install busca — e é por esta lista que o `caches.match(req)` do
// handler passa a encontrar o que a página pediu.
const PRECACHE = [
  ...SHELL.map((u) => (SHELL_NU.has(u) ? u : u + VERSAO_QS)),
  ...SHELL_AMBOS,
];

// Não há mais terceiros vindo de CDN: Font Awesome saiu na #9, Chart.js e
// Leaflet na #169. O array EXTERNAL_ASSETS e o bloco que o consumia no install
// foram REMOVIDOS aqui, de propósito — o fetch era `no-cors` e devolvia
// resposta OPACA (status sempre 0), então um 404 do CDN era cacheado em
// silêncio como se fosse sucesso. Mecanismo sem usuário também é convite para
// alguém "só adicionar mais um CDN aqui", que é o hábito que isto corrigiu.

/* ── INSTALL: pré-cacheia o shell ───────────────────────────────────── */
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      // Shell crítico — PRECACHE, não SHELL: as URLs versionadas são as que a
      // página pede, e são elas que o handler consegue casar depois (#229).
      await cache.addAll(PRECACHE).catch(err => {
        console.warn('[SW] addAll partial failure:', err);
      });
      // Ativa SEMPRE a nova versão imediatamente (não espera o banner).
      // Combinado com clients.claim() no activate + reload no pwa.js, garante
      // que toda atualização publicada reflete na próxima carga, sem o usuário
      // ficar preso numa versão antiga em cache.
      await self.skipWaiting();
    })()
  );
});

/* ── ACTIVATE: limpa caches antigos ─────────────────────────────────── */
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then(keys =>
      Promise.all(
        // DATA_CACHE fica de fora: ele nao e versionado e sobrevive as releases.
        // Limpa os dois prefixos (veloce- e o legado treino-bike-) na transição.
        keys.filter(k => CACHE_PREFIXES.some(p => k.startsWith(p)) && k !== CACHE_NAME && k !== DATA_CACHE)
            .map(k => caches.delete(k))
      )
    )
      // Poda os downloads de /api/report/ que versoes anteriores cachearam no
      // DATA_CACHE (PDFs de MBs, sem valor offline). Como esse cache nao e
      // versionado, as entradas antigas ficariam para sempre e ainda poderiam
      // ser servidas como "novas" pelo fallback offline. Issue #132.
      .then(() => caches.open(DATA_CACHE).then(c =>
        c.keys().then(reqs => Promise.all(
          reqs.filter(r => new URL(r.url).pathname.startsWith('/api/report/'))
              .map(r => c.delete(r))
        ))
      ).catch(() => {}))
      .then(() => self.clients.claim())
  );
});

/* ── FETCH: estratégia — cache-first p/ shell, network-first p/ HTML ── */
self.addEventListener('fetch', (event) => {
  const req = event.request;

  // Só GET, e protocolo http(s)
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (!['http:', 'https:'].includes(url.protocol)) return;

  // /api/* — network-first com fallback ao cache (BUG-079). Online o
  // comportamento e IDENTICO ao de antes: a rede sempre vence, e o cache so
  // entra quando ela falha. Nao e stale-while-revalidate de proposito — servir
  // dado velho com rede disponivel mascararia a falta de guarda das views.
  if (url.pathname.startsWith('/api/')) {
    // /api/auth/* NUNCA e cacheado: um /auth/me cacheado faria um usuario
    // deslogado parecer logado. Vai direto pra rede, como sempre foi.
    if (url.pathname.startsWith('/api/auth/')) return;
    // Downloads binarios (PDF/PNG do relatorio) tambem nao: sao arquivos de
    // alguns MB, sem nenhum valor offline, e o DATA_CACHE nao tem versao (nunca
    // e invalidado por bump) — cada geracao ocupava quota para sempre. Pior: no
    // fallback offline o .catch abaixo serviria um PDF VELHO como se fosse
    // novo. Issue #132.
    if (url.pathname.startsWith('/api/report/')) return;
    event.respondWith(
      fetch(req)
        .then(async (resp) => {
          if (resp && resp.status === 200 && resp.type === 'basic') {
            const clone = resp.clone();
            caches.open(DATA_CACHE).then(c => c.put(req, clone));
            return resp;
          }
          // 5xx do CLIMA conta como falha e cai pro cache. O .catch abaixo so
          // dispara em erro de REDE, e em 01/12/2026 a queda do Open-Meteo
          // chegou como 502 do nosso proxy — um fetch bem-sucedido. O SW tinha
          // a previsao boa guardada e devolvia o 502 assim mesmo.
          //
          // Restrito a /api/weather/ de proposito: a regra geral comentada
          // acima (nao servir dado velho com rede disponivel) continua valendo
          // para todo o resto. Clima e a excecao defensavel porque a previsao e
          // de 16 DIAS — horas de idade quase nao mudam o conteudo, e o
          // servidor ja marca o payload com _stale/_ageMs para a tela avisar.
          if (resp && resp.status >= 500 && url.pathname.startsWith('/api/weather/')) {
            const cached = await caches.match(req, { cacheName: DATA_CACHE });
            if (cached) return cached;
          }
          return resp;
        })
        .catch(() => caches.match(req, { cacheName: DATA_CACHE }))
    );
    return;
  }

  // Cross-origin (CDNs como cdnjs, unpkg — fontes e ícones são self-hosted
  // desde a #9, não passam mais por aqui): deixa o navegador buscar
  // diretamente. Interceptar gera responses opacas que o navegador rejeita
  // para fontes (.woff2, .ttf) — causando ícones quebrados.
  if (url.origin !== self.location.origin) return;

  // Para HTML (navegação): network-first com fallback ao cache
  // (garante que sempre tenta pegar a versão mais nova primeiro)
  if (req.mode === 'navigate' || (req.headers.get('accept') || '').includes('text/html')) {
    event.respondWith(
      fetch(req)
        .then(resp => {
          // Atualiza cache em paralelo
          const respClone = resp.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, respClone));
          return resp;
        })
        // Fallback por variante: uma navegação a mobile.html offline não pode
        // cair no HTML desktop. A navegação a './' cai em index.html de
        // propósito — variant.js roda lá e redireciona se a preferência do
        // usuário for mobile (o SW não tem acesso ao localStorage).
        .catch(() => caches.match(req).then(c => c || caches.match(
          url.pathname.endsWith('/mobile.html') ? './mobile.html' : './index.html')))
    );
    return;
  }

  // Para outros assets (CSS/JS/PNG/font): cache-first
  event.respondWith(
    caches.match(req).then(cached => {
      if (cached) return cached;
      return fetch(req).then(resp => {
        // Cacheia respostas válidas dinamicamente
        if (resp && resp.status === 200 && resp.type !== 'opaque') {
          const respClone = resp.clone();
          caches.open(CACHE_NAME).then(c => c.put(req, respClone));
        }
        return resp;
      }).catch(() => cached);
    })
  );
});

/* ── MESSAGES: o cliente pede para ativar a nova versão ─────────────── */
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

/* ── PUSH: exibe a notificação do digest da véspera (#3 Nível B) ─────── */
self.addEventListener('push', (event) => {
  let data = {};
  try { data = event.data ? event.data.json() : {}; } catch (_) {}
  const title = data.title || 'Veloce';
  const options = {
    body: data.body || '',
    // tag colapsa pushes do mesmo assunto no mesmo dia (não empilha vários).
    tag: data.tag || 'veloce',
    icon: './icons/icon-192.png',
    badge: './icons/icon-192.png',
    // url viaja no `data` da notificação para o notificationclick abrir.
    data: { url: data.url || './' },
  };
  event.waitUntil(self.registration.showNotification(title, options));
});

/* ── NOTIFICATIONCLICK: abre/foca o app na seção pedida ─────────────── */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = (event.notification.data && event.notification.data.url) || './';
  event.waitUntil((async () => {
    const wins = await clients.matchAll({ type: 'window', includeUncontrolled: true });
    const doApp = wins.filter(c => c.url && c.url.startsWith(self.location.origin));
    if (doApp.length) {
      // Manda TODAS as janelas do app navegarem (só o cliente conhece a
      // variante desktop/mobile — o SW não lê storage) e foca a primeira.
      const hash = url.includes('#') ? '#' + url.split('#')[1] : '';
      for (const c of doApp) {
        if (hash) c.postMessage({ type: 'PUSH_NAVIGATE', hash });
      }
      await doApp[0].focus();
      return;
    }
    // Sem janela aberta: abre a raiz com o hash; variant.js preserva o hash e
    // resolve desktop/mobile.
    await clients.openWindow(url);
  })());
});
