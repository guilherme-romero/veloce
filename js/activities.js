/* ═══════════════════════════════════════════════════════════════════════
   ACTIVITIES — dashboard consolidado (Strava hoje, Garmin no futuro)
   - Card "Última atividade" + mini-mapa via polyline
   - Semana atual vs. semana anterior
   - Gráfico de volume mensal (6 meses)
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const $ = (id) => document.getElementById(id);
  let _map = null, _volumeChart = null;

  // Estilo de tooltip escuro — igual ao usado nos gráficos de INSIGHTS, para
  // manter a "mini legenda flutuante" visualmente consistente entre as seções.
  const TOOLTIP_STYLE = {
    backgroundColor: 'rgba(19,21,26,0.95)',
    borderColor: '#252830',   // grade escura própria destes gráficos
    borderWidth: 1,
    titleColor: '#e6e8ec',
    bodyColor: '#c4c9d4',
    padding: 10,
    cornerRadius: 8,
    usePointStyle: true,
    boxWidth: 8,
    boxHeight: 8,
    boxPadding: 4,
  };

  // ── Polyline decoder (algoritmo Google) ─────────────────────────
  function decodePolyline(str) {
    const points = [];
    let index = 0, lat = 0, lng = 0;
    while (index < str.length) {
      let b, shift = 0, result = 0;
      do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lat += (result & 1) ? ~(result >> 1) : (result >> 1);
      shift = 0; result = 0;
      do { b = str.charCodeAt(index++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
      lng += (result & 1) ? ~(result >> 1) : (result >> 1);
      points.push([lat / 1e5, lng / 1e5]);
    }
    return points;
  }

  // ── Formatadores ────────────────────────────────────────────────
  // Recebe km (mesmo contrato de l5Km); '—' quando ausente.
  const fmtKm    = (km) => (km == null ? '—' : km.toFixed(1).replace('.', ',') + ' km');
  const fmtTime  = (s) => {
    if (s == null) return '—';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}h${String(m).padStart(2, '0')}` : `${m}min`;
  };
  const fmtElev  = (m) => (m == null ? '—' : Math.round(m) + ' m');
  // parseDT normaliza o timestamp p/ meio-dia local, evitando recuo de dia em
  // pedais de madrugada (start_date_local vem com "Z"). parseDT é hoisted.
  const fmtDate  = (iso) => { try { return parseDT(iso).toLocaleDateString('pt-BR'); } catch { return iso; } };

  // Lógica pura, mora em js/core/activity-stats.js (carregado antes deste
  // arquivo no index.html e já no SHELL do service worker) — é de lá que vem o
  // teste. `fmt` formata o valor da semana passada que acompanha o percentual.
  const delta = (curr, prev, fmt) => window.ActivityStats.weekDelta(curr, prev, fmt);

  // Normaliza timestamp Garmin ("YYYY-MM-DD HH:MM:SS") e Strava ("...Z") para Date local
  function parseDT(iso) {
    if (!iso) return new Date(NaN);
    const s = iso.replace(' ', 'T').replace(/Z$/, '');
    return new Date(s.includes('T') ? s : s + 'T12:00:00');
  }

  // ── Week helpers (domingo como inicio) ─────────────────────────
  function weekStart(d) {
    const date = new Date(d);
    const day  = date.getDay(); // 0 = domingo
    date.setHours(0, 0, 0, 0);
    date.setDate(date.getDate() - day);
    return date;
  }

  function bucketByWeek(activities) {
    const now = new Date();
    const thisWeekStart = weekStart(now);
    const lastWeekStart = new Date(thisWeekStart); lastWeekStart.setDate(lastWeekStart.getDate() - 7);
    const acc = (start, end) => {
      const r = activities.reduce((a, x) => {
        const d = parseDT(x.inicio);
        if (d >= start && d < end) {
          a.km       += (x.distanciaKm || 0);
          a.time     += (x.tempoMovS   || 0);
          a.elev     += (x.elevacaoM   || 0);
          a.calorias += (x.calorias    || 0);
          a.count    += 1;
        }
        return a;
      }, { km: 0, time: 0, elev: 0, calorias: 0, count: 0 });
      r.velMedia = r.time > 0 ? r.km / (r.time / 3600) : 0;
      return r;
    };
    return {
      curr: acc(thisWeekStart, new Date(thisWeekStart.getTime() + 7 * 86400_000)),
      prev: acc(lastWeekStart, thisWeekStart),
    };
  }

  // 12 meses (Jan–Dez) somando TODOS os anos: jan/2026 + jan/2024 = jan total.
  // Usado no filtro "Tudo" para consolidar o histórico inteiro por mês do calendário.
  function bucketByCalendarMonth(activities) {
    const buckets = [];
    for (let m = 0; m < 12; m++) {
      const d = new Date(2000, m, 1);
      buckets.push({ key: m,
                     label: d.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', ''),
                     km: 0, count: 0, elev: 0 });
    }
    activities.forEach(x => {
      const m = parseDT(x.inicio).getMonth();
      const b = buckets[m];
      if (b) {
        b.km    += (x.distanciaKm || 0);
        b.count += 1;
        b.elev  += (x.elevacaoM || 0);
      }
    });
    return buckets;
  }

  // 12 meses (Jan–Dez) de um ano específico, mesmo formato de bucketByCalendarMonth.
  function bucketMonthsOfYear(activities, year) {
    const buckets = [];
    for (let m = 0; m < 12; m++) {
      const d = new Date(year, m, 1);
      buckets.push({ key: `${year}-${String(m + 1).padStart(2, '0')}`,
                     label: d.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', ''),
                     km: 0, count: 0, elev: 0 });
    }
    const byKey = Object.fromEntries(buckets.map(b => [b.key, b]));
    activities.forEach(x => {
      const d = parseDT(x.inicio);
      const key = window.Utils.mesLocalISO(d);   // #151 — fonte única
      if (byKey[key]) {
        byKey[key].km    += (x.distanciaKm || 0);
        byKey[key].count += 1;
        byKey[key].elev  += (x.elevacaoM || 0);
      }
    });
    return buckets;
  }

  // ── Filtro por ano e mês (KPIs + Volume Mensal + lista) ─────────
  let _histAll   = [];
  let _histYear  = 'all';
  let _histMonth = 'all';   // 'all' | 1–12, e só vale dentro de um ano (#245)

  // A regra mora em js/core/activity-stats.js, compartilhada com o mobile — era
  // o único jeito de os dois não divergirem (cada um tinha a sua cópia do
  // filtro de ano) e de ela ter teste.
  function histActsFiltradas() {
    return window.ActivityStats.filtrarPorPeriodo(_histAll, _histYear, _histMonth);
  }

  function renderHistKpis() {
    const kpisEl = document.getElementById('hist-kpis');
    if (kpisEl) kpisEl.style.display = '';
    const acts = histActsFiltradas();
    const totKm   = acts.reduce((s, a) => s + (a.distanciaKm || 0), 0);
    const totS    = acts.reduce((s, a) => s + (a.tempoMovS   || 0), 0);
    const totElev = acts.reduce((s, a) => s + (a.elevacaoM   || 0), 0);
    const set = (id, v) => { const e = document.getElementById(id); if (e) e.textContent = v; };
    set('hist-kpi-dist',  Math.round(totKm).toLocaleString('pt-BR'));
    set('hist-kpi-tempo', Math.round(totS / 3600));
    set('hist-kpi-elev',  (totElev / 1000).toFixed(1).replace('.', ','));
    set('hist-kpi-ativ',  acts.length.toLocaleString('pt-BR'));
    // Badge de período: replicada em todos os blocos que alternam pelo filtro.
    const periodo = window.ActivityStats.rotuloPeriodo(_histYear, _histMonth);
    ['hist-kpi-dist-tag', 'hist-kpi-tempo-tag', 'hist-kpi-elev-tag', 'hist-kpi-ativ-tag',
     'hist-tag-volume', 'hist-tag-last5'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.textContent = periodo;
    });
  }

  function renderYearChips() {
    const cont = document.getElementById('hist-year-filters');
    if (!cont) return;
    // Janela de filtros: ano atual + 2 anteriores. Anos sem dados não viram chip.
    const anoAtual = new Date().getFullYear();
    const comDados = new Set(_histAll.map(a => parseDT(a.inicio).getFullYear()));
    const years = [anoAtual, anoAtual - 1, anoAtual - 2].filter(y => comDados.has(y));
    let html = '';
    years.forEach(y => {
      html += `<button class="year-chip ${_histYear === y ? 'is-active' : ''}" data-year="${y}">${y}</button>`;
    });
    html += `<button class="year-chip ${_histYear === 'all' ? 'is-active' : ''}" data-year="all">Tudo</button>`;
    cont.innerHTML = html;
    cont.querySelectorAll('.year-chip').forEach(btn => {
      btn.onclick = () => {
        const y = btn.dataset.year;
        _histYear = (y === 'all') ? 'all' : parseInt(y, 10);
        // Trocar de ano zera o mês: o mês selecionado podia não existir no ano
        // novo, e "Tudo" não aceita mês (#245).
        _histMonth = 'all';
        renderYearChips();
        renderMonthChips();
        applyYearFilter();
      };
    });
  }

  /**
   * Chips de mês (#245). Só aparecem com um ano selecionado.
   *
   * Mês SEM dados no ano fica DESABILITADO em vez de escondido: a fileira de 12
   * manter posição fixa é o que deixa "não pedalei em agosto" legível — se os
   * vazios desaparecessem, a ausência passaria batida.
   */
  function renderMonthChips() {
    const cont = document.getElementById('hist-month-filters');
    if (!cont) return;
    if (_histYear === 'all') {
      cont.style.display = 'none';
      cont.innerHTML = '';
      return;
    }
    const comDados = new Set(
      window.ActivityStats.filtrarPorPeriodo(_histAll, _histYear, 'all')
        .map(a => parseDT(a.inicio).getMonth() + 1)
    );
    const meses = window.ActivityStats.MESES_CURTOS;
    let html = `<button class="year-chip ${_histMonth === 'all' ? 'is-active' : ''}" data-month="all">Ano todo</button>`;
    for (let m = 1; m <= 12; m++) {
      const tem = comDados.has(m);
      html += `<button class="year-chip ${_histMonth === m ? 'is-active' : ''}"`
            + ` data-month="${m}"${tem ? '' : ' disabled'}`
            + `${tem ? '' : ' title="sem atividade neste mês"'}>${meses[m - 1]}</button>`;
    }
    cont.innerHTML = html;
    cont.style.display = '';
    cont.querySelectorAll('.year-chip').forEach(btn => {
      if (btn.disabled) return;
      btn.onclick = () => {
        const m = btn.dataset.month;
        _histMonth = (m === 'all') ? 'all' : parseInt(m, 10);
        renderMonthChips();
        applyYearFilter();
      };
    });
  }

  function applyYearFilter() {
    _last5Page = 0;
    const acts = histActsFiltradas();
    renderHistKpis();
    // ⚠️ O gráfico de volume IGNORA o filtro de mês, de propósito (#245): ele
    // desenha os 12 meses do ano, e com um mês escolhido viraria uma barra só,
    // perdendo a função. Em vez disso o mês selecionado fica DESTACADO. Há
    // precedente de bloco que ignora o filtro: renderLastActivity ignora o ano.
    const doAno = window.ActivityStats.filtrarPorPeriodo(_histAll, _histYear, 'all');
    renderVolume(
      _histYear === 'all' ? bucketByCalendarMonth(_histAll) : bucketMonthsOfYear(doAno, _histYear),
      /* #308 — `_histMonth` vale a STRING 'all' quando nenhum mês foi
         escolhido, e `renderVolume` só entende `null` como "sem destaque".
         Repassando 'all', o teste `(i + 1) === mesDestaque` falhava para os
         doze meses e o gráfico INTEIRO saía apagado — no estado mais comum da
         tela. A ausência de destaque tem uma representação só: `null`. */
      (_histYear === 'all' || _histMonth === 'all') ? null : _histMonth
    );
    renderLast5(acts);
  }

  // ── Renders ─────────────────────────────────────────────────────
  function renderLastActivity(act) {
    const body = $('last-activity-body');
    const esc  = window.esc || (s => String(s || ''));
    const fonteBadge = act.fonte
      ? `<span class="source-badge source-${esc(act.fonte)}">${esc(act.fonte)}</span>`
      : '';
    body.innerHTML =
      `<div class="last-activity-title">${esc(act.nome || 'Atividade')} ${fonteBadge}</div>` +
      `<div class="last-activity-meta">${esc(fmtDate(act.inicio))} · ${esc(act.tipo || 'Ride')}</div>` +
      '<div class="last-activity-stats">' +
        `<div><span class="lv">${fmtKm(act.distanciaKm)}</span><span class="ll">distância</span></div>` +
        `<div><span class="lv">${fmtTime(act.tempoMovS)}</span><span class="ll">movimento</span></div>` +
        `<div><span class="lv">${fmtElev(act.elevacaoM)}</span><span class="ll">elevação</span></div>` +
        `<div><span class="lv">${act.velMediaKmh != null ? act.velMediaKmh.toFixed(1).replace('.', ',') + ' km/h' : '—'}</span><span class="ll">vel. média</span></div>` +
        `<div><span class="lv">${l5Fc(act.fcMedia)}</span><span class="ll">FC média</span></div>` +
        `<div><span class="lv">${l5Rpm(act.cadenciaAvg)}</span><span class="ll">cadência</span></div>` +
        `<div><span class="lv">${l5Kcal(act.calorias)}</span><span class="ll">calorias</span></div>` +
      '</div>';

    /* Três estados, e o silêncio deixou de ser um deles (#299). Até a
       v2.12.72 o mapa ausente era `display: none` — a única tela do app em
       que a falha some sem deixar marca. "Sem GPS" e "não consegui buscar"
       passam a ser frases diferentes, no molde do aviso de clima degradado
       em rides.js. */
    const mapEl = $('last-activity-map');
    mapEl.innerHTML = '';
    mapEl.classList.remove('no-map', 'map-erro');
    if (act.mapaErro) { mapEl.classList.add('map-erro'); mapEl.innerHTML = AVISO_MAPA; return; }
    if (!window.L || !act.polyline) { mapEl.classList.add('no-map'); return; }
    const pts = decodePolyline(act.polyline);
    if (!pts.length) { mapEl.classList.add('no-map'); return; }
    if (_map) { _map.remove(); _map = null; }
    _map = L.map(mapEl, { zoomControl: false, attributionControl: false, dragging: false, scrollWheelZoom: false, doubleClickZoom: false });
    L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18 }).addTo(_map);
    const lineColor = window.ChartBase.cor(act.fonte === 'garmin' ? 'garmin' : 'strava');
    const line = L.polyline(pts, { color: lineColor, weight: 3 }).addTo(_map);
    _map.fitBounds(line.getBounds(), { padding: [10, 10] });
  }

  function renderWeek(bucket) {
    $('week-km').textContent     = bucket.curr.km.toFixed(1).replace('.', ',');
    $('week-time').textContent   = fmtTime(bucket.curr.time);
    $('week-elev').textContent   = Math.round(bucket.curr.elev) + ' m';
    $('week-count').textContent  = bucket.curr.count;

    const velEl = $('week-vel');
    if (velEl) velEl.textContent = bucket.curr.velMedia > 0 ? bucket.curr.velMedia.toFixed(1).replace('.', ',') + ' km/h' : '—';

    const calEl = $('week-cal');
    if (calEl) calEl.textContent = bucket.curr.calorias > 0 ? Math.round(bucket.curr.calorias).toLocaleString('pt-BR') + ' kcal' : '—';

    // O formatador casa a unidade do bloco: o número grande mostra só o valor
    // (a unidade está no label), mas na linha do delta ela entra junto, senão o
    // "111,2" ao lado do percentual fica solto.
    const dKm   = delta(bucket.curr.km,       bucket.prev.km,       fmtKm);
    const dTime = delta(bucket.curr.time,     bucket.prev.time,     fmtTime);
    const dElev = delta(bucket.curr.elev,     bucket.prev.elev,     fmtElev);
    const dCnt  = delta(bucket.curr.count,    bucket.prev.count,    (v) => String(v));
    const dVel  = delta(bucket.curr.velMedia, bucket.prev.velMedia, (v) => v.toFixed(1).replace('.', ',') + ' km/h');
    const dCal  = delta(bucket.curr.calorias, bucket.prev.calorias, (v) => Math.round(v).toLocaleString('pt-BR') + ' kcal');

    // Dois nós: a cor up/down fica no percentual, o valor da semana passada
    // segue cinza pelo .week-stat-prev. createElement + textContent em vez de
    // innerHTML — os valores são numéricos, mas não há motivo para montar HTML.
    const apply = (id, d) => {
      const el = $(id); if (!el) return;
      el.className   = 'week-stat-delta ' + d.cls;
      el.textContent = d.txt;
      if (!d.prev) return;
      const span = document.createElement('span');
      span.className   = 'week-stat-prev';
      span.textContent = ' · ' + d.prev;
      el.appendChild(span);
    };
    apply('week-km-delta',    dKm);
    apply('week-time-delta',  dTime);
    apply('week-elev-delta',  dElev);
    apply('week-count-delta', dCnt);
    apply('week-vel-delta',   dVel);
    apply('week-cal-delta',   dCal);
  }

  /**
   * @param {Array} buckets  12 meses
   * @param {?number} mesDestaque  1–12 do mês filtrado, ou null (#245)
   */
  function renderVolume(buckets, mesDestaque = null) {
    const canvas = $('volumeChart');
    if (!canvas || !window.Chart) return;
    window.ChartBase.destruirEm(canvas);   // #206
    /* Com um mês filtrado, as outras 11 barras esmaecem em vez de sumir: o
       gráfico continua sendo do ano (o filtro de mês não o reduz a uma barra),
       e o mês escolhido é que ganha contraste. Sem filtro, todas iguais.

       #324 — os tons normais são os MESMOS do gráfico Volume de treino, que
       fica logo abaixo na mesma tela: lima em 0.5 e magenta em 0.45. Dois
       gráficos de barra irmãos, com a mesma legenda, pintados em tons
       diferentes leem como se medissem coisas diferentes.

       O destaque é o único desvio: o mês selecionado vai a 0.95. Sem filtro
       de mês, NENHUMA barra é sólida — o gráfico é o do ano, e destaque sem
       seleção não significaria nada.

       Histórico, porque isto já oscilou duas vezes: até a v2.12.74 as outras
       barras ESMAECIAM (0.12), o que deixava o gráfico inteiro desbotado no
       estado comum (#308); na v2.12.75 todas viraram sólidas e o destaque
       passou a esmaecer as demais a 0.15, forte demais para um gráfico que
       continua sendo do ano inteiro.

       A linha de elevação fica de fora de propósito: é série contínua, e
       cortá-la em trechos opacos quebra a leitura da curva. */
    const BASE_KM  = 'rgba(198,241,53,0.5)';    // idêntico ao Volume de treino
    const BASE_CNT = 'rgba(236,58,139,0.45)';   // idem
    const destacado = (i) => mesDestaque != null && (i + 1) === mesDestaque;
    const corBarra  = (i) => destacado(i) ? 'rgba(198,241,53,0.95)' : BASE_KM;
    const corBorda  = ()  => window.ChartBase.cor('lime');
    const corCount  = (i) => destacado(i) ? 'rgba(236,58,139,0.95)' : BASE_CNT;
    const corCountB = ()  => window.ChartBase.cor('magenta');
    _volumeChart = new Chart(canvas, {
      data: {
        labels: buckets.map(b => b.label),
        datasets: [
          {
            type: 'bar',
            label: 'Distância (km)',
            data: buckets.map(b => +b.km.toFixed(1)),
            backgroundColor: buckets.map((_, i) => corBarra(i)),
            borderColor: buckets.map((_, i) => corBorda(i)),
            borderWidth: 1,
            borderRadius: 4,
            yAxisID: 'y',
            order: 3,
          },
          {
            type: 'bar',
            label: 'Atividades',
            data: buckets.map(b => b.count),
            backgroundColor: buckets.map((_, i) => corCount(i)),
            borderColor: buckets.map((_, i) => corCountB(i)),
            borderWidth: 1,
            borderRadius: 4,
            yAxisID: 'yCount',
            order: 2,
          },
          {
            type: 'line',
            label: 'Elevação (m)',
            data: buckets.map(b => Math.round(b.elev)),
            borderColor: window.ChartBase.cor('amber'),
            backgroundColor: 'rgba(245,213,35,0.15)',
            borderWidth: 2,
            pointRadius: 3,
            pointBackgroundColor: window.ChartBase.cor('amber'),
            tension: 0.3,
            fill: false,
            yAxisID: 'yElev',
            order: 1,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: { display: true, labels: { color: '#9299a8', boxWidth: 12, padding: 12, font: { size: 11 } } },
          tooltip: { ...TOOLTIP_STYLE, callbacks: { label: (ctx) => {
            const v = ctx.parsed.y;
            if (ctx.dataset.label === 'Distância (km)') return `${v} km`;
            if (ctx.dataset.label === 'Elevação (m)')   return `${v} m`;
            return `${v} atividade${v === 1 ? '' : 's'}`;
          } } },
        },
        scales: {
          y:      { beginAtZero: true, position: 'left',  ticks: { color: '#9299a8', callback: v => v + ' km' }, grid: { color: '#252830' } },
          yElev:  { beginAtZero: true, position: 'right', ticks: { color: window.ChartBase.cor('amber'), callback: v => v + ' m' }, grid: { drawOnChartArea: false } },
          yCount: { display: false, beginAtZero: true },
          x:      { ticks: { color: '#9299a8' }, grid: { display: false } },
        },
      },
    });
  }

  /* ── Detalhes por atividade do Garmin, em lote (#212) ──────────────
     `polyline` e `hr_zones` de uma atividade PASSADA não mudam, então o mapa
     abaixo vale pela sessão inteira — não precisa de TTL nem de invalidação
     no sync.

     Ele existe por dois motivos medidos em 02/12/2026, com a seção custando 14
     requisições: o card das últimas 5 pedia DUAS por atividade (10 no total), e
     a mais recente tinha a polyline pedida DUAS VEZES, porque o mapa da última
     (em `load`) e o card (em `renderLast5`) são caminhos independentes. Com o
     mapa compartilhado, o segundo caminho não repete o que o primeiro já trouxe. */
  const _detalhes = new Map();   // id (string) -> { polyline, zones }

  /* Falha de BUSCA não entra no cache acima (#299). O cache vale a sessão
     inteira porque polyline de atividade passada não muda — verdade para um
     resultado, falso para um erro: guardar o item com `error` faria o filtro
     `faltam` pular aquele id para sempre, e nem trocar de seção traria o
     mapa. Este Set é o estado do ÚLTIMO pedido, e é o que deixa a tela dizer
     "falhou" em vez de "sem mapa". */
  const _falhasDetalhes = new Set();

  async function detalhesGarmin(ids) {
    const pedidos = [...new Set(ids.map(String))];
    pedidos.forEach((id) => _falhasDetalhes.delete(id));
    const faltam = pedidos.filter((id) => !_detalhes.has(id));
    if (!faltam.length) return;
    try {
      const r = await window.Api.get(`/garmin/activities/details?ids=${faltam.join(',')}`);
      (r?.items || []).forEach((it) => {
        /* `not_found` é estável (a atividade não está no banco) e pode ser
           cacheado; `fetch_failed` e `busy` são TRANSITÓRIOS e não podem.
           `busy` entrou na #362: o conector estava tomado pelo sync e a Garmin
           nem foi consultada — tratar isso como dado seria gravar "sem mapa"
           para uma atividade que tem rota, e a próxima abertura da tela nem
           tentaria de novo. */
        if (it.error === 'fetch_failed' || it.error === 'busy') _falhasDetalhes.add(String(it.id));
        else _detalhes.set(String(it.id), it);
      });
    } catch (err) {
      // O lote inteiro caiu (rede, 5xx, sessão). Sem marcar, `_detalhes.get`
      // devolve undefined e os cinco quadros do card viram "sem mapa" — uma
      // afirmação falsa sobre as cinco atividades.
      console.warn('[atividades] detalhes em lote falharam', err);
      faltam.forEach((id) => _falhasDetalhes.add(id));
    }
  }

  function mapaFalhou(id) { return _falhasDetalhes.has(String(id)); }

  const AVISO_MAPA = '<span class="map-aviso"><i class="fa-solid fa-triangle-exclamation"></i> Garmin indisponível</span>';

  async function load() {
    const empty   = $('activities-empty');
    const content = $('activities-content');
    if (!empty || !content) return;

    try {
      // Endpoint unificado: server-side dedupe via activity_links (Garmin > Strava)
      // ~3 anos para alimentar os filtros por ano (atual + 2 anteriores).
      const resp = await window.UnifiedActivities.get(1095);
      const combined = (resp && resp.items) || [];

      // Scores de Endurance por dia (p/ exibir o ganho na lista de atividades).
      try {
        const scores = await window.Api.get('/garmin/fitness-scores?days=365');
        buildEnduranceDeltas(scores);
      } catch (_) { buildEnduranceDeltas([]); }

      if (combined.length === 0) {
        empty.hidden = false;
        content.hidden = true;
        return;
      }
      empty.hidden = true;
      content.hidden = false;

      const last = combined[0];
      // Carrega a polyline conforme a fonte — Garmin tem endpoint próprio
      // (antes só buscava p/ Strava, então o mapa sumia quando a atividade mais
      // recente vinha do Garmin, que vence a deduplicação).
      try {
        if (last.fonte === 'garmin') {
          await detalhesGarmin([last.id]);
          last.polyline = _detalhes.get(String(last.id))?.polyline;
          last.mapaErro = mapaFalhou(last.id);
        } else {
          const detail = await window.Api.get(`/strava/activity/${last.id}`);
          last.polyline = detail?.polyline;
        }
      } catch (_) {
        // Caminho da Strava: aqui a causa é comprovadamente falha de busca,
        // e engolir isso era o que fazia o card mentir "sem mapa".
        last.mapaErro = true;
      }

      // Estes não filtram por ano (dados recentes): última atividade, semana
      // vs. semana passada e volume de treino das últimas 12 semanas.
      renderLastActivity(last);
      renderWeek(bucketByWeek(combined));
      renderVolumeTraining(combined);

      // KPIs + Volume Mensal + lista: filtrados pelo ano (default = mais recente).
      _histAll = combined;
      const anos = [...new Set(combined.map(a => parseDT(a.inicio).getFullYear()))]
        .filter(y => isFinite(y)).sort((a, b) => b - a);
      _histYear = anos[0] ?? 'all';
      _histMonth = 'all';        // o ano abre inteiro; o mês é escolha explícita
      renderYearChips();
      renderMonthChips();
      applyYearFilter();
    } catch (err) {
      console.error('[activities]', err);
      empty.textContent = 'Falha ao carregar atividades.';
      empty.hidden = false;
      content.hidden = true;
    }
  }

  // ── Revisão de auto-registros (Fase 4.6c) ─────────────────────
  function fmtTimeShort(s) {
    if (!s) return '—';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}h${String(m).padStart(2,'0')}` : `${m}min`;
  }

  function renderReview() {
    const card = $('review-card');
    const list = $('review-list');
    const countEl = $('review-count');
    if (!card || !list) return;

    const log = (window.Storage && Storage.getTrainingLog) ? Storage.getTrainingLog() : [];
    // Utils.dataLocalISO, não toISOString().slice(0,10): aquele resolve em UTC e,
    // entre 21h e meia-noite no fuso de SP, devolve o dia SEGUINTE — o corte de
    // 7 dias saltava um dia e sumia com o item mais antigo da revisão. BUG-#88.
    const cutoff = window.Utils.dataLocalISO(new Date(Date.now() - 7 * 86400_000));
    // Itens com payload.bike preenchido por sync (fonte != manual) E nao confirmados manualmente
    const items = log
      .filter(e => e.data >= cutoff)
      .filter(e => e.payload?.bike && e.payload.bike.fonte && e.payload.bike.fonte !== 'manual')
      .filter(e => e.payload?.manual !== true)
      .sort((a, b) => b.data.localeCompare(a.data));

    if (countEl) countEl.textContent = items.length;
    if (items.length === 0) { card.hidden = true; return; }
    card.hidden = false;

    const esc = window.esc || (s => String(s || ''));
    list.innerHTML = items.map(e => {
      const b = e.payload.bike || {};
      const fonte = esc(b.fonte || '');
      const dataFmt = new Date(e.data + 'T12:00:00').toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: 'short' });
      return `
        <div class="review-item" data-id="${esc(e.id)}">
          <div class="review-item-info">
            <div class="review-item-date">${esc(dataFmt)} <span class="source-badge source-${fonte}">${fonte}</span></div>
            <div class="review-item-metrics">
              ${isFinite(b.km) && b.km > 0 ? `<span><strong>${b.km}</strong> km</span>` : ''}
              ${isFinite(b.tempoMovS) && b.tempoMovS > 0 ? `<span><strong>${fmtTimeShort(b.tempoMovS)}</strong></span>` : ''}
              ${isFinite(b.elevM) && b.elevM > 0 ? `<span><strong>${Math.round(b.elevM)}</strong> m</span>` : ''}
              ${isFinite(b.fcMedia) && b.fcMedia > 0 ? `<span><strong>${Math.round(b.fcMedia)}</strong> bpm</span>` : ''}
            </div>
          </div>
          <div class="review-item-actions">
            <button type="button" class="btn btn-sm btn-primary" data-act="confirm" title="Travar como definitivo">
              <i class="fa-solid fa-check"></i>
            </button>
            <button type="button" class="btn btn-sm btn-ghost" data-act="edit" title="Editar manualmente">
              <i class="fa-solid fa-pen"></i>
            </button>
            <button type="button" class="btn btn-sm btn-danger" data-act="discard" title="Descartar (remove bike e bloqueia re-import)">
              <i class="fa-solid fa-trash"></i>
            </button>
          </div>
        </div>`;
    }).join('');

    list.querySelectorAll('.review-item').forEach(el => {
      const id = el.dataset.id;
      el.querySelector('[data-act="confirm"]').onclick = () => reviewConfirm(id);
      el.querySelector('[data-act="edit"]').onclick    = () => reviewEdit(id);
      el.querySelector('[data-act="discard"]').onclick = () => reviewDiscard(id);
    });
  }

  function reviewConfirm(id) {
    const entry = Storage.getTrainingLog().find(e => e.id === id);
    if (!entry) return;
    const newPayload = { ...(entry.payload || {}), manual: true };
    Storage.updateTrainingEntry(id, { payload: newPayload });
    if (window.toast) window.toast('Confirmado — sync futuro não sobrescreverá');
    renderReview();
    if (window.Rides?.render) Rides.render();
  }

  function reviewEdit(id) {
    const entry = Storage.getTrainingLog().find(e => e.id === id);
    if (!entry) return;
    if (window.TrainingLog?.openMarkTrainingModal) {
      TrainingLog.openMarkTrainingModal(entry.data);
    }
  }

  async function reviewDiscard(id) {
    const ok = await window.Modals.confirm({
      title: 'Descartar este registro?',
      message: 'A bike sairá deste dia e o sync não voltará a importá-la.',
      confirmLabel: 'Descartar',
      danger: true,
    });
    if (!ok) return;
    const entry = Storage.getTrainingLog().find(e => e.id === id);
    if (!entry) return;
    const tipos = (entry.tipos || []).filter(t => t !== 'bike');
    const newPayload = { ...(entry.payload || {}), bike: null, bikeDiscarded: true };
    if (tipos.length === 0) {
      // Sem tipos, remove a entrada inteira
      Storage.deleteTrainingEntry(id);
    } else {
      Storage.updateTrainingEntry(id, { tipos, payload: newPayload });
    }
    if (window.toast) window.toast('Registro descartado', { kind: 'success' });
    renderReview();
    if (window.Rides?.render) Rides.render();
  }

  // ── Volume de treino (Fase 5c) ──────────────────────────────────
  let _weeklyChart = null, _zoneChart = null;
  // Guarda de render única (#207); era um `_zoneToken` próprio.
  const _guardaZona = window.RenderGuard.criar('zona-fc');

  function renderVolumeTraining(acts) {
    const card = $('volume-training-card');
    if (!card || !window.Chart) return;
    if (!acts || acts.length === 0) { card.hidden = true; return; }

    card.hidden = false;

    // Janela de 12 semanas: tudo no card (stats, barras e zonas) usa o mesmo
    // recorte, coerente com o título. acts pode vir com ~3 anos (days=1095).
    const now = new Date();
    const firstWeekStart = weekStart(new Date(now.getTime() - 11 * 7 * 86400_000));
    const acts12 = acts.filter(a => parseDT(a.inicio) >= firstWeekStart);

    // KM e tempo totais (das 12 semanas)
    const totalKm   = acts12.reduce((s, a) => s + (a.distanciaKm || 0), 0);
    const totalMovS  = acts12.reduce((s, a) => s + (a.tempoMovS || 0), 0);
    const totalElevM = acts12.reduce((s, a) => s + (a.elevacaoM || 0), 0);
    const h = Math.floor(totalMovS / 3600), m = Math.floor((totalMovS % 3600) / 60);

    const statsEl = $('volume-training-stats');
    if (statsEl) {
      statsEl.innerHTML =
        `<div class="vt-stat"><strong>${Math.round(totalKm).toLocaleString('pt-BR')} km</strong><span>total</span></div>` +
        `<div class="vt-stat"><strong>${h}h${String(m).padStart(2,'0')}</strong><span>em movimento</span></div>` +
        `<div class="vt-stat"><strong>${Math.round(totalElevM).toLocaleString('pt-BR')} m</strong><span>elevação</span></div>` +
        `<div class="vt-stat"><strong>${acts12.length.toLocaleString('pt-BR')}</strong><span>atividades</span></div>`;
    }

    // Volume por semana (12 semanas): km + nº de atividades + elevação
    const weeks = [];
    for (let i = 11; i >= 0; i--) {
      const ws = weekStart(new Date(now.getTime() - i * 7 * 86400_000));
      const we = new Date(ws.getTime() + 7 * 86400_000);
      const label = ws.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }).replace('.', '');
      const inWeek = acts12.filter(a => { const d = parseDT(a.inicio); return d >= ws && d < we; });
      const km   = inWeek.reduce((s, a) => s + (a.distanciaKm || 0), 0);
      const elev = inWeek.reduce((s, a) => s + (a.elevacaoM || 0), 0);
      weeks.push({ label, km: +km.toFixed(1), count: inWeek.length, elev: Math.round(elev) });
    }

    const kmCanvas = $('weeklyKmChart');
    if (kmCanvas) {
      window.ChartBase.destruirEm(kmCanvas);   // #206
      _weeklyChart = new Chart(kmCanvas, {
        data: {
          labels: weeks.map(w => w.label),
          datasets: [
            {
              type: 'bar', label: 'Distância (km)',
              data: weeks.map(w => w.km),
              backgroundColor: 'rgba(198,241,53,0.5)',
              // Borda âmbar na última barra (semana em curso, parcial); verde-limão nas demais.
              borderColor: weeks.map((_, i) => i === weeks.length - 1 ? window.ChartBase.cor('amber') : window.ChartBase.cor('lime')),
              borderWidth: 1, borderRadius: 4, yAxisID: 'y', order: 3,
            },
            {
              type: 'bar', label: 'Atividades',
              data: weeks.map(w => w.count),
              backgroundColor: 'rgba(236,58,139,0.45)', borderColor: window.ChartBase.cor('magenta'),
              borderWidth: 1, borderRadius: 4, yAxisID: 'yCount', order: 2,
            },
            {
              type: 'line', label: 'Elevação (m)',
              data: weeks.map(w => w.elev),
              borderColor: window.ChartBase.cor('amber'), backgroundColor: 'rgba(245,213,35,0.15)',
              borderWidth: 2, pointRadius: 3, pointBackgroundColor: window.ChartBase.cor('amber'),
              tension: 0.3, fill: false, yAxisID: 'yElev', order: 1,
            },
          ],
        },
        options: {
          responsive: true, maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { display: true, labels: { color: '#9299a8', boxWidth: 12, padding: 12, font: { size: 11 } } },
            tooltip: { ...TOOLTIP_STYLE, callbacks: { label: (ctx) => {
              const v = ctx.parsed.y;
              const emCurso = ctx.dataIndex === weeks.length - 1;
              if (ctx.dataset.label === 'Distância (km)') return `${v} km` + (emCurso ? ' (semana em curso)' : '');
              if (ctx.dataset.label === 'Elevação (m)')   return `${v} m`;
              return `${v} atividade${v === 1 ? '' : 's'}`;
            } } },
          },
          scales: {
            y:      { beginAtZero: true, position: 'left',  ticks: { color: '#9299a8', callback: v => v + ' km' }, grid: { color: '#252830' } },
            yElev:  { beginAtZero: true, position: 'right', ticks: { color: window.ChartBase.cor('amber'), callback: v => v + ' m' }, grid: { drawOnChartArea: false } },
            yCount: { display: false, beginAtZero: true },
            x:      { ticks: { color: '#9299a8', maxRotation: 45 }, grid: { display: false } },
          },
        },
      });
    }

    // Distribuição por zona FC — tempo real em zona (Garmin), mesmo padrão do
    // INSIGHTS e do Perfil. Fire-and-forget (não bloqueia stats/barras).
    renderZoneDist();
  }

  // Doughnut de zonas FC por TEMPO real em zona (segundos do Garmin), via
  // /garmin/zone-distribution. Reflete os picos (Z5 aparece) — ao contrário de
  // classificar o pedal inteiro pela FC média. Janela de 12 semanas (84 dias).
  // fmtZoneTime virou Utils.fmtDuracaoCurta na #188: era a única das quatro
  // roscas de zona com o formato hora+minuto (o certo), e foi promovida a
  // fonte única — de quebra, ganhou o carry que faltava (7199s dava "1h60").

  async function renderZoneDist() {
    const zoneCanvas = $('zoneDistChart');
    if (!zoneCanvas || !window.Chart) return;
    // Fallback do window.FC_ZONES (a fonte real). As cores saem dos tokens do
    /* O `FC_ZONES_FALLBACK` que vivia aqui foi APAGADO (#364), e não era só
       duplicação de limiar: ele tinha as cores TROCADAS em relação à fonte —
       Z2 saía verde e Z3 âmbar, enquanto `utils.js` define Z2 amarelo (#f5d523)
       e Z3 verde (#22c55e). Ou seja, se o `utils.js` falhasse em carregar, o
       gráfico não ficava só com limiar velho: ele COLORIA A ZONA ERRADA, que é
       pior do que não desenhar.
       `js/utils.js` é carregado antes deste arquivo (index.html:1733 contra
       :1770), então o fallback nunca foi exercido em produção — era risco
       guardado, não proteção. Sem a fonte, a tela avisa e não desenha. */
    const ZONES = (window.FC_ZONES || []).filter(z => z.max !== Infinity); // Z1..Z5
    if (!ZONES.length) {
      console.error('[activities] FC_ZONES ausente — gráfico de zona não desenhado (#364)');
      return;
    }

    const meuRender = _guardaZona.novo();
    let dist = null;
    try { dist = await window.Api.get('/garmin/zone-distribution?days=84'); } catch (_) {}
    if (!meuRender.valido()) return; // um render mais novo já assumiu
    const seg   = (dist && dist.segundosPorZona) || [];
    const total = (dist && dist.totalSegundos) || 0;

    window.ChartBase.destruirEm(zoneCanvas); _zoneChart = null;   // #206
    if (!total) {
      zoneCanvas.parentElement.innerHTML = '<div class="vt-chart-label">Distribuição por zona FC</div><div style="color:var(--muted2);font-size:12px;padding:20px 0;text-align:center;">Sem dados de zona de FC do Garmin nas últimas 12 semanas.</div>';
      return;
    }

    const data = seg.slice(0, 5);
    const COR_LEGENDA = window.ChartBase.cor('muted2');
    _zoneChart = new Chart(zoneCanvas, {
      type: 'doughnut',
      data: {
        labels: ZONES.map(z => z.label),
        datasets: [{ data, backgroundColor: ZONES.map(z => z.color), borderWidth: 0 }],
      },
      options: {
        responsive: true, maintainAspectRatio: false,
        // `cutout` igual ao das outras três roscas do app (#266): esta era a
        // única sem, e saía como pizza cheia no meio de um padrão de donut.
        cutout: '62%',
        plugins: {
          legend: {
            position: 'right',
            labels: {
              /* ⚠️ `labels.color` NÃO pinta o texto quando há `generateLabels`
                 próprio. O Chart.js 4.4 desenha com
                 `ctx.fillStyle = legendItem.fontColor` (item a item, sem cair
                 para `labels.color`), então item sem `fontColor` entrega
                 `undefined` ao canvas — que IGNORA valor inválido e mantém a cor
                 anterior do contexto. É o alçapão do BUG-099 noutra porta, e foi
                 por isso que a legenda ficou escura na v2.12.60 e não melhorou
                 quando troquei o token na v2.12.62: `color` nunca chegou a valer.
                 Por isso `fontColor` vai em CADA item, logo abaixo.

                 `muted2` e não `muted` porque a legenda deixou de ser uma chave
                 ("Z1") e passou a carregar dado ("Z1 · 34% · 4h12") a 11px:
                 conteúdo pede o token de leitura — #c4ccd4 dá 10,98 de contraste
                 sobre `--surface`, contra 5,87 do `--muted`. */
              color: COR_LEGENDA, boxWidth: 12, font: { size: 11 },
              // #274 — a legenda passa a dizer % e tempo. O dado já existia, mas
              // só no tooltip: era preciso passar o mouse em cada fatia para ler
              // o que cabia ao lado, e no celular isso é pior ainda. A conta mora
              // em Utils.fmtZonaFC, usada também pelo tooltip logo abaixo —
              // duas cópias da mesma conta foi como o app chegou a três cores de
              // grade diferentes (BUG-099).
              generateLabels: (chart) => chart.data.labels.map((lbl, i) => {
                const cor = chart.data.datasets[0].backgroundColor[i];
                return {
                  text: `${lbl} · ${window.Utils.fmtZonaFC(chart.data.datasets[0].data[i], total)}`,
                  // `fontColor` é o que de fato pinta o TEXTO (ver acima);
                  // `fillStyle`/`strokeStyle` pintam só o quadradinho da zona.
                  fontColor: COR_LEGENDA,
                  /* `hidden` tem de vir do CHART, não ser cravado: é dele que
                     sai o risco no texto do item oculto — a lib desenha com
                     `{strikethrough: legendItem.hidden}`. Com `false` fixo, o
                     clique escondia a fatia (o `onClick` padrão chama
                     `toggleDataVisibility`) mas o rótulo continuava intacto, ao
                     contrário das outras três roscas do app, que usam o
                     `generateLabels` PADRÃO e por isso já faziam certo. */
                  hidden: !chart.getDataVisibility(i),
                  fillStyle: cor, strokeStyle: cor, lineWidth: 0, index: i,
                };
              }),
            },
          },
          tooltip: { ...TOOLTIP_STYLE, callbacks: {
            label: c => `${c.label}: ${window.Utils.fmtZonaFC(c.raw, total)}`,
          } },
        },
      },
    });
  }

  // ──────────────────────────────────────────────────────────────
  // Últimas 5 atividades (Fase 9.1)
  // ──────────────────────────────────────────────────────────────
  const _last5Maps = new Map(); // id → { map: L.Map, bounds: L.LatLngBounds } (para destruir/refitBounds)
  // Guarda de render única (#207). Esta era a cópia MAIS completa — a única
  // que também checava `isConnected` —, e virou o comportamento padrão do
  // helper: `valido(no)` cobre geração e presença no DOM.
  const _guardaLast5 = window.RenderGuard.criar('last5');
  let _last5Page  = 0;          // página atual (0-based)
  let _last5Data  = [];         // atividades completas do ano selecionado (para paginação)

  // Ganho de Endurance por DIA (delta do endurance_score diário da Garmin).
  // NB: a API não expõe contribuição por atividade — o valor é a variação do
  // score do dia; havendo mais de uma atividade na data, reflete o ganho do dia.
  let _enduranceDelta = {};     // 'YYYY-MM-DD' → delta (inteiro, pode ser < 0)
  function buildEnduranceDeltas(scores) {
    _enduranceDelta = {};
    const rows = (Array.isArray(scores) ? scores : [])
      .filter(s => s && s.data && s.endurance_score != null)
      .sort((a, b) => a.data.localeCompare(b.data));
    let prev = null;
    for (const r of rows) {
      if (prev != null) _enduranceDelta[r.data] = r.endurance_score - prev;
      prev = r.endurance_score;
    }
  }
  function enduranceMetaHtml(dateStr) {
    const day = (dateStr || '').slice(0, 10);
    const d = _enduranceDelta[day];
    if (d == null || d === 0) return '';
    const sign = d > 0 ? '+' : '−';
    const cls  = d > 0 ? 'up' : 'down';
    // O delta é diário (uma leitura Garmin/dia); com 2+ atividades no mesmo dia o
    // ganho é do dia inteiro, não de cada pedal — sufixa "(dia)" p/ não parecer dobrado (BUG-048).
    const multiDia = (_last5Data || []).filter(a => a && (a.data || '').slice(0, 10) === day).length > 1;
    return ` · <span class="last5-endurance ${cls}">${sign}${Math.abs(d)} Endurance${multiDia ? ' (dia)' : ''}</span>`;
  }

  function l5Km(v)    { return (v == null || !isFinite(v)) ? '—' : v.toFixed(1).replace('.', ',') + ' km'; }
  function l5Hm(s)    {
    if (!s || !isFinite(s)) return '—';
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    return h > 0 ? `${h}h${String(m).padStart(2, '0')}` : `${m}min`;
  }
  function l5Elev(v)  { return (v == null || !isFinite(v)) ? '—' : Math.round(v) + ' m'; }
  function l5Fc(v)    { return (v == null || !isFinite(v)) ? '—' : Math.round(v) + ' bpm'; }
  function l5Kcal(v)  { return (v == null || !isFinite(v)) ? '—' : Math.round(v) + ' kcal'; }
  function l5Rpm(v)   { return (v == null || !isFinite(v)) ? '—' : Math.round(v) + ' rpm'; }
  function l5Watts(v) { return (v == null || !isFinite(v)) ? '—' : Math.round(v) + ' W'; }
  function l5DataLong(iso) {
    try {
      const d = new Date(iso + (iso.includes('T') ? '' : 'T12:00:00'));
      return d.toLocaleDateString('pt-BR', { weekday: 'short', day: '2-digit', month: 'short' });
    } catch { return iso; }
  }

  // Pizza de distribuição de tempo por zona de FC (item 5).
  // Reusa as cores de window.FC_ZONES (Z1..Z5 → índices 0..4).
  // Usa conic-gradient (sem canvas/Chart.js) para caber no card.
  function renderZonePie(zones) {
    const list = (zones || []).filter(z => (z.segundos || 0) > 0);
    const total = list.reduce((s, z) => s + (z.segundos || 0), 0);
    if (!total) return '<div class="last5-zones-empty">Sem dados de zona de FC nesta atividade.</div>';
    const COLORS = window.FC_ZONES || ['blue', 'green', 'amber', 'red', 'purple']
      .map((n) => ({ color: window.ChartBase.cor(n) }));
    const colorFor = (z) => (COLORS[(z.zona || 1) - 1] || {}).color || 'var(--muted2)';
    let acc = 0;
    const stops = list.map(z => {
      const start = acc;
      acc += (z.segundos / total) * 100;
      return `${colorFor(z)} ${start.toFixed(2)}% ${acc.toFixed(2)}%`;
    }).join(', ');
    const legend = list.map(z => {
      const pct = Math.round((z.segundos / total) * 100);
      return `<span class="last5-zone-key"><span class="last5-zone-dot" style="background:${colorFor(z)}"></span>Z${z.zona} ${pct}%</span>`;
    }).join('');
    return `<div class="last5-zones-label">Distribuição por zona de FC</div>
      <div class="last5-zone-pie-wrap">
        <div class="last5-zone-pie" style="background:conic-gradient(${stops})"></div>
        <div class="last5-zone-legend">${legend}</div>
      </div>`;
  }

  function renderLast5(acts) {
    const card = $('last5-card');
    const list = $('last5-list');
    if (!card || !list) return;

    _last5Data = acts || [];

    const PAGE_SIZE  = 5;
    const total      = _last5Data.length;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    _last5Page       = Math.min(_last5Page, totalPages - 1);
    const page       = _last5Page;

    // Token deste render — promises em voo de renders antigos serão descartadas
    const meuRender = _guardaLast5.novo();

    // Destrói mapas anteriores para evitar leak
    _last5Maps.forEach(({ map }) => { try { map.remove(); } catch (_) {} });
    _last5Maps.clear();

    const top5 = _last5Data.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
    if (top5.length === 0) { card.hidden = true; return; }
    card.hidden = false;

    const esc = window.esc || (s => String(s || ''));
    list.innerHTML = top5.map((a, i) => {
      const mapId = `last5-map-${i}`;
      const stats = `
        <div class="last5-stat"><strong>${l5Km(a.distanciaKm)}</strong><span>distância</span></div>
        <div class="last5-stat"><strong>${l5Hm(a.tempoMovS)}</strong><span>tempo</span></div>
        <div class="last5-stat"><strong>${l5Elev(a.elevacaoM)}</strong><span>elevação</span></div>
        <div class="last5-stat"><strong>${l5Fc(a.fcMedia)}</strong><span>FC média</span></div>
        <div class="last5-stat"><strong>${l5Kcal(a.calorias)}</strong><span>calorias</span></div>
        <div class="last5-stat"><strong>${a.wattsAvg ? l5Watts(a.wattsAvg) : l5Rpm(a.cadenciaAvg)}</strong><span>${a.wattsAvg ? 'potência' : 'cadência'}</span></div>
      `;
      const fonte = a.fonte ? `<span class="source-badge source-${esc(a.fonte)}">${esc(a.fonte)}</span>` : '';
      return `
        <div class="last5-item">
          <div id="${mapId}" class="last5-map"></div>
          <div class="last5-body">
            <div class="last5-title">${esc(a.nome || 'Atividade')} ${fonte}</div>
            <div class="last5-meta">${esc(l5DataLong(a.data))} · ${esc(a.tipo || 'Ride')}${enduranceMetaHtml(a.data)}</div>
            <div class="last5-stats">${stats}</div>
            ${a.fonte === 'garmin' && a.fcMedia ? `<div class="last5-zones" id="last5-zones-${i}"></div>` : ''}
          </div>
        </div>`;
    }).join('');

    /* Pinta o mini-mapa de uma das 5 a partir da polyline codificada. */
    const pintarMapa = (a, i, enc, erro) => {
      const mapEl = document.getElementById(`last5-map-${i}`);
      if (!mapEl) return;
      if (!meuRender.valido(mapEl)) return;
      // Sem Leaflet a função saía SEM marcar nada, deixando uma caixa de
      // 130px vazia e muda — o mesmo silêncio da #299, em outro lugar.
      if (!window.L) { mapEl.classList.add('no-map'); return; }
      if (erro) { mapEl.classList.add('map-erro'); mapEl.innerHTML = AVISO_MAPA; return; }
      if (!enc) { mapEl.classList.add('no-map'); return; }
      const pts = decodePolyline(enc);
      if (!pts.length) { mapEl.classList.add('no-map'); return; }
      const map = L.map(mapEl, {
        zoomControl: false, attributionControl: false,
        dragging: false, scrollWheelZoom: false, doubleClickZoom: false,
      });
      L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 18 }).addTo(map);
      const color = window.ChartBase.cor(a.fonte === 'garmin' ? 'garmin' : 'strava');
      const line = L.polyline(pts, { color, weight: 3 }).addTo(map);
      const bounds = line.getBounds();
      map.fitBounds(bounds, { padding: [8, 8] });
      _last5Maps.set(`${a.fonte}:${a.id}`, { map, bounds });
    };

    /* UMA requisição para zonas + polylines das atividades Garmin do página
       (#212). Antes eram duas por atividade — 10 de 14 requisições da seção.
       O `detalhesGarmin` pede só os ids que ainda não estão no mapa, então a
       atividade mais recente, já buscada no `load`, não é pedida de novo. */
    const idsGarmin = top5.filter((a) => a.fonte === 'garmin').map((a) => a.id);
    detalhesGarmin(idsGarmin).then(() => {
      if (!meuRender.valido()) return;
      top5.forEach((a, i) => {
        if (a.fonte !== 'garmin') return;
        const det = _detalhes.get(String(a.id));
        if (a.fcMedia) {
          const zEl = document.getElementById(`last5-zones-${i}`);
          if (zEl && zEl.isConnected) zEl.innerHTML = renderZonePie(det && det.zones);
        }
        pintarMapa(a, i, det && det.polyline, mapaFalhou(a.id));
      });
    });

    // Strava segue por atividade: endpoint próprio, e são poucas no histórico.
    top5.forEach((a, i) => {
      if (a.fonte === 'garmin') return;
      window.Api.get(`/strava/activity/${a.id}`)
        .then((res) => pintarMapa(a, i, res?.polyline, false))
        .catch((err) => {
          if (!meuRender.valido()) return;
          console.warn('[last5] polyline Strava falhou', a.id, err);
          // Aqui a causa é sabida: a busca falhou. Dizer "sem mapa" seria
          // afirmar algo sobre a atividade que não se mediu.
          const el = document.getElementById(`last5-map-${i}`);
          if (el) { el.classList.add('map-erro'); el.innerHTML = AVISO_MAPA; }
        });
    });

    // Paginação
    const pag = $('last5-pagination');
    if (pag) {
      if (totalPages <= 1) {
        pag.hidden = true;
      } else {
        pag.hidden = false;
        pag.innerHTML = `
          <button class="last5-pag-btn" id="last5-prev" ${page === 0 ? 'disabled' : ''}>&#8249;</button>
          <span class="last5-pag-info">${page + 1} / ${totalPages}</span>
          <button class="last5-pag-btn" id="last5-next" ${page >= totalPages - 1 ? 'disabled' : ''}>&#8250;</button>`;
        $('last5-prev').onclick = () => { _last5Page = Math.max(0, _last5Page - 1); renderLast5(_last5Data); };
        $('last5-next').onclick = () => { _last5Page = Math.min(totalPages - 1, _last5Page + 1); renderLast5(_last5Data); };
      }
    }
  }

  // Re-renderiza tiles dos mapas Leaflet (necessário quando os containers
  // foram criados em uma seção display:none — o Leaflet inicia com 0x0 e
  // os tiles só aparecem após invalidateSize() depois que a seção fica visível).
  function refreshMaps() {
    try { if (_map) _map.invalidateSize(); } catch (_) {}
    _last5Maps.forEach(({ map, bounds }) => {
      try {
        map.invalidateSize();
        if (bounds) map.fitBounds(bounds, { padding: [8, 8] });
      } catch (_) {}
    });
  }

  // Expor o trigger principal
  async function loadAndRender() {
    // Chart.js (3 gráficos) e Leaflet (mapa da última + até 5 das recentes)
    // sob demanda — v2.12.32. Em paralelo: são independentes.
    await Promise.all([
      window.LazyLib?.chart().catch((e) => console.warn('[atividades] Chart.js', e)),
      window.LazyLib?.leaflet().catch((e) => console.warn('[atividades] Leaflet', e)),
    ]);
    await load();
    renderReview();
  }

  window.Activities = { load: loadAndRender, renderReview, renderVolumeTraining, renderLast5, refreshMaps };
})();
