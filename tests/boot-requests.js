/* ═══════════════════════════════════════════════════════════════════════
   ORÇAMENTO DE REQUISIÇÕES DO BOOT (#217)

   A v2.12.32 levou o boot do desktop de 39 para 13 requisições `/api/*` e
   tirou Chart.js + Leaflet (340 KB) do caminho crítico. **Nada impedia de
   voltar.** A regressão é de uma linha e silenciosa: basta alguém acrescentar
   um `await Secao.load()` no `boot()` de js/app.js "para a tela já estar
   pronta" — foi exatamente assim que as 22 requisições de seção não-visitada
   chegaram lá.

   O medidor que produziu aquele número existia só como script de rascunho.
   Medição que não está no repositório não protege nada; por isso este arquivo.

   O que ele trava:
     1. TETO de requisições `/api/*` no boot com a rota em `#/inicio`;
     2. Chart.js e Leaflet AUSENTES no boot (a carga tardia da v2.12.32);
     3. reentrada em seção NÃO repete rede (o cache de js/core/data-cache.js).

   E o que ele só RELATA, sem afirmar: o custo por seção. Esses números mudam
   a cada onda de otimização (#212, #213, #214, #216), e um teto ali viraria
   manutenção sem ganho — mas a lista impressa é o que mostra para onde o custo
   foi, que é a leitura honesta do "boot caiu 67%".

   Uso:
     node tests/boot-requests.js
     TB_TETO_BOOT=15 node tests/boot-requests.js     # afrouxa o teto

   Não termina em `.test.js` de propósito: depende de Chromium e fica junto do
   tests/shell-publico.js e do tests/simbolos.js, fora do `npm test` da CI.
═══════════════════════════════════════════════════════════════════════ */
'use strict';
const http = require('http');
const fs   = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const { chromium } = require(require.resolve('playwright', { paths: [path.join(RAIZ, 'server')] }));

/* Teto do boot. Histórico: 39 antes da v2.12.32, 13 depois dela, **9** desde a
   v2.12.35 (#216 — as coleções `weights` e `routes` saíram do caminho crítico e
   o `renderAll` deixou de pintar quatro seções escondidas no boot). O teste
   falha ACIMA do teto, e quem baixar o número de verdade baixa o teto junto —
   mesmo contrato do SHELL em tests/shell-publico.js. */
const TETO_BOOT = Number(process.env.TB_TETO_BOOT || 9);
const PORTA = Number(process.env.TB_PORTA || 8141);

const MIME = {
  '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.woff2': 'font/woff2', '.ico': 'image/x-icon', '.webmanifest': 'application/manifest+json',
};

function servidor() {
  return http.createServer((req, res) => {
    const rel = decodeURIComponent(req.url.split('?')[0].split('#')[0]);
    const abs = path.join(RAIZ, rel === '/' ? 'index.html' : rel);
    if (!abs.startsWith(RAIZ) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404); return res.end();
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(abs)] || 'application/octet-stream' });
    fs.createReadStream(abs).pipe(res);
  });
}

/* ── Stub da API ───────────────────────────────────────────────────────
   Dado suficiente para as telas montarem de verdade: tela que cai no estado
   vazio não dispara as chamadas derivadas, e o medidor contaria menos do que
   a realidade. Foi o que aconteceu na validação da v2.12.32, em que um stub
   com `items: []` fez um gráfico "desaparecer" sem haver regressão. */
const POLY = '_p~iF~ps|U_ulLnnqC_mqNvxq`@';
const iso = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10); };

const ATIV = Array.from({ length: 40 }, (_, i) => ({
  id: 20000 + i, data: iso(i * 3), inicio: iso(i * 3) + 'T07:00:00',
  distanciaKm: 35 + (i % 5) * 6, tempoMovS: 4200 + (i % 4) * 600, elevacaoM: 300,
  fcMedia: 138, fcMax: 172, calorias: 900, fonte: 'garmin', tipo: 'road_biking',
  velMediaKmh: 28.4, polyline: POLY,
}));
const SAUDE = Array.from({ length: 60 }, (_, i) => ({
  data: iso(i), passos: 6000, fc_repouso: 54, sono_total_s: 25200, sono_deep_s: 4000,
  sono_light_s: 18000, sono_rem_s: 3200, stress_avg: 30, body_battery_max: 80,
  body_battery_drain: 60, hrv_noite_avg: 42, hrv_semanal_avg: 45, hrv_status: 'BALANCED',
}));

function rotas(ctx, registro) {
  return ctx.route('**/api/**', (rota) => {
    const u = new URL(rota.request().url());
    registro.push(u.pathname + (u.search || ''));
    const json = (b) => rota.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(b) });
    const p = u.pathname;
    if (p.includes('/auth/me'))                   return json({ user: 'medidor' });
    if (p.includes('/profile'))                   return json({ nome: 'Medidor', peso: 80, altura: 180, dataNascimento: '1985-01-01', fcMax: 185 });
    if (p.includes('/weights'))                   return json([{ data: iso(5), peso: 80 }, { data: iso(40), peso: 83 }]);
    if (p.includes('/activities/unified'))        return json({ items: ATIV });
    if (p.includes('/activities/latest'))         return json({ ...ATIV[0], polyline: POLY });
    if (p.endsWith('/polyline'))                  return json({ polyline: POLY });
    if (p.endsWith('/hr-zones'))                  return json({ zones: [20, 600, 1800, 900, 120] });
    // Lote da #212: sem este stub o card das últimas 5 recebe `[]`, não pinta
    // mapa nem rosca, e o medidor conta MENOS requisições do que a realidade.
    if (p.endsWith('/garmin/activities/details')) {
      const ids = String(u.searchParams.get('ids') || '').split(',').filter(Boolean);
      return json({ items: ids.map((id) => ({ id: Number(id), polyline: POLY, zones: [20, 600, 1800, 900, 120], cached: true })) });
    }
    if (p.includes('/garmin/health'))             return json(SAUDE);
    if (p.includes('/garmin/zone-distribution'))  return json({ dias: 30, atividades: 9, totalSegundos: 57858, segundosPorZona: [20, 3599, 7199, 43200, 3420] });
    if (p.includes('/garmin/calorias-mensal'))    return json({ meses: 12, items: [{ mes: iso(0).slice(0, 7), atividades: 4, kcal: 3200, segundos: 18000, kcalPorHora: 640 }] });
    if (p.includes('/garmin/fitness-scores'))     return json([{ data: iso(1), vo2max: 47, hill_score: 60, endurance_score: 5800 }]);
    if (p.includes('/garmin/vo2max'))             return json({ valor: 47, data: iso(1) });
    if (p.includes('/garmin/training-readiness')) return json([{ data: iso(0), score: 72, level: 'READY' }]);
    if (p.includes('/weather'))                   return json({ time: [], weathercode: [] });
    return json([]);
  });
}

const out = { pass: [], fail: [] };
function ok(nome, cond, detalhe = '') {
  (cond ? out.pass : out.fail).push(nome);
  console.log(`  ${cond ? 'ok  ' : 'FAIL'}  ${nome}${detalhe ? ` — ${detalhe}` : ''}`);
}

(async () => {
  const srv = servidor();
  await new Promise((r) => srv.listen(PORTA, '127.0.0.1', r));
  const browser = await chromium.launch();
  const ctx = await browser.newContext({
    // Obrigatório: o service worker intercepta o fetch ANTES do page.route, e
    // as chamadas /api/* cairiam no servidor estático como 404.
    serviceWorkers: 'block',
    viewport: { width: 1400, height: 950 },
  });
  const api = [];
  await rotas(ctx, api);
  const erros = [];
  const page = await ctx.newPage();
  page.on('pageerror', (e) => erros.push(e.message));

  await page.goto(`http://127.0.0.1:${PORTA}/index.html#/inicio`, { waitUntil: 'load' });
  await page.waitForTimeout(3500);

  const noBoot = [...api];
  console.log(`\n── BOOT em #/inicio ──`);
  ok(`boot faz no máximo ${TETO_BOOT} requisições /api/* (fez ${noBoot.length})`,
     noBoot.length <= TETO_BOOT,
     noBoot.length > TETO_BOOT ? `acima do teto:\n      ${noBoot.join('\n      ')}` : '');

  const libs = await page.evaluate(() => ({ chart: !!window.Chart, leaflet: !!window.L }));
  ok('Chart.js NÃO é carregado no boot (carga tardia da v2.12.32)', libs.chart === false);
  ok('Leaflet NÃO é carregado no boot (carga tardia da v2.12.32)', libs.leaflet === false);

  /* Reentrada: o cache de seção (js/core/data-cache.js) tem de cortar a rede
     na segunda visita. Sem isto, voltar para uma seção custava a carga inteira
     de novo — o defeito que a BUG-073/074 corrigiu no mobile e que o desktop
     carregou até a v2.12.32. */
  const ir = async (h, ms = 3000) => {
    await page.evaluate((x) => { window.location.hash = x; }, h);
    await page.waitForTimeout(ms);
  };
  await ir('#/insights');
  const depois1 = api.length;
  await ir('#/inicio', 1200);
  await ir('#/insights');
  const reentrada = api.length - depois1;
  ok('reentrar em Insights dentro do TTL não repete nenhuma requisição',
     reentrada === 0, reentrada ? `repetiu ${reentrada}` : '');

  /* ── Relatório por seção (sem asserção) ─────────────────────────────
     Estes números MUDAM a cada onda de otimização; o valor aqui é mostrar
     para onde o custo do boot foi, não congelá-lo. */
  console.log('\n── custo por seção (relatório, sem teto) ──');
  let marca = api.length;
  for (const [nome, hash] of [['Atividades', '#/atividades'], ['Perfil', '#/perfil'],
                              ['Desempenho', '#/proximo-treino'], ['Treino IA', '#/treino-ia'],
                              ['Passeios', '#/passeios'], ['Rotas', '#/rotas'],
                              ['Ferramentas', '#/ferramentas'], ['Conexões', '#/conexoes'],
                              ['Bike', '#/bikes']]) {
    await ir(hash);
    const novas = api.slice(marca); marca = api.length;
    const fam = {};
    novas.forEach((u) => {
      const k = u.replace(/\/\d+\//, '/<id>/');
      fam[k] = (fam[k] || 0) + 1;
    });
    const dups = Object.entries(fam).filter(([, n]) => n > 1).map(([u, n]) => `${n}× ${u}`);
    console.log(`  ${nome.padEnd(12)} ${String(novas.length).padStart(2)} req`
      + (dups.length ? `   ⚠️ ${dups.join(' · ')}` : ''));
  }

  if (erros.length) {
    console.log('');
    ok('nenhum erro de página durante a navegação', false, [...new Set(erros)].slice(0, 5).join(' | '));
  } else {
    ok('nenhum erro de página durante a navegação', true);
  }

  console.log(`\n  ${out.pass.length} pass, ${out.fail.length} fail  ·  total da sessão: ${api.length} requisições`);
  console.log(out.fail.length
    ? 'FAIL — orçamento de requisições estourado ou carga tardia perdida'
    : 'PASS — orçamento do boot respeitado');
  await browser.close();
  srv.close();
  process.exit(out.fail.length ? 1 : 0);
})().catch((e) => { console.error('ERRO:', e.message); process.exit(2); });
