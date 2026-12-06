/* ═══════════════════════════════════════════════════════════════════════
   SW-OFFLINE — quem, de verdade, sustenta o app offline?

   Medidor da #229. A issue supunha que o SHELL do service worker não serve
   nada do que as páginas pedem, porque o SHELL guarda URLs NUAS (`./js/app.js`)
   e o HTML pede VERSIONADAS (`./js/app.js?v=2.12.41`) — e o fetch handler casa
   com `caches.match(req)` SEM `ignoreSearch`.

   A medição confirmou o mecanismo e derrubou a conclusão: offline o app subia.
   Quem o sustentava era o CACHE HTTP do navegador (o nginx serve js/css com
   `expires 7d; immutable`), que satisfaz o `fetch()` do SW no miss — e o `put`
   dinâmico do handler então consertava o Cache Storage, asset por asset.
   Isolado o cache HTTP, sobrava só o HTML: sem CSS, sem JS, APP_VERSION null.

   Na v2.12.42 o pré-cache passou a ser versionado (`PRECACHE` em
   service-worker.js), e a fase 3 daqui é a prova de que o conserto está em pé:
   com o cache HTTP limpo, a página tem de subir inteira pelo SHELL.

   ⚠️ Duas armadilhas que este script carrega consertadas, porque custaram
      achados falsos antes:

   1. Navegar e dormir NÃO basta. Numa execução o `Page.navigate` não pegou e
      tudo rodou em `about:blank`, onde `caches` não existe — e o script
      relatou "0 entradas no SHELL" como se fosse descoberta. Por isso
      `irPara()` CONFERE `location.origin` antes de qualquer medida.

   2. As fases 2 e 3 exigem PERFIS SEPARADOS. Numa primeira versão a visita
      offline da fase 2 populou as URLs versionadas (103 → 107 entradas) ANTES
      de o cache HTTP ser limpo — então a fase 3 não testava o SHELL sozinho.
      Cada fase chama `launch()`, que cria `--user-data-dir` novo.

   ⚠️ Limite do método: sem credencial, `/index.html` redireciona para o login,
      então a página medida é a de login. O mecanismo de casamento de URL e o
      SHELL são os mesmos; a tela autenticada NÃO está medida aqui.

   Uso:
     TB_CHROME=/usr/bin/google-chrome-stable TB_BASE=https://veloce.arkhamcloud.net \
       node tests/sw-offline.js [--exigir-shell]

   Por padrão sai 0 quando a medição roda (é medição, não asserção). Com
   `--exigir-shell` vira guarda de regressão do conserto da #229: sai 1
   enquanto o SHELL sozinho não sustentar a página — que é o estado de hoje.
═══════════════════════════════════════════════════════════════════════ */
const fs = require('fs');
const path = require('path');
const { launch, CDP, sleep } = require('./cdp.js');
const { BASE } = require('./config.js');
const { lerShell, semQuery, RAIZ } = require('./shell-sw.js');
const EXIGIR = process.argv.includes('--exigir-shell');
const log = (...a) => console.log(...a);
const inventario = `caches.keys().then(async ks => { const o = {}; for (const k of ks) {
    const u = (await (await caches.open(k)).keys()).map(x => x.url);
    o[k] = { total: u.length, versionadas: u.filter(x => x.includes('?v=')).length };
  } return o; })`;

/* Runtime.evaluate tolerante a navegação: sem cookie, o index.html redireciona
   para o login NO MEIO da avaliação, e o CDP responde "Inspected target
   navigated or closed". Isso é o fluxo normal do app, não falha. */
async function ev(cdp, sid, expr, tentativas = 6) {
  for (let i = 0; i < tentativas; i++) {
    try {
      const r = await cdp.send('Runtime.evaluate', {
        expression: `(async () => { try { return JSON.stringify(await (${expr})); }`
          + ` catch (e) { return JSON.stringify({ erro: String(e) }); } })()`,
        awaitPromise: true, returnByValue: true }, sid);
      return JSON.parse(r.result.value);
    } catch (e) {
      if (!/navigated|closed|detached/i.test(e.message) || i === tentativas - 1) throw e;
      await sleep(1000);
    }
  }
}

/* Uma sessão de página instrumentada, com o target do service worker anexado.
   A emulação offline do CDP é POR SESSÃO: aplicada só à página, o SW continua
   buscando pela rede e o "offline" é mentira. Daí o Target.setAutoAttach no
   nível do browser, para alcançar a sessão do service_worker também. */
async function abrir(porta) {
  const b = await launch(porta);
  const cdp = new CDP(b.ws); await cdp.ready();
  const sws = new Set();
  cdp.on((m) => {
    if (m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'service_worker'
        && m.params.targetInfo.url.includes(new URL(BASE).host)) sws.add(m.params.sessionId);
  });
  await cdp.send('Target.setAutoAttach',
    { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  const { targetId } = await cdp.send('Target.createTarget', { url: 'about:blank' });
  const { sessionId: sid } = await cdp.send('Target.attachToTarget', { targetId, flatten: true });
  for (const d of ['Page', 'Runtime', 'Network']) await cdp.send(d + '.enable', {}, sid);

  const reqs = new Map(); const servidas = []; const falhas = [];
  cdp.on((m) => {
    if (m.sessionId !== sid) return;
    if (m.method === 'Network.requestWillBeSent') reqs.set(m.params.requestId, m.params.request.url);
    if (m.method === 'Network.responseReceived') servidas.push({
      url: reqs.get(m.params.requestId) || '?',
      sw: !!m.params.response.fromServiceWorker, disco: !!m.params.response.fromDiskCache });
    if (m.method === 'Network.loadingFailed') falhas.push({
      url: reqs.get(m.params.requestId) || '?', erro: m.params.errorText });
  });

  const api = {
    cdp, sid, servidas, falhas, fechar() { cdp.close(); b.proc.kill(); },
    zerar() { servidas.length = 0; falhas.length = 0; reqs.clear(); },
    ev: (expr) => ev(cdp, sid, expr),
    async irPara(url) {
      for (let t = 0; t < 3; t++) {
        await cdp.send('Page.navigate', { url }, sid);
        for (let i = 0; i < 30; i++) {
          await sleep(400);
          const r = await ev(cdp, sid, 'Promise.resolve({ o: location.origin, p: location.pathname })');
          if (r && r.o === BASE) return r;          // origem CONFERIDA (armadilha 1)
        }
      }
      throw new Error('não navegou: ' + url);
    },
    async offline(on) {
      const p = { offline: on, latency: 0, downloadThroughput: 0, uploadThroughput: 0 };
      await cdp.send('Network.emulateNetworkConditions', p, sid);
      for (const s of sws) {
        try {
          await cdp.send('Network.enable', {}, s);
          await cdp.send('Network.emulateNetworkConditions', p, s);
        } catch (_) { /* o SW pode ainda não ter subido; a próxima fase repete */ }
      }
    },
    async limparCacheHTTP() {
      await cdp.send('Network.clearBrowserCache', {}, sid);
      for (const s of sws) { try { await cdp.send('Network.clearBrowserCache', {}, s); } catch (_) {} }
    },
    /* O install não tem evento de "acabou": espera o total de entradas ficar
       estável por três leituras em vez de dormir um número inventado.
       ⚠️ ZERO não conta como estável. A primeira versão disto saía com 0
       entradas quando o SW ainda não havia registrado — três leituras de 0 em
       sequência pareciam "instalado e vazio", e a fase 3 media um perfil sem
       cache nenhum, produzindo a página de dinossauro como se fosse achado. */
    async esperarInstall() {
      let antes = -1, estavel = 0;
      for (let i = 0; i < 80 && estavel < 3; i++) {
        await sleep(500);
        const n = await ev(cdp, sid, 'caches.keys().then(async ks => { let t = 0;'
          + ' for (const k of ks) t += (await (await caches.open(k)).keys()).length; return t; })');
        if (typeof n !== 'number' || n === 0) { estavel = 0; antes = n; continue; }
        if (n === antes) estavel++; else { estavel = 0; antes = n; }
      }
      if (!antes) throw new Error('o service worker não instalou nada neste perfil'
        + ' — medir daqui em diante não diz nada sobre o SHELL');
      return antes;
    },
    async veredito() {
      return ev(cdp, sid, `Promise.resolve({
        titulo: document.title,
        htmlVeio: document.documentElement.outerHTML.length > 500,
        APP_VERSION: typeof window.APP_VERSION === 'undefined' ? null : window.APP_VERSION,
        form: !!document.querySelector('form'),
        texto: (document.body && document.body.innerText || '').trim().replace(/\\s+/g, ' ').slice(0, 90),
      })`);
    },
  };
  return api;
}

function relatar(s) {
  log('  quem serviu cada asset:');
  s.servidas.filter((x) => /\.(js|css|html)(\?|$)/.test(x.url))
    .forEach((x) => log(`    ${x.url.replace(BASE, '')} → sw=${x.sw} disco=${x.disco}`));
  log(`  falhas (${s.falhas.length}):`);
  s.falhas.forEach((f) => log(`    ${f.url.replace(BASE, '')} — ${f.erro}`
    + (/\/api\/|\/cdn-cgi\//.test(f.url) ? '   [esperada offline, não é asset de SHELL]' : '')));
}

/* ── FASE 0 — estática: o pré-cache busca o que a página pede? ─────────
   Era aqui que o defeito da #229 aparecia em aritmética: 84 das 103 entradas
   (1.189 KB de 2.027 KB) eram pedidas com `?v=` e pré-cacheadas nuas, logo
   inalcançáveis pelo `caches.match(req)` do handler. Não precisa de browser
   nem de rede — é o `service-worker.js` cruzado com os três HTML.

   O guarda de CI que impede a volta disso é `tests/shell-versionado.test.js`;
   esta fase fica porque é o número que a #229 discute, e porque ela mede o
   MESMO fato pelo caminho de fora. */
function quantificarShell() {
  const sw = lerShell();
  const pedidasComV = new Set();
  for (const h of ['index.html', 'login.html', 'mobile.html']) {
    const html = fs.readFileSync(path.join(RAIZ, h), 'utf8');
    for (const m of html.matchAll(/(?:src|href)="\.?\/?([^"?]+)\?v=/g)) pedidasComV.add(m[1]);
  }
  const noPrecache = new Set(sw.precache.map((u) => u.replace(/^\.\//, '')));
  const mortas = sw.arquivos.map((u) => u.replace(/^\.\//, ''))
    .filter((rel) => pedidasComV.has(rel) && !noPrecache.has(rel + '?v=' + sw.versao));
  const peso = (lista) => lista.reduce((t, u) => {
    try { return t + fs.statSync(path.join(RAIZ, semQuery(u))).size; } catch (_) { return t; }
  }, 0);

  log('\n== 0. estático: o pré-cache busca o que a página pede? ==');
  log(`  arquivos no SHELL: ${sw.arquivos.length}  |  URLs no pré-cache: ${sw.precache.length}`
    + `  (versionadas: ${sw.precache.filter((u) => u.includes('?v=')).length})`);
  log(`  pedidas com ?v= e pré-cacheadas de outra forma: ${mortas.length}`
    + (mortas.length ? `  → ${Math.round(peso(mortas) / 1024)} KB inalcançáveis` : '  (nenhuma)'));
  log(`  peso do pré-cache: ${Math.round(peso(sw.precache) / 1024)} KB`);
  return { shell: sw.arquivos.length, mortas: mortas.length };
}

(async () => {
  const estatico = quantificarShell();

  log('\n== 1+2. perfil novo: install e offline COM o cache HTTP intacto ==');
  const a = await abrir(9411);
  try {
    log('  onde parou: ' + JSON.stringify(await a.irPara(`${BASE}/index.html`)));
    log(`  SHELL em cache: ${await a.esperarInstall()} entradas`);
    log('  inventário: ' + JSON.stringify(await a.ev(inventario)));
    await a.offline(true);
    a.zerar();
    await a.cdp.send('Page.navigate', { url: `${BASE}/login.html` }, a.sid);
    await sleep(9000);
    log('  VEREDITO: ' + JSON.stringify(await a.veredito()));
    relatar(a);
    log('  inventário depois (o put dinâmico do handler): ' + JSON.stringify(await a.ev(inventario)));
  } finally { a.fechar(); }

  log('\n== 3. perfil NOVO: install → limpa cache HTTP → offline (SHELL sozinho) ==');
  const c = await abrir(9412);
  let veredito;
  try {
    log('  onde parou: ' + JSON.stringify(await c.irPara(`${BASE}/index.html`)));
    log(`  SHELL em cache: ${await c.esperarInstall()} entradas`);
    await c.limparCacheHTTP();
    log('  Cache Storage intacto: ' + JSON.stringify(await c.ev(inventario)));
    await c.offline(true);
    c.zerar();
    await c.cdp.send('Page.navigate', { url: `${BASE}/login.html` }, c.sid);
    await sleep(9000);
    veredito = await c.veredito();
    log('  VEREDITO: ' + JSON.stringify(veredito, null, 2));
    relatar(c);
  } finally { c.fechar(); }

  /* O que conta como falha aqui é asset de SHELL. `/api/auth/me` falhar
     offline é o comportamento CORRETO e deliberado — o handler nunca cacheia
     `/api/auth/*`, porque um `/auth/me` em cache faria um usuário deslogado
     parecer logado. O `/cdn-cgi/speculation` é da borda, não do app. Contar
     esses dois reprovava o conserto da #229 com a página funcionando inteira
     na tela, que é o veredito errado pelo motivo mais bobo. */
  const falhasDeShell = c.falhas.filter((f) => !/\/api\/|\/cdn-cgi\//.test(f.url));
  const shellSustenta = !!veredito && veredito.APP_VERSION !== null && falhasDeShell.length === 0;
  log('\n== conclusão ==');
  log(`  entradas pedidas com ?v= e inalcançáveis no pré-cache: ${estatico.mortas}`
    + ` (de ${estatico.shell} no SHELL)`);
  log(`  o SHELL sozinho sustenta a página offline: ${shellSustenta ? 'SIM' : 'NÃO'}`);
  if (!shellSustenta) {
    log('  → o offline está dependendo do cache HTTP do navegador (nginx: expires 7d,');
    log('    immutable), não do SHELL. Sem ele e sem rede, sobra o HTML cru. É a #229.');
  } else {
    log('  → o pré-cache versionado (#229, v2.12.42) está em pé: o SW serve os assets');
    log('    que a página pede, sem rede e sem cache HTTP.');
  }
  if (EXIGIR && !shellSustenta) {
    log('\nFAIL — --exigir-shell: o conserto da #229 não está em pé');
    process.exit(1);
  }
  log('\nmedição concluída');
})().catch((e) => { console.error('ERRO:', e.message || e); process.exit(2); });
