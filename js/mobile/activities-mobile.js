/* ═══════════════════════════════════════════════════════════════════════
   ATIVIDADES (tela 02 do handoff) — filtros por ano, KPIs em carrossel
   horizontal, mapa de constância, última atividade e volume mensal.

   Mesma fonte do desktop (/activities/unified) e as mesmas somas
   (ActivityStats.totals). O mapa de constância cobre a MESMA janela de 90
   dias do heatmap desktop e também tem 7 linhas alinhadas por dia da semana;
   o que muda é a escala do quadrado e a origem do dado (km da atividade, não
   o tipo do training_log).
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const VIEW_ID = 'm-view-atividades';

  /* Guarda de render (#376). Era a ÚNICA view mobile com gráfico sem guarda —
     Insights, Perfil, Desempenho, Análise e Comparativo já tinham.
     O que acontecia: se a primeira carga (1825 dias) demora e o usuário sai, o
     `renderAll()` criava o Chart.js num canvas 0×0 com listener de resize. O
     `onLeave` já rodou, então não destrói o que nasce DEPOIS; na próxima entrada
     o `skeleton()` troca o canvas e o `destruirEm` por id acha o NOVO. O gráfico
     antigo vaza — é o BUG-078 de volta, sem erro no console.
     Também pega o alias: abrir `#/historico` com `#/atividades` já ativa
     re-executa o `onEnter` SEM `onLeave` (`router-mobile.js:66-75`). */
  const _guardaView = window.RenderGuard.criar('atividades-mobile');
  const { esc, fmtDateHora, fmtDuracao, fmtNum, mChart } = MShell;

  let _all = [];        // todas as atividades carregadas (5 anos, como o desktop)
  let _year = 'all';
  let _month = 'all';   // 'all' | 1–12, e só vale dentro de um ano (#245)
  let _chart = null;
  let _yearInited = false;   // default de ano só na 1a carga, não a cada onEnter

  // Mesma função que o desktop chama (js/core/activity-stats.js). Antes daqui
  // cada plataforma tinha a SUA cópia da regra de ano — e divergir em silêncio
  // era questão de tempo.
  //
  // ⚠️ No mobile não existe lista de atividades (só KPIs, constância, última e
  // o volume), então o filtro de mês atua nos KPIs e no destaque do gráfico.
  // Criar a lista aqui é outra feature, não carona desta.
  const forPeriodo = () => ActivityStats.filtrarPorPeriodo(_all, _year, _month);

  function kpiCard(label, value, unit, sub) {
    return `<div class="m-kpi">
      <span class="m-eyebrow">${esc(label)}</span>
      <div class="m-kpi-value">
        <span class="m-num">${esc(value)}</span>
        ${unit ? `<span class="m-unit">${esc(unit)}</span>` : ''}
      </div>
      <div class="m-sub">${esc(sub)}</div>
    </div>`;
  }

  /* A ordem espelha a do Histórico desktop (#326): constância → última
     atividade → filtros → volumes → volume mensal. O desktop tem dois blocos
     a mais entre os dois primeiros e o último (volume de treino e a lista de
     atividades) que não existem aqui — a ordem RELATIVA do que existe nas
     duas telas é que precisa bater, e `tests/historico-ordenacao-mobile.test.js`
     deriva a esperada do próprio CSS do desktop.

     O seletor Treino IA | Histórico fica no topo: é navegação entre telas,
     não um painel da tela. */
  function skeleton() {
    return `
      ${MShell.segmentAtividades('atividades')}

      <div class="m-card">
        <div class="m-card-head">
          <span class="m-eyebrow">Constância · 90 dias</span>
          <span class="m-sub" id="m-act-const-sub"></span>
        </div>
        <div class="m-hm">
          <div class="m-hm-wd" aria-hidden="true">
            <div>D</div><div>S</div><div>T</div><div>Q</div><div>Q</div><div>S</div><div>S</div>
          </div>
          <div class="m-grid7" id="m-act-const"></div>
        </div>
      </div>

      <div class="m-card" id="m-act-week">
        <div class="m-card-head">
          <span class="m-eyebrow">Esta semana vs. semana passada</span>
        </div>
        <div class="m-weekgrid" id="m-act-week-grid"></div>
      </div>

      <div class="m-chiprow" id="m-act-chips"></div>
      <div class="m-chiprow" id="m-act-chips-mes" style="display:none;"></div>
      <div class="m-kpigrid" id="m-act-kpis"></div>

      <div class="m-card">
        <div class="m-card-head">
          <span class="m-eyebrow">Volume mensal</span>
          <span class="m-sub" id="m-act-vol-tag"></span>
        </div>
        <div class="m-chart"><canvas id="m-act-volume"></canvas></div>
      </div>
    `;
  }

  function renderChips() {
    const el = document.getElementById('m-act-chips');
    if (!el) return;
    // Mesma janela do desktop: ano atual + 2 anteriores, só os que têm dados.
    const atual = new Date().getFullYear();
    const comDados = new Set(_all.map(a => {
      const d = ActivityStats.parseLocalDT(a.inicio || a.data);
      return d && d.getFullYear();
    }));
    const anos = [atual, atual - 1, atual - 2].filter(y => comDados.has(y));

    el.innerHTML = anos.map(y =>
      `<button class="m-chip ${_year === y ? 'is-active' : ''}" data-year="${y}" type="button">${y}</button>`
    ).join('') +
      `<button class="m-chip ${_year === 'all' ? 'is-active' : ''}" data-year="all" type="button">Tudo</button>`;

    el.querySelectorAll('.m-chip').forEach(btn => {
      btn.addEventListener('click', () => {
        const y = btn.dataset.year;
        _year = y === 'all' ? 'all' : parseInt(y, 10);
        _month = 'all';   // mês não sobrevive à troca de ano (#245)
        renderChips();
        renderChipsMes();
        renderAll();
      });
    });
  }

  /** Chips de mês — espelho do desktop. Mês sem dados fica desabilitado. */
  function renderChipsMes() {
    const el = document.getElementById('m-act-chips-mes');
    if (!el) return;
    if (_year === 'all') { el.style.display = 'none'; el.innerHTML = ''; return; }

    const comDados = new Set(
      ActivityStats.filtrarPorPeriodo(_all, _year, 'all').map(a => {
        const d = ActivityStats.parseLocalDT(a.inicio || a.data);
        return d && (d.getMonth() + 1);
      })
    );
    const meses = ActivityStats.MESES_CURTOS;
    let html = `<button class="m-chip ${_month === 'all' ? 'is-active' : ''}" data-month="all" type="button">Ano</button>`;
    for (let m = 1; m <= 12; m++) {
      const tem = comDados.has(m);
      html += `<button class="m-chip ${_month === m ? 'is-active' : ''}" data-month="${m}"`
            + ` type="button"${tem ? '' : ' disabled'}>${meses[m - 1]}</button>`;
    }
    el.innerHTML = html;
    el.style.display = '';
    el.querySelectorAll('.m-chip').forEach(btn => {
      if (btn.disabled) return;
      btn.addEventListener('click', () => {
        const m = btn.dataset.month;
        _month = m === 'all' ? 'all' : parseInt(m, 10);
        renderChipsMes();
        renderAll();
      });
    });
  }

  function renderKpis() {
    const el = document.getElementById('m-act-kpis');
    if (!el) return;
    const t = ActivityStats.totals(forPeriodo());
    const periodo = _year === 'all' ? 'total'
      : ActivityStats.rotuloPeriodo(_year, _month);
    el.innerHTML =
      kpiCard('Distância', Math.round(t.km).toLocaleString('pt-BR'), 'km', periodo) +
      kpiCard('Tempo', Math.round(t.segs / 3600).toLocaleString('pt-BR'), 'h', periodo) +
      kpiCard('Elevação', fmtNum(t.elev / 1000, 1), 'km', periodo) +
      kpiCard('Pedaladas', t.count.toLocaleString('pt-BR'), '', periodo);
  }

  function renderConstancia() {
    const grid = document.getElementById('m-act-const');
    const sub  = document.getElementById('m-act-const-sub');
    if (!grid) return;
    const { cells, ativos, dias, pct, padStart, padEnd } = ActivityStats.consistencyGrid(_all, 90);
    // Quadrados vazios em volta: fecham a primeira e a última coluna para que
    // cada LINHA do grid seja um dia da semana (ver .m-grid7 em mobile.css).
    const pad = (n) => '<div class="m-cell m-cell-pad"></div>'.repeat(n);
    grid.innerHTML = pad(padStart) + cells.map(c =>
      `<div class="m-cell" data-lvl="${c.lvl}" title="${esc(c.date)}: ${esc(fmtNum(c.km, 1))} km"></div>`
    ).join('') + pad(padEnd);
    if (sub) sub.textContent = `${ativos}/${dias} dias · ${Math.round(pct)}%`;
  }

  /* ⚠️ Lê `_all`, NÃO `forPeriodo()` — pelo mesmo motivo que o card da "última
     atividade" que ocupava este lugar até a v2.12.127 (#334): o rótulo fala de
     SEMANA, não do período filtrado. Com o filtro valendo aqui, escolher
     "2024 · março" deixaria o card dizendo "esta semana" sobre uma semana de
     dois anos atrás, e nada na tela denunciaria.

     A soma sai de `ActivityStats.weekBuckets`, a MESMA função que o card do
     desktop consome desde que ela saiu de `js/activities.js` para o core. Era
     lógica pura morando na camada de desenho, sem teste — repeti-la aqui seria
     a terceira cópia desta tela livre para envelhecer. */
  function renderWeek() {
    const el = document.getElementById('m-act-week-grid');
    if (!el) return;
    const { curr, prev } = ActivityStats.weekBuckets(_all);

    const fmtKm   = (v) => fmtNum(v, 1);
    const fmtVel  = (v) => fmtNum(v, 1) + ' km/h';
    const fmtKcal = (v) => Math.round(v).toLocaleString('pt-BR') + ' kcal';
    const fmtElev = (v) => Math.round(v) + ' m';

    /* Os mesmos seis números do desktop, na mesma ordem, e com a unidade no
       mesmo lugar que lá: `km` e `pedaladas` a deixam para o rótulo, enquanto
       elevação, velocidade e calorias a carregam no valor — sem isso "1270" e
       "25,2" ficam sem dizer de quê, e o delta ao lado ("· 470 m") seria a
       única coisa na célula com unidade.

       O delta vem de
       `ActivityStats.weekDelta`, que já devolve texto, classe de cor e o valor
       ABSOLUTO da semana passada formatado — sem ele "▲ 12%" tanto é 111→124 km
       quanto 8→9 km (v2.12.41). */
    const linhas = [
      ['km',         fmtKm(curr.km),               curr.km,       prev.km,       fmtKm],
      ['tempo',      fmtDuracao(curr.time),        curr.time,     prev.time,     fmtDuracao],
      ['elevação',   fmtElev(curr.elev),           curr.elev,     prev.elev,     fmtElev],
      ['pedaladas',  String(curr.count),           curr.count,    prev.count,    (v) => String(v)],
      ['vel. média', curr.velMedia > 0 ? fmtVel(curr.velMedia) : '—',
                                                   curr.velMedia, prev.velMedia, fmtVel],
      ['calorias',   curr.calorias > 0 ? fmtKcal(curr.calorias) : '—',
                                                   curr.calorias, prev.calorias, fmtKcal],
    ];

    el.innerHTML = linhas.map(([rotulo, valor, c, p, fmt]) => {
      const d = ActivityStats.weekDelta(c, p, fmt);
      return `<div class="m-weekstat">
        <div class="m-weekstat-val">${esc(valor)}</div>
        <div class="m-weekstat-label">${esc(rotulo)}</div>
        <div class="m-weekstat-delta${d.cls ? ' ' + esc(d.cls) : ''}">${esc(d.txt)}${
          d.prev ? `<span class="m-weekstat-prev"> · ${esc(d.prev)}</span>` : ''}</div>
      </div>`;
    }).join('');
  }

  function renderVolume() {
    const canvas = document.getElementById('m-act-volume');
    const tag = document.getElementById('m-act-vol-tag');
    if (!canvas) return;
    if (tag) tag.textContent = _year === 'all' ? 'todos os anos' : String(_year);

    // ⚠️ O volume IGNORA o filtro de mês (#245): com um mês escolhido viraria
    // uma barra só. Ele segue sendo do ANO, e o mês filtrado é destacado — as
    // outras barras esmaecem. Daí passar `_month: 'all'` aqui de propósito.
    const buckets = ActivityStats.monthlyVolume(
      _year === 'all' ? _all : ActivityStats.filtrarPorPeriodo(_all, _year, 'all'),
      _year === 'all' ? null : _year
    );
    /* ⚠️ DIVERGE DO DESKTOP de propósito, e inverte o que a #324 decidiu AQUI.
       Agora a barra nasce sólida e o esmaecimento só existe quando há um mês
       escolhido: as outras onze é que recuam para 0.3.

       A #324 pôs a barra normal num tom médio (0.5) para que o realce tivesse
       de onde subir. O custo, que só a tela mostra: sem mês escolhido — o
       estado em que o gráfico passa a maior parte do tempo — as doze barras
       ficam num lima apagado, e o gráfico inteiro parece desabilitado. O
       realce é um caso de exceção pagando preço no caso comum.

       Com a inversão o contraste do realce não se perde: ele deixa de ser "uma
       barra sobe" e passa a ser "as outras recuam", que é o mesmo gesto visual
       lido do outro lado.

       ⚠️ O desktop (`js/activities.js`) segue na semântica da #324 — a
       divergência é esta linha, e `tests/historico-mobile-paridade.test.js`
       guarda as DUAS como deliberadas em vez de exigir que batam. */
    const destaque = _year === 'all' ? null : _month;
    const destacado = (i) => destaque != null && destaque !== 'all' && (i + 1) === destaque;
    const temDestaque = destaque != null && destaque !== 'all';
    const corBarra  = (i) => (!temDestaque || destacado(i))
      ? window.ChartBase.corAlpha('lime', 0.95) : window.ChartBase.corAlpha('lime', 0.3);

    window.ChartBase.destruirEm('m-act-volume'); _chart = null;   // #206
    _chart = mChart(canvas, {
      type: 'bar',
      data: {
        labels: buckets.map(b => b.label),
        datasets: [
          {
            type: 'bar',
            label: 'Distância (km)',
            data: buckets.map(b => Math.round(b.km)),
            backgroundColor: buckets.map((_, i) => corBarra(i)),
            borderRadius: 4,
            maxBarThickness: 18,
            yAxisID: 'y',
            order: 2,
          },
          {
            /* Altimetria em MAGENTA — o desktop pinta esta mesma série em
               ÂMBAR, e a divergência é deliberada (#334, confirmada na #342).

               O critério é a DENSIDADE do gráfico, não a consistência da
               paleta. No desktop são três séries: a linha âmbar se distingue
               sozinha, porque o contraste vem da quantidade de elementos.
               Aqui são duas — uma barra lima e esta linha —, e âmbar é vizinha
               demais da lima: a linha SE DISSOLVE na barra. Magenta é a única
               cor da paleta que salta com tão pouca coisa na tela. A mesma cor
               não carrega o mesmo peso em gráficos de densidades diferentes.

               ⚠️ Há um argumento contrário, e ele é real: no desktop magenta
               significa `Atividades` nos DOIS gráficos de volume, então esta
               linha faz a mesma cor codificar duas métricas diferentes no
               mesmo tipo de gráfico. Ele perde HOJE porque aqui não existe
               série de contagem para colidir — a colisão é teórica, a perda
               de legibilidade seria real.

               ⚠️ GATILHO PARA REABRIR: no dia em que este gráfico ganhar a
               série de `Atividades`, a colisão deixa de ser teórica — magenta
               seria contagem E elevação no mesmo gráfico. Quem acrescentar
               essa série resolve a cor ANTES, não depois.

               `pointRadius` vem no dataset porque o `mChart` zera o raio em
               `elements.point` — sem isto a linha fica sem os pontos. */
            type: 'line',
            label: 'Elevação (m)',
            data: buckets.map(b => Math.round(b.elev)),
            borderColor: window.ChartBase.cor('magenta'),
            backgroundColor: window.ChartBase.corAlpha('magenta', 0.15),
            borderWidth: 2,
            pointRadius: 2,
            pointBackgroundColor: window.ChartBase.cor('magenta'),
            tension: 0.3,
            fill: false,
            yAxisID: 'yElev',
            order: 1,
          },
        ],
      },
      options: {
        scales: {
          // maxTicksLimit 12 (e não os 4 do padrão): o eixo x é de MESES, e o
          // ponto do gráfico é justamente ver os doze.
          x: window.ChartBase.escalaMobile({
               grid: { display: false },
               ticks: { color: window.ChartBase.cor('muted'), font: { size: 9 },
                        autoSkip: true, maxTicksLimit: 12 } }),
          y: window.ChartBase.escalaMobile(),
          /* Eixo próprio à direita: km e metros têm ordens de grandeza
             diferentes, e numa escala só a linha de elevação esmagaria as
             barras contra o chão. `drawOnChartArea: false` evita a segunda
             grade por cima da primeira. */
          yElev: window.ChartBase.escalaMobile({
                   position: 'right',
                   grid: { drawOnChartArea: false },
                   ticks: { color: window.ChartBase.cor('magenta'), font: { size: 9 },
                            maxTicksLimit: 4 } }),
        },
        plugins: {
          tooltip: { callbacks: { label: (c) =>
            c.dataset.yAxisID === 'yElev' ? `${c.parsed.y} m` : `${c.parsed.y} km` } },
        },
      },
    });
  }

  function renderAll() {
    renderKpis();
    renderConstancia();
    renderWeek();
    renderVolume();
  }

  // Mesma janela do desktop: ~5 anos de histórico unificado.
  async function buscarDados() {
    const resp = await window.UnifiedActivities.get(1825);
    return (resp && resp.items) || [];
  }

  async function load() {
    const view = document.getElementById(VIEW_ID);
    if (!view) return;
    const meu = _guardaView.novo();
    view.innerHTML = skeleton();
    MShell.wireSegment(view);

    // Dispara em paralelo com a busca de dados (#14) — só precisa estar
    // pronto antes de renderVolume() chamar mChart().
    const chartReady = MShell.ensureChart().catch(e => console.error('[activities-mobile] chart.js', e));

    try {
      // Guarda com TTL de 5 min (padrão MShell) — era flag `_loaded` eterna,
      // que nunca refletia sync novo sem F5.
      _all = await MShell.cached('atividades', MShell.TTL_DADOS, buscarDados);
    } catch (e) {
      console.error('[activities-mobile]', e);
      // Mantém o seletor visível mesmo com falha — dá pra trocar pra Treino
      // IA sem precisar que o histórico carregue primeiro.
      view.innerHTML = `${MShell.segmentAtividades('atividades')}<div class="m-empty">Falha ao carregar o histórico.</div>`;
      MShell.wireSegment(view);
      return;
    }
    await chartReady;
    /* Depois de DUAS esperas (dados e Chart.js) a view pode não ser mais a
       atual. `valido(view)` confere também se o nó ainda está no DOM — sem isso
       o Chart.js nasce num canvas 0×0 que ninguém destrói (#376). */
    if (!meu.valido(view)) return;

    if (!_yearInited) {
      _yearInited = true;
      // Default = ano mais recente com dados, como no desktop.
      const anos = _all.map(a => {
        const d = ActivityStats.parseLocalDT(a.inicio || a.data);
        return d && d.getFullYear();
      }).filter(Boolean);
      if (anos.length) _year = Math.max(...anos);
    }

    renderChips();
    renderChipsMes();
    renderAll();
  }

  MRouter.register({
    slug: 'atividades',
    aliases: ['historico'],
    tab: 'treino-ia',
    viewId: VIEW_ID,
    label: 'Histórico',
    onEnter: () => {
      MShell.setHeader({ eyebrow: 'Registro', title: 'HISTÓRICO DE PEDALADAS' });
      load();
    },
    // Um canvas de Chart.js sobrevive à view escondida, mas fica pendurado
    // com listener de resize: destrói na saída e recria no próximo onEnter.
    onLeave: () => { window.ChartBase.destruirEm('m-act-volume'); _chart = null; },
  });
})();
