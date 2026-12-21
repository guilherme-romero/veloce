/* ═══════════════════════════════════════════════════════════════════════
   HEATMAP — heat-map de atividade dos últimos 90 dias (Fase 5a)
   Renderiza grid estilo GitHub contributions na seção Perfil.
   Cores: bike=teal, fisico=amber, alongamento=blue, multi=purple,
   vazio=surface2.
   Totais: % dias ativos, sequência atual e recorde em SEMANAS treinando
   (semana "vale" com ≥ 2 dias ativos; semana = domingo→sábado).
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const TIPO_COLOR = {
    bike:        'var(--teal)',
    fisico:      'var(--amber)',
    alongamento: 'var(--blue)',
    multi:       'var(--purple)',
    none:        'var(--surface2)',
  };

  const TIPO_DIM = {
    bike:        'var(--teal-dim)',
    fisico:      'var(--amber-dim)',
    alongamento: 'var(--blue-dim)',
    multi:       'var(--purple-dim)',
    none:        'var(--surface2)',
  };

  const WEEKDAY_LABELS = ['D', 'S', 'T', 'Q', 'Q', 'S', 'S']; // dom→sáb (domingo como início da semana)

  function buildDayMap() {
    const log = (window.Storage && Storage.getTrainingLog) ? Storage.getTrainingLog() : [];
    const map = {};
    log.forEach(e => {
      if (!map[e.data]) map[e.data] = { tipos: new Set(), payload: e.payload };
      (e.tipos || []).forEach(t => map[e.data].tipos.add(t));
      if (e.payload) map[e.data].payload = e.payload;
    });
    return map;
  }

  function dominantTipo(tipos) {
    const arr = [...tipos];
    if (arr.length === 0) return 'none';
    if (arr.length > 1)   return 'multi';
    return arr[0];
  }

  // Sequência por SEMANAS treinando (fonte única em Utils.calcTrainingStreak,
  // compartilhada com home.js): percorre TODAS as datas do training_log, não
  // só a janela de 91 dias exibida no grid.
  function calcStreaks(dayMap) {
    return window.Utils ? Utils.calcTrainingStreak(Object.keys(dayMap)) : { current: 0, record: 0 };
  }

  /* Selo de ofensiva (#304) — mesma sequência que os totais do heatmap logo
     abaixo mostram, em SEMANAS. A chama acende empilhando camadas: 2 semanas
     o contorno, 4 o laranja, 5+ o núcleo dourado; abaixo de 2 ela fica cinza
     em vez de sumir.

     Mora aqui, e não num módulo próprio, porque `current` já está calculado
     neste ponto: um segundo caminho que recalculasse a mesma coisa é como as
     13 cópias de `dataLocalISO` nasceram. */
  const FASES = [
    { min: 5, fase: 3 },
    { min: 4, fase: 2 },
    { min: 2, fase: 1 },
  ];

  function renderSelo(current) {
    const selo = document.getElementById('hist-streak');
    const num  = document.getElementById('hist-streak-num');
    if (!selo || !num) return;
    const fase = (FASES.find(f => current >= f.min) || { fase: 0 }).fase;
    selo.dataset.fase = String(fase);
    num.textContent   = String(current);
    const rotulo = `${current} semana${current === 1 ? '' : 's'} seguida${current === 1 ? '' : 's'}`;
    // Sem clique de propósito: a regra inteira cabe no rótulo acessível, e o
    // dado completo (sequência + recorde) já vive nos totais do heatmap.
    selo.title = `Ofensiva: ${rotulo}. Uma semana entra na conta com 2 ou mais dias de treino.`;
    selo.setAttribute('aria-label', selo.title);
    selo.hidden = false;
  }

  function render() {
    const card    = document.getElementById('heatmap-card');
    const grid    = document.getElementById('heatmap-grid');
    const wdEl    = document.getElementById('heatmap-weekdays');
    const totals  = document.getElementById('heatmap-totals');
    if (!card || !grid) return;

    const dayMap = buildDayMap();

    // Gera lista de 91 dias (hoje + 90 anteriores)
    const days = [];
    const today = new Date();
    today.setHours(12, 0, 0, 0);
    for (let i = 90; i >= 0; i--) {
      const d = new Date(today);
      d.setDate(d.getDate() - i);
      days.push(d.toISOString().slice(0, 10));
    }

    const ativos = days.filter(d => dayMap[d]).length;
    const pct    = Math.round((ativos / days.length) * 100);
    const { current, record } = calcStreaks(dayMap);

    /* O selo é atualizado ANTES do corte por "nenhum dia ativo": o heatmap sem
       dado não tem o que desenhar, mas o selo zerado tem — ele é o alvo. */
    renderSelo(current);

    if (ativos === 0) { card.style.display = 'none'; return; }
    card.style.display = '';

    // Totais
    totals.innerHTML =
      `<span class="heatmap-stat"><strong>${pct}%</strong> dias ativos</span>` +
      `<span class="heatmap-stat"><strong>${current}</strong> sem. seguidas</span>` +
      `<span class="heatmap-stat"><strong>${record}</strong> recorde (sem)</span>`;

    // Rótulos de dias da semana (coluna fixa à esquerda)
    wdEl.innerHTML = WEEKDAY_LABELS
      .map(l => `<div class="heatmap-wd">${l}</div>`)
      .join('');

    // Grid: primeira célula = início de semana (domingo) do dia mais antigo
    const firstDay = new Date(days[0] + 'T12:00:00');
    const startDow = firstDay.getDay(); // dom=0 … sáb=6 (domingo como início da semana)

    let html = '';
    // Células vazias antes do primeiro dia
    for (let p = 0; p < startDow; p++) {
      html += '<div class="heatmap-cell heatmap-cell-pad"></div>';
    }

    days.forEach(iso => {
      const entry = dayMap[iso];
      const tipo  = entry ? dominantTipo(entry.tipos) : 'none';
      const esc   = window.esc || (s => String(s || ''));
      const b     = entry?.payload?.bike;
      const label = new Date(iso + 'T12:00:00').toLocaleDateString('pt-BR', {
        weekday: 'short', day: '2-digit', month: 'short',
      });
      let tip = label;
      if (entry && entry.tipos.size) {
        tip += ' — ' + [...entry.tipos].map(t =>
          (window.TrainingLog?.TL_TYPES?.[t]?.label || t)
        ).join(', ');
      }
      if (b?.km)       tip += `\n${b.km} km`;
      if (b?.tempoMovS) tip += ` · ${Math.floor(b.tempoMovS/3600)}h${String(Math.floor((b.tempoMovS%3600)/60)).padStart(2,'0')}`;
      if (b?.fonte)    tip += ` (${b.fonte})`;
      const isToday = iso === days[days.length - 1];
      html += `<div class="heatmap-cell${isToday ? ' heatmap-today' : ''}" data-tipo="${tipo}" title="${esc(tip)}"></div>`;
    });

    // Células vazias DEPOIS do último dia — completa a última semana (coluna),
    // senão os dias futuros da semana atual ficam como buracos no grid.
    const trailing = (7 - ((startDow + days.length) % 7)) % 7;
    for (let p = 0; p < trailing; p++) {
      html += '<div class="heatmap-cell heatmap-cell-pad"></div>';
    }

    grid.innerHTML = html;
  }

  window.Heatmap = { render };
})();
