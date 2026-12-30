/* ═══════════════════════════════════════════════════════════════════════
   HOME + HISTÓRICO MOBILE — suíte de navegador (v2.12.127/128).

   Roda o app de verdade num Chromium contra o Fastify real, sobre SQLite
   temporário (tests/browser-setup.js). Cobre o que a suíte de `node --test`
   NÃO alcança: contagem de cartões desenhados, valores e deltas renderizados,
   as cores que o Chart.js recebe, e a geometria — se o texto cabe na célula e
   se a página ganhou scroll horizontal.

   ─── Por que existe ───────────────────────────────────────────────────

   As três mudanças da v2.12.127 foram provadas à mão, num Chromium dirigido
   para a ocasião e jogado fora depois. As guardas estáticas que ficaram
   (`historico-mobile-paridade`, `home-mobile-recentes`) afirmam o que o CÓDIGO
   diz, não o que a tela faz: elas passariam com um CSS que esconde o card, com
   um valor `NaN` em toda célula, ou com o texto transbordando. A verificação
   que de fato respondeu "está certo?" não tinha dono — este arquivo é o dono.

   ⚠️ O caso da geometria é o motivo mais concreto. O card semanal ganhou seis
   células em duas colunas num viewport de 390 px, e três delas carregam a
   unidade junto do número ("25,2 km/h", "2.850 kcal"). Nenhum teste estático
   pode dizer se isso cabe; só a caixa medida no navegador diz.

   Uso:  node tests/browser-historico-mobile.js
   (local e no job `browser` do CI, que instala o Chromium; o `npm test`
   comum não roda isto — ver o cabeçalho de tests/browser-setup.js)
═══════════════════════════════════════════════════════════════════════ */
'use strict';
const { abrirApp, fechar, placar } = require('./browser-setup.js');

process.env.TZ = process.env.TZ || 'America/Sao_Paulo';

const p2 = (n) => String(n).padStart(2, '0');

/* Domingo 00:00 desta semana — a MESMA origem que `ActivityStats.weekBuckets`
   usa. Derivar daqui (em vez de cravar datas) é o que mantém a suíte válida em
   qualquer dia da semana em que ela rodar. */
const domingo = (() => {
  const d = new Date(); d.setHours(0, 0, 0, 0); d.setDate(d.getDate() - d.getDay()); return d;
})();
const diaISO = (off) => {
  const d = new Date(domingo); d.setDate(d.getDate() + off);
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
};

/* Dado semeado com números ESCOLHIDOS, não aleatórios: a semana corrente soma
   116,1 km em 3 pedaladas contra 59,9 km em 2 na passada, o que dá delta
   positivo em todas as seis métricas e exercita o `weekDelta` com base > 0. */
const SEMANA_ATUAL = [
  [0, 'Volta no parque',    32.4, 4200, 210,  760],
  [2, 'Subida da serra',    58.1, 9100, 940, 1480],
  [4, 'Treino intervalado', 25.6, 3300, 120,  610],
];
const SEMANA_PASSADA = [
  [-6, 'Pedal de domingo', 41.2, 6000, 380, 980],
  [-2, 'Saída curta',      18.7, 2600,  90, 440],
];

function semear(db) {
  const ins = db.prepare(`INSERT INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, distancia_m, tempo_mov_s,
     elevacao_m, fc_media, velocidade_avg, calorias)
    VALUES (?,?,?,?,?,?,?,?,?,?,?)`);
  let id = 1;
  const add = (data, nome, km, segs, elev, kcal) => ins.run(
    id++, nome, 'road_biking', data, `${data}T08:00:00`,
    km * 1000, segs, elev, 142, (km * 1000) / segs, kcal);

  for (const [off, nome, km, s, e, k] of [...SEMANA_ATUAL, ...SEMANA_PASSADA]) add(diaISO(off), nome, km, s, e, k);

  // Um pedal por mês do ano corrente: o volume mensal precisa das 12 barras
  // para que o recuo das NÃO escolhidas seja observável.
  const ano = new Date().getFullYear();
  for (let m = 1; m <= 12; m++) add(`${ano}-${p2(m)}-10`, `Pedal de ${m}`, 60 + m * 7, 7200, 300 + m * 20, 1200);
}

(async () => {
  const p = placar();
  const ctx = await abrirApp({ mobile: true, semear });
  const { pg } = ctx;
  await pg.waitForTimeout(1500);

  // ── HOME ────────────────────────────────────────────────────────
  console.log('\n== Home · "Últimas atividades" ==');
  await pg.evaluate(() => window.MRouter.navigate('inicio'));
  await pg.waitForSelector('#m-home-recent .m-act', { timeout: 15000 });
  await pg.waitForTimeout(600);

  const home = await pg.evaluate(() => ({
    cartoes: document.querySelectorAll('#m-home-recent .m-act').length,
    verTudo: !!document.getElementById('m-home-vertudo'),
    botoesNaSecao: [...document.querySelectorAll('#m-view-inicio .m-section-head button')].length,
    titulos: [...document.querySelectorAll('#m-home-recent .m-act-title')].map((e) => e.textContent.trim()),
  }));

  // 5 e não "pelo menos 5": o banco tem 17 atividades, então um `slice` que
  // suma desenharia TODAS — e "≥ 5" não veria a diferença.
  p.ok('desenha exatamente 5 cartões', home.cartoes === 5, String(home.cartoes));
  p.ok('o botão "Ver tudo" não existe mais', home.verTudo === false);
  p.ok('nenhum botão sobrou no cabeçalho da seção', home.botoesNaSecao === 0);
  p.ok('são as 5 MAIS RECENTES, em ordem',
       home.titulos[0] === 'Treino intervalado' && home.titulos[4] === 'Pedal de domingo',
       home.titulos.join(' | '));

  // ── HISTÓRICO · card semanal ────────────────────────────────────
  console.log('\n== Histórico · "Esta semana vs. semana passada" ==');

  /* Envolve o stub de Chart ANTES de entrar na tela: o browser-setup bloqueia
     o Chart.js real, então a decisão de cor só é observável no config que o
     construtor recebe. Sem isto não há como afirmar nada sobre as barras. */
  await pg.evaluate(() => {
    const orig = window.Chart;
    window.Chart = function (el, cfg) {
      try {
        const ds = cfg && cfg.data && cfg.data.datasets && cfg.data.datasets[0];
        if (ds && Array.isArray(ds.backgroundColor)) window.__coresBarra = ds.backgroundColor;
      } catch (_) {}
      return orig.apply(this, arguments);
    };
    Object.assign(window.Chart, orig);
  });

  await pg.evaluate(() => window.MRouter.navigate('atividades'));
  await pg.waitForSelector('#m-act-week .m-weekstat', { timeout: 15000 });
  await pg.waitForTimeout(600);

  const hist = await pg.evaluate(() => ({
    temLast: !!document.getElementById('m-act-last'),
    rotulo: document.querySelector('#m-act-week .m-eyebrow')?.textContent.trim(),
    stats: [...document.querySelectorAll('#m-act-week .m-weekstat')].map((e) => ({
      val: e.querySelector('.m-weekstat-val')?.textContent.trim(),
      lab: e.querySelector('.m-weekstat-label')?.textContent.trim(),
      delta: e.querySelector('.m-weekstat-delta')?.textContent.trim(),
      cls: e.querySelector('.m-weekstat-delta')?.className || '',
    })),
    // Geometria: valor mais largo que a caixa = texto cortado ou quebrado.
    geo: [...document.querySelectorAll('#m-act-week .m-weekstat-val')].map((v) => ({
      scroll: v.scrollWidth, client: v.clientWidth })),
    docScroll: document.documentElement.scrollWidth,
    docClient: document.documentElement.clientWidth,
  }));

  p.ok('o card da "última atividade" não existe mais', hist.temLast === false);
  p.ok('o rótulo é "Esta semana vs. semana passada"',
       hist.rotulo === 'Esta semana vs. semana passada', String(hist.rotulo));
  p.ok('são 6 métricas, na ordem do desktop',
       hist.stats.map((s) => s.lab).join(',') === 'km,tempo,elevação,pedaladas,vel. média,calorias',
       hist.stats.map((s) => s.lab).join(','));

  const porLab = Object.fromEntries(hist.stats.map((s) => [s.lab, s]));
  // 32,4 + 58,1 + 25,6 = 116,1 — a soma do dado semeado, não um número qualquer.
  p.ok('km traz a soma da semana corrente', porLab['km'].val === '116,1', porLab['km'].val);
  p.ok('elevação carrega a unidade no valor', /^1270\s*m$/.test(porLab['elevação'].val), porLab['elevação'].val);
  p.ok('vel. média carrega km/h no valor', /km\/h$/.test(porLab['vel. média'].val), porLab['vel. média'].val);
  p.ok('calorias carrega kcal no valor', /kcal$/.test(porLab['calorias'].val), porLab['calorias'].val);
  p.ok('pedaladas é contagem pura, sem unidade', porLab['pedaladas'].val === '3', porLab['pedaladas'].val);

  // O delta tem de trazer o valor ABSOLUTO da semana passada (v2.12.41): sem
  // ele, "▲ 94%" não diz de onde você veio.
  p.ok('o delta de km mostra percentual E o valor anterior',
       /▲/.test(porLab['km'].delta) && /·\s*59,9/.test(porLab['km'].delta), porLab['km'].delta);
  p.ok('o delta ganhou a classe de cor "up"', /\bup\b/.test(porLab['km'].cls), porLab['km'].cls);

  p.ok('nenhuma das 6 células transborda',
       hist.geo.every((g) => g.scroll <= g.client),
       JSON.stringify(hist.geo.filter((g) => g.scroll > g.client)));
  p.ok('a página não ganhou scroll horizontal em 390px',
       hist.docScroll === hist.docClient, `${hist.docScroll} vs ${hist.docClient}`);

  // ── HISTÓRICO · cores do volume mensal ──────────────────────────
  console.log('\n== Histórico · volume mensal (peso visual, ADR 0006) ==');
  const cores = () => pg.evaluate(() => window.__coresBarra || []);
  const alpha = (c) => Number(/,\s*([\d.]+)\)$/.exec(c)?.[1]);

  const semMes = await cores();
  p.ok('12 barras', semMes.length === 12, String(semMes.length));
  p.ok('SEM mês escolhido, todas sólidas (0.95)',
       semMes.length === 12 && semMes.every((c) => alpha(c) === 0.95),
       [...new Set(semMes.map(alpha))].join(','));

  await pg.evaluate(() => {
    const b = [...document.querySelectorAll('#m-act-chips .m-chip')].find((x) => x.dataset.year !== 'all');
    if (b) b.click();
  });
  await pg.waitForTimeout(700);
  await pg.evaluate(() => {
    const b = [...document.querySelectorAll('#m-act-chips-mes .m-chip')].find((x) => x.dataset.month === '6');
    if (b) b.click();
  });
  await pg.waitForTimeout(700);

  /* ⚠️ A armadilha da #334, medida em COMPORTAMENTO e não no código: o card
     semanal não pode reagir ao filtro. `tests/historico-mobile-paridade.test.js`
     afirma que a fonte é `_all`, o que é uma asserção sobre o TEXTO do arquivo;
     aqui o mês está de fato escolhido e os seis valores têm de seguir idênticos.
     Com `forPeriodo()` no lugar de `_all`, junho de um ano sem semana corrente
     zera o card inteiro — e nada no rótulo denunciaria. */
  const semanaComFiltro = await pg.evaluate(() =>
    [...document.querySelectorAll('#m-act-week .m-weekstat-val')].map((e) => e.textContent.trim()));
  const semanaAntes = hist.stats.map((s) => s.val);
  p.ok('o card semanal IGNORA o filtro de ano/mês (#334)',
       semanaComFiltro.join('|') === semanaAntes.join('|'),
       `${semanaAntes.join('|')}  →  ${semanaComFiltro.join('|')}`);

  const comMes = await cores();
  p.ok('COM junho escolhido, só a 6ª fica sólida',
       comMes.length === 12 && alpha(comMes[5]) === 0.95,
       comMes[5]);
  p.ok('as outras onze recuam para 0.3',
       comMes.filter((_, i) => i !== 5).every((c) => alpha(c) === 0.3),
       [...new Set(comMes.filter((_, i) => i !== 5).map(alpha))].join(','));

  /* O guard da string 'all' (era a #308 no desktop): voltar para "Ano" tem de
     devolver as doze ao sólido. Se `_month === 'all'` não for tratado, nenhum
     mês casa e o gráfico INTEIRO desbota — com a semântica nova isso significa
     as doze a 0.3, que é o estado "desabilitado" que esta release eliminou. */
  await pg.evaluate(() => {
    const b = [...document.querySelectorAll('#m-act-chips-mes .m-chip')].find((x) => x.dataset.month === 'all');
    if (b) b.click();
  });
  await pg.waitForTimeout(700);
  const voltou = await cores();
  p.ok('voltando para "Ano", as doze voltam ao sólido',
       voltou.length === 12 && voltou.every((c) => alpha(c) === 0.95),
       [...new Set(voltou.map(alpha))].join(','));

  await fechar(ctx);
  process.exit(p.fim() ? 1 : 0);
})().catch((e) => { console.error('ERRO NA SUÍTE:', e); process.exit(2); });
