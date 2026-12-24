/* ═══════════════════════════════════════════════════════════════════════
   TREINO IA — seção desktop, Plano de Treino Semanal (IDEIA-7, Issue #1).
   Layout 1A do handoff (treino_bike_docs/handoff_treino_ia/desktop): grid
   de 7 colunas (semana) + painel de detalhe do dia selecionado, com perfil
   de esforço (blocos por zona de FC) e segmentos de RPE.

   Cor de zona vem de window.FC_ZONES (js/utils.js, z1..z6) — fonte única
   de verdade de cor por zona no app. A distribuição semanal (resumo no
   topo) usa as 3 categorias já estabelecidas pelo Comparativo de Desempenho
   (js/comparative-performance.js: Resistência/Limiar lático/Esforço
   máximo) — granularidade mais grossa, apropriada pra um resumo da semana;
   o perfil de esforço de cada dia usa as 6 zonas finas, apropriado pra
   mostrar a estrutura real do treino.

   Totais da semana (volume, treinos, descanso, % por zona) são SEMPRE
   calculados aqui a partir de `dias[].blocos` — nunca pedidos à IA.

   Gatilho por DOIS caminhos: o botão "Gerar novo plano" daqui e o job
   automático diário das 6h (#136/#160, server/scheduler.js) — esta nota
   afirmou "sem job automático" até 15/12/2026, e o job existe desde a #136.
   Sem expiração por tempo, mas o plano é julgado VENCIDO pelas datas que
   carrega: planoCobreSemanaAtual no backend e a mesma conta aqui (#160).
═══════════════════════════════════════════════════════════════════════ */
(function () {

  /* Guarda de render (#376). O router chama `load()` a cada entrada na seção, SEM
     cache — duas entradas rápidas deixam duas cargas em voo e quem termina por
     último pinta. O caso concreto que a revisão achou é pior: o GET do `load()`
     pode chegar DEPOIS de `gerar()` ter mostrado o plano recém-gerado, e o PLANO
     VELHO COBRE O NOVO. O usuário clica em Gerar, vê o plano novo, e ele some
     sozinho — sem erro no console. */
  const _guardaPlano = window.RenderGuard.criar('weekly-training-plan');
  const $ = (id) => document.getElementById(id);
  // O fallback nunca escapa menos — mesma regra e mesmo corpo do
  // js/mobile/shell.js:7-11, que é o gêmeo desta tela. Aqui o fallback
  // devolvia a string CRUA até 15/12/2026: latente (js/utils.js carrega antes,
  // index.html:1702 vs :1744), mas divergente de um arquivo que se diz espelho
  // — e é esta tela que renderiza texto livre vindo de um LLM.
  const esc = window.esc || ((s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;'));

  /* Constantes e regras puras do plano MUDARAM para js/core/treino-plano.js
     na #208 — eram oito constantes e quatro funções duplicadas byte a byte
     entre esta tela e a gêmea. Os aliases mantêm os usos sem toque. */
  const TP = window.TreinoPlano;
  const DIAS_SEMANA = TP.DIAS_SEMANA;
  const DOW_LABEL = TP.DOW_LABEL;
  const DIA_FULL = TP.DIA_FULL;
  const LABEL_TIPO = TP.LABEL_TIPO;

  // z1..z6 → mesmos tokens CSS de window.FC_ZONES (js/utils.js).
  const ZONA_VAR = TP.ZONA_VAR;
  // Resumo semanal: granularidade grossa, mesma de js/comparative-performance.js.
  const CATEGORIA_LABELS = TP.CATEGORIA_LABELS;
  const CATEGORIA_CORES = TP.CATEGORIA_CORES;
  const ZONA_CATEGORIA = TP.ZONA_CATEGORIA;

  function corZonaVar(zona) { return ZONA_VAR[zona] || '--muted'; }
  function fmtData(iso) {
    try { return new Date(iso + 'T12:00:00').toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }).replace('.', ''); }
    catch (_) { return iso; }
  }
  // `gerado_em` vem do SQLite como "YYYY-MM-DD HH:MM:SS" (CURRENT_TIMESTAMP,
  // sempre UTC), sem indicador de fuso — alguns engines de JS interpretam
  // esse formato como hora local, dando um horário errado. Normaliza pra
  // ISO com "Z" explícito antes de formatar, e exibe em UTC (não no fuso
  // do navegador) pra bater sempre com o que está no banco.
  // #158: delega no helper único de js/utils.js. Havia QUATRO cópias desta
  // função e elas divergiram: duas rotulavam " UTC" (certo, mas ilegível) e
  // duas liam o timestamp do SQLite como hora local, mostrando 3h errado sem
  // nenhum rótulo. Utils.fmtDataHoraLocal resolve as duas no mesmo lugar.
  function fmtDataHora(iso) { return Utils.fmtDataHoraLocal(iso); }
  function rotuloProvider(payload) {
    if (!payload.provider || !payload.model) return '';
    const nome = payload.provider === 'gemini' ? 'Gemini' : 'Groq';
    return ' · via ' + nome + ' · ' + payload.model;
  }

  let _dados = null;   // payload atual: { objetivo, dias }
  let _geradoEm = null;
  let _selIdx = 0;     // índice 0=segunda..6=domingo
  let _hoje = null;

  const diasOrdenados = () => TP.diasOrdenados(_dados.dias);

  const proximoTreinoIdx = (dias, i) => TP.proximoTreinoIdx(dias, i);

  // Cor de destaque do dia: longão sempre lime (acento, igual ao handoff);
  // descanso sempre muted; demais tipos = cor da zona com mais minutos.
  const tipoCorVar = (dia) => TP.tipoCorVar(dia);

  function blocosHTML(blocos) {
    return (blocos || []).map((b) => {
      const op = /aquec|desaq/i.test(b.rotulo || '') ? '.6' : '1';
      return `<span style="flex-grow:${Math.max(1, b.min)};height:${Math.round((b.intensidade || 0) * 100)}%;background:var(${corZonaVar(b.zona)});opacity:${op}"></span>`;
    }).join('');
  }

  function blocosLegendaTexto(blocos) {
    return (blocos || []).map((b) => (b.rotulo ? b.rotulo + ' ' : '') + b.min + '′').join(' · ');
  }

  function diaCardHTML(dia, i, selIdx) {
    const selected = i === selIdx;
    const classes = ['tia-day'];
    if (dia.descanso) classes.push('is-rest');
    if (selected) classes.push('is-selected');
    const hoje = dia.data === _hoje;
    const head = `<div class="tia-day-head">
      <div><div class="tia-day-dow">${esc(DOW_LABEL[dia.dia])}</div><div class="tia-day-date">${esc(fmtData(dia.data))}</div></div>
      ${hoje ? '<span class="tia-day-today">HOJE</span>' : ''}
    </div>`;

    if (dia.descanso) {
      return `<div class="${classes.join(' ')}" role="button" aria-pressed="${selected}" tabindex="0" data-idx="${i}">
        ${head}
        <div class="tia-day-rest-body"><i class="fa-solid fa-bed"></i><span class="tia-day-rest-label">DESCANSO</span></div>
        <p class="tia-day-resumo">${esc(dia.resumo)}</p>
      </div>`;
    }

    const rpeHi = dia.rpe[1];
    const chipClass = rpeHi >= 7 ? 'tia-rpe-chip tia-rpe-chip--hi' : 'tia-rpe-chip';
    return `<div class="${classes.join(' ')}" role="button" aria-pressed="${selected}" tabindex="0" data-idx="${i}">
      ${head}
      <div class="tia-day-type" style="color:var(${tipoCorVar(dia)})">${esc(LABEL_TIPO[dia.tipo] || dia.tipo)}</div>
      <div class="tia-day-duration">${dia.duracaoMin}<small>MIN</small></div>
      <span class="${chipClass}">RPE ${dia.rpe[0]}–${dia.rpe[1]}</span>
      <p class="tia-day-resumo tia-day-resumo--train">${esc(dia.resumo)}</p>
      <div class="tia-miniprofile">${blocosHTML(dia.blocos)}</div>
    </div>`;
  }

  function detailHTML(dia, next) {
    const hoje = dia.data === _hoje;
    const dayPill = hoje ? `Hoje · ${DIA_FULL[dia.dia]}` : `${DIA_FULL[dia.dia]} · ${fmtData(dia.data)}`;
    const dayPillClass = hoje ? 'tia-pill tia-pill--day-today' : 'tia-pill tia-pill--day';
    const tipoLabel = LABEL_TIPO[dia.tipo] || dia.tipo;
    const corVar = tipoCorVar(dia);
    const hlA = dia.descanso ? 'DIA DE' : dia.titulo.a;
    const hlB = dia.descanso ? 'DESCANSO' : dia.titulo.b;

    const bodyHTML = dia.descanso
      ? `<div class="tia-rest-tips">
          <div class="tia-rest-tip"><i class="fa-solid fa-bed"></i>Sono de qualidade</div>
          <div class="tia-rest-tip"><i class="fa-solid fa-person-walking"></i>Caminhada leve opcional</div>
          <div class="tia-rest-tip"><i class="fa-solid fa-droplet"></i>Hidratação e alimentação</div>
        </div>`
      : `<div>
          <div class="tia-effort"><div class="tia-effort-line"></div>${blocosHTML(dia.blocos)}</div>
          <div class="tia-effort-legend"><span>0′</span><span style="text-align:center">${esc(blocosLegendaTexto(dia.blocos))}</span><span>${dia.duracaoMin}′</span></div>
        </div>`;

    const durVal = dia.descanso ? '0' : (dia.duracaoMin >= 60 ? String(dia.duracaoMin / 60).replace('.', ',') : String(dia.duracaoMin));
    const durUnit = dia.descanso ? 'MIN' : (dia.duracaoMin >= 60 ? 'H' : 'MIN');
    const rpeShow = dia.descanso ? '0' : `${dia.rpe[0]}–${dia.rpe[1]}`;
    const rpeHi = dia.rpe[1];
    const rpeSegs = Array.from({ length: 10 }, (_, k) => {
      let bg = 'var(--border)';
      if (!dia.descanso && k < rpeHi) bg = rpeHi >= 7 ? (k < 4 ? 'var(--blue)' : 'var(--red)') : `var(${corVar})`;
      return `<span class="tia-rpe-seg" style="background:${bg}"></span>`;
    }).join('');

    return `
      <div class="tia-detail-left">
        <div class="tia-pills">
          <span class="${dayPillClass}">${esc(dayPill)}</span>
          <span class="tia-pill" style="background:color-mix(in srgb, var(${corVar}) 16%, transparent);color:var(${corVar})">${esc(tipoLabel)}</span>
        </div>
        <div class="tia-title">${esc(hlA)} <span style="color:var(${corVar})">${esc(hlB)}</span></div>
        <p class="tia-desc">${esc(dia.descricao)}</p>
        ${bodyHTML}
      </div>
      <div class="tia-detail-right">
        <div class="tia-side-card"><div class="tia-side-label">Duração</div><div class="tia-side-value">${esc(durVal)}<small>${durUnit}</small></div></div>
        <div class="tia-side-card">
          <div class="tia-side-label">Esforço percebido</div>
          <div class="tia-side-value">${esc(rpeShow)}<small>/10</small></div>
          <div class="tia-rpe-grid">${rpeSegs}</div>
        </div>
        <div class="tia-side-card tia-next-card" data-next="1">
          <div class="tia-side-label"><span>Próximo treino</span><i class="fa-solid fa-arrow-right"></i></div>
          <div class="tia-next-label">${esc(DIA_FULL[next.dia])} · ${esc(LABEL_TIPO[next.tipo] || next.tipo)}</div>
          <div class="tia-next-sub" style="color:var(${tipoCorVar(next)})">${next.descanso ? 'Descanso' : next.duracaoMin + '′ · RPE ' + next.rpe[0] + '–' + next.rpe[1]}</div>
        </div>
      </div>
    `;
  }

  function resumoSemanaHTML(dias) {
    const volumeMin = dias.reduce((s, d) => s + (d.duracaoMin || 0), 0);
    const treinos = dias.filter((d) => !d.descanso).length;
    const descansoCount = 7 - treinos;
    const volumeH = Math.round((volumeMin / 60) * 10) / 10;

    const porCategoria = [0, 0, 0];
    dias.forEach((d) => (d.blocos || []).forEach((b) => { porCategoria[ZONA_CATEGORIA[b.zona] ?? 0] += b.min; }));
    const totalZona = porCategoria.reduce((a, b) => a + b, 0);
    const pct = porCategoria.map((v) => (totalZona ? Math.round((v / totalZona) * 100) : 0));

    const barraHTML = CATEGORIA_LABELS.map((_, i) => (pct[i] > 0 ? `<span style="width:${pct[i]}%;background:${CATEGORIA_CORES[i]}"></span>` : '')).join('');
    const legendaHTML = totalZona
      ? CATEGORIA_LABELS.map((lbl, i) => (pct[i] > 0 ? `<span><span class="tia-zonabar-dot" style="background:${CATEGORIA_CORES[i]}"></span>${esc(lbl)} ${pct[i]}%</span>` : '')).join('')
      : '<span>Sem dados de zona.</span>';

    return `
      <div class="tia-stat"><div class="tia-stat-label tia-stat-label--accent">Objetivo da semana</div><p class="tia-objetivo-text">${esc(_dados.objetivo)}</p></div>
      <div class="tia-stat"><div class="tia-stat-label">Volume</div><div class="tia-stat-value">${volumeH}<small>H</small></div></div>
      <div class="tia-stat"><div class="tia-stat-label">Treinos</div><div class="tia-stat-value">${treinos}</div></div>
      <div class="tia-stat"><div class="tia-stat-label">Descanso</div><div class="tia-stat-value" style="color:var(--muted)">${descansoCount}</div></div>
      <div class="tia-stat">
        <div class="tia-stat-label">Distribuição de zonas</div>
        <div class="tia-zonabar">${barraHTML}</div>
        <div class="tia-zonabar-legend">${legendaHTML}</div>
      </div>
    `;
  }

  function render() {
    const body = $('treino-ia-body');
    if (!body || !_dados) return;
    const dias = diasOrdenados();
    if (dias.length !== 7) { mostrarVazio('Plano incompleto — gere um novo.'); return; }
    if (_selIdx < 0) _selIdx = 6;
    if (_selIdx > 6) _selIdx = 0;
    const sel = dias[_selIdx];
    const nextIdx = proximoTreinoIdx(dias, _selIdx);
    const next = dias[nextIdx];
    // #160: o plano "ativo" não é necessariamente o plano DESTA semana. Quando
    // a geração automática falha, o anterior continua com ativo=1 e a tela o
    // exibia como ATUAL — em 2026-11-09 isso significou mostrar um plano de
    // 02/11–08/11, com os sete dias no passado, como se fosse o da semana.
    // Compara pela segunda-feira, usando a MESMA função que o backend usou
    // para gravar as datas (Utils.segundaDaSemanaISO).
    const vencido = dias[0].data !== Utils.segundaDaSemanaISO();
    const weekLabel = `Semana · ${fmtData(dias[0].data)}–${fmtData(dias[6].data)}`;

    body.innerHTML = `
      ${vencido ? `
      <div class="tia-vencido" role="status">
        <i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i>
        <div>
          <strong>Este plano cobre ${esc(fmtData(dias[0].data))}–${esc(fmtData(dias[6].data))}</strong>
          <span>Não há plano para a semana atual.</span>
        </div>
        <button type="button" class="btn btn-primary btn-sm" id="tia-gerar-semana">Gerar plano desta semana</button>
      </div>` : ''}
      <div class="tia-summary">${resumoSemanaHTML(dias)}</div>
      <div class="tia-week-label"><span>${esc(weekLabel)}</span><span class="tia-week-hint"><i class="fa-solid fa-hand-pointer"></i> Clique em um dia para ver o detalhe</span></div>
      <div class="tia-week"><div class="tia-week-grid">${dias.map((d, i) => diaCardHTML(d, i, _selIdx)).join('')}</div></div>
      <div class="tia-detail">
        <div class="tia-detail-stripe"></div>
        <div class="tia-detail-caret" style="left:calc(${((_selIdx + 0.5) / 7) * 100}% - 8px)"></div>
        ${detailHTML(sel, next)}
      </div>
      <div class="tia-footer">
        <span>Gerado em ${esc(fmtDataHora(_geradoEm))}${esc(rotuloProvider(_dados))}</span>
        <span style="display:flex;gap:8px">
          <button type="button" class="tia-chevron" id="tia-prev-day"><i class="fa-solid fa-chevron-left"></i></button>
          <button type="button" class="tia-chevron" id="tia-next-day"><i class="fa-solid fa-chevron-right"></i></button>
        </span>
      </div>
    `;

    body.querySelectorAll('.tia-day').forEach((el) => {
      const ir = () => { _selIdx = parseInt(el.dataset.idx, 10); render(); };
      el.addEventListener('click', ir);
      el.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); ir(); } });
    });
    body.querySelector('[data-next="1"]')?.addEventListener('click', () => { _selIdx = nextIdx; render(); });
    $('tia-prev-day')?.addEventListener('click', () => { _selIdx = (_selIdx + 6) % 7; render(); });
    $('tia-next-day')?.addEventListener('click', () => { _selIdx = (_selIdx + 1) % 7; render(); });
    // #160: o CTA do aviso reusa o botão Gerar do cabeçalho em vez de duplicar
    // a lógica de geração (que trata estado de carregando, erro e refresh).
    $('tia-gerar-semana')?.addEventListener('click', () => $('treino-ia-btn-gerar')?.click());
  }

  function mostrarVazio(msg) {
    const empty = $('treino-ia-empty');
    const body = $('treino-ia-body');
    if (!empty || !body) return;
    empty.hidden = false;
    if (msg) empty.textContent = msg;
    body.hidden = true;
    _dados = null;
  }

  function mostrarResultado(payload, geradoEm) {
    const empty = $('treino-ia-empty');
    const body = $('treino-ia-body');
    if (!empty || !body) return;
    empty.hidden = true;
    body.hidden = false;
    _dados = payload;
    _geradoEm = geradoEm;
    const _h = new Date();
    _hoje = window.Utils.dataLocalISO(_h);   // #151 — fonte única (local, não UTC)
    const dias = diasOrdenados();
    // Seleciona pelo dia-da-semana real (não pela data exata): o plano pode
    // estar cacheado com as datas da semana em que foi gerado, então casar por
    // data falharia e cairia sempre em SEG. O highlight is-today segue por _hoje.
    const dowNome = DIAS_SEMANA[(_h.getDay() + 6) % 7]; // domingo=0 → índice 6
    const idxHoje = dias.findIndex((d) => d.dia === dowNome);
    _selIdx = idxHoje >= 0 ? idxHoje : 0;
    render();
  }

  // ── Navegação por teclado (só quando a seção está visível) ─────────────
  function onKeydown(e) {
    if (!_dados) return;
    const section = $('treino-ia');
    if (!section || section.style.display === 'none') return;
    if (e.key === 'ArrowLeft') { _selIdx = (_selIdx + 6) % 7; render(); }
    else if (e.key === 'ArrowRight') { _selIdx = (_selIdx + 1) % 7; render(); }
  }

  // ── Intake + geração (perfil, insumos, POST) ────────────────────────────
  const perfilCompleto = (u) => TP.perfilCompleto(u);

  // Insumos 100% calculados no frontend — a IA nunca recebe dados brutos pra
  // recalcular (ADR-0002/0004, mesma regra da Análise de Performance).
  async function montarInsumos(u) {
    /* A falha PROPAGA (#377). Antes: `.catch(() => ({ items: [] }))`, e lista
       vazia é indistinguível de "não há atividades" — o plano era pedido ao LLM
       com CTL/ATL/TSB zerados e VIRAVA O PLANO ATIVO, sem aviso. Uma chamada
       PAGA com insumo falso, gravando um plano ruim, e nada denunciava.
       O `catch` do `gerar()` é quem trata: ele já mostra toast e não grava nada.
       ⚠️ O Insights já se protegia com `if (items.length && fcMax)` — esta tela
       era a que faltava. */
    const unified = await window.UnifiedActivities.get(365);
    const activities = (unified && unified.items) || [];
    // #291 — `Metrics.calcFCMax(u)`, não `u.fcMax` cru. O campo nunca é
    // gravado (não há input em formulário nenhum), então o cru era `undefined`
    // e `calcTSBMetrics` devolvia {0,0,0}: o plano era pedido com "CTL: 0".
    // A estimativa 220−idade é a mesma que Insights, Sugestão de Treino e
    // Desempenho já usam — esta tela era a única fora do padrão.
    const fcMax = window.Metrics.calcFCMax(u);
    /* Sem FC máxima não há como calcular carga: `calcTSBMetrics` devolve zeros e
       o plano sai com os mesmos insumos falsos (#377). `perfilCompleto` não exige
       `dataNascimento`, então este caso chega até aqui. Abortar é mais honesto
       que pagar uma chamada para receber um plano baseado em nada. */
    if (!fcMax) {
      const err = new Error('Cadastre sua data de nascimento no Perfil para gerar o plano (FC máxima).');
      err.semInsumo = true;
      throw err;
    }
    const { ctl, atl, tsb } = window.Metrics.calcTSBMetrics(activities, fcMax);

    // ⚠️ `ensure` antes de ler (BUG-103): a fatia `weights` saiu do boot na #216
    // e o router não a garante na seção de Treino. Sem isto, gerar o plano sem
    // ter passado por Perfil mandava `tendenciaPeso: null` para a IA — insumo a
    // menos, em silêncio, num prompt que custa chamada de provedor.
    await window.Storage?.ensure(['weights'])?.catch(() => []);
    const pesoAnalise = window.WeightStats.weightAnalysis(u, window.Storage.getWeights());
    const tendenciaPeso = pesoAnalise.ok ? { taxaKgSem: pesoAnalise.taxaKgSem, msg: pesoAnalise.msg } : null;

    const calib = fcMax ? await window.Api.get('/garmin/calibration?fcMax=' + fcMax).catch(() => null) : null;
    const limiares = calib ? {
      zonaAltaMinPct: calib.zonaAltaMinPct,
      tssRecuperacaoIgnorada: calib.tssRecuperacaoIgnorada,
      tsbSobrecarga: calib.tsbSobrecarga,
      fallback: calib.fallback,
    } : null;

    // #287 — o FORMATO real, pela mesma função que o job usa
    // (ActivityStats.executionShape via server/utils/core-modules.js).
    const execucaoReal = window.ActivityStats.executionShape(activities);
    // #288 — contexto que o app já coletava e nunca chegava ao prompt:
    // aderência ao plano anterior, prontidão e estado de treino da Garmin.
    // As três agregações são as MESMAS que o job usa (WeightStats.Fatigue via
    // server/utils/core-modules.js) — a #289 fechou a divergência entre os
    // dois produtores e não vale reabri-la.
    const [planoResp, prontRows, statusRows] = await Promise.all([
      window.Api.get('/weekly-training-plan').catch(() => null),
      window.Api.get('/garmin/training-readiness?days=7').catch(() => []),
      window.Api.get('/garmin/training-status?days=7').catch(() => []),
    ]);

    let aderencia = null;
    if (planoResp && planoResp.ok && planoResp.payload) {
      const corte = window.Utils.dataLocalISO(new Date(Date.now() - 28 * 86400000));
      const janela = activities.filter((a) => (a.data || '') >= corte);
      const d = window.WeightStats.adherenceDisplay(planoResp.payload, janela, 4);
      if (d.ok) aderencia = { pct: d.pct, planejado: d.planejado, realizado: d.realizado };
    }
    const prontidao = window.Fatigue.readinessWindow(prontRows, 7);
    const estadoTreino = window.Fatigue.trainingStatusWindow(statusRows, 7);

    return { ctl, atl, tsb, tendenciaPeso, limiares, execucaoReal, aderencia, prontidao, estadoTreino };
  }

  async function gerar() {
    // Assume a geração: um `load()` em voo que chegar depois NÃO pode pintar por
    // cima do plano novo (#376).
    _guardaPlano.novo();
    const btn = $('treino-ia-btn-gerar');
    if (!btn || btn.disabled) return;
    const u = window.Storage.getUser();

    if (!perfilCompleto(u)) {
      window.toast?.('Complete suas preferências de Treino no perfil antes de gerar um plano', { kind: 'error' });
      window.openProfileModal?.();
      return;
    }

    const original = btn.innerHTML;
    btn.disabled = true;
    btn.setAttribute('aria-busy', 'true');
    btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Gerando…';

    try {
      const insumos = await montarInsumos(u);
      // O backend lê o perfil (objetivos/dias/duração/...) direto do perfil já
      // validado no banco — o corpo do POST só leva `insumos`.
      const resp = await window.Api.post('/weekly-training-plan', { insumos });
      if (resp && resp.ok) {
        mostrarResultado(resp.payload, resp.geradoEm);
        window.toast?.('Plano gerado');
      }
    } catch (err) {
      console.error('[weekly-training-plan]', err);
      /* Falta de insumo é ACIONÁVEL pelo usuário (#377): a mensagem diz o que
         fazer, então vai em toast além do painel — sem isto ela ficaria só no
         corpo da tela, onde é fácil não ver depois de clicar em Gerar. */
      if (err && err.semInsumo) {
        window.toast?.(err.message, { kind: 'error' });
        mostrarVazio(err.message);
        return;
      }
      const corpo = err && err.body;
      if (corpo && corpo.cache) {
        mostrarResultado(corpo.cache.payload, corpo.cache.geradoEm);
        window.toast?.('Não foi possível gerar um novo plano agora — mostrando o último salvo', { kind: 'error' });
      } else {
        mostrarVazio((corpo && corpo.error) || err.message || 'Plano indisponível no momento.');
      }
    } finally {
      btn.disabled = false;
      btn.removeAttribute('aria-busy');
      btn.innerHTML = original;
    }
  }

  // ── Popup "Planos anteriores" (Modals.open) ─────────────────────────────
  // Selecionar reativa o plano (ativo=1, desativa o atual); excluir e
  // "limpar histórico" nunca tocam no plano ativo — a API já garante isso
  // (server/services/weekly-training-plan.js), aqui só desabilita os
  // controles pra não dar a falsa impressão de que dá pra tentar.
  // #137: Excluir fica desabilitado no ATIVO e no FAVORITADO. Os dois
  // invariantes vivem no SQL de excluirPlano(); aqui só desabilita o controle
  // pra não dar a falsa impressão de que dá pra tentar.
  // #160: `ativo` significa "é o plano que o app está usando", não "é o plano
  // desta semana". Quando a geração automática falha, o anterior segue ativo e
  // rotulá-lo ATUAL afirma algo falso. O rótulo passa a depender das DATAS.
  // `semanaInicio` vem do backend (lerHistorico) porque o histórico não carrega
  // os 7 dias de cada item; se vier nulo (payload corrompido), não arrisca
  // rótulo nenhum.
  function badgeSemanaHTML(it) {
    if (!it.ativo) return '';
    if (!it.semanaInicio) return ' <span class="tia-hist-badge">ATUAL</span>';
    return it.semanaInicio === Utils.segundaDaSemanaISO()
      ? ' <span class="tia-hist-badge">ATUAL</span>'
      : ' <span class="tia-hist-badge tia-hist-badge-velho">SEMANA PASSADA</span>';
  }

  function historicoLinhaHTML(it) {
    const naoExcluivel = it.ativo || it.favorito;
    const tituloExcluir = it.ativo ? 'O plano atual não pode ser excluído'
                        : it.favorito ? 'Desfavorite antes de excluir' : 'Excluir este plano';
    return `<div class="tia-hist-row" data-id="${it.id}">
      <div class="tia-hist-info">
        <div class="tia-hist-data">${esc(fmtDataHora(it.geradoEm))}${badgeSemanaHTML(it)}</div>
        <div class="tia-hist-objetivo">${esc(it.objetivo || '(sem objetivo registrado)')}</div>
      </div>
      <div class="tia-hist-actions">
        <button type="button" class="btn btn-ghost btn-sm tia-hist-fav" data-act="favorito"
                aria-pressed="${it.favorito ? 'true' : 'false'}"
                title="${it.favorito ? 'Remover dos favoritos' : 'Favoritar — protege de exclusão e do teto de 30'}"
                aria-label="${it.favorito ? 'Remover dos favoritos' : 'Favoritar plano'}"
          ><i class="fa-${it.favorito ? 'solid' : 'regular'} fa-star"></i></button>
        <button type="button" class="btn btn-ghost btn-sm" data-act="selecionar" ${it.ativo ? 'disabled' : ''}>Selecionar</button>
        <button type="button" class="btn btn-danger btn-sm" data-act="excluir" ${naoExcluivel ? 'disabled' : ''}
                title="${esc(tituloExcluir)}">Excluir</button>
      </div>
    </div>`;
  }

  // #137: estado de paginação do modal. Vive no módulo porque o modal é
  // remontado inteiro a cada troca de página (abrirHistorico re-renderiza).
  let _histPagina = 1;

  async function buscarHistorico(pagina) {
    const resp = await window.Api.get('/weekly-training-plan/historico?page=' + pagina)
      .catch(() => ({ ok: false }));
    if (!resp || !resp.ok) return { itens: [], total: 0, pagina: 1, totalPaginas: 1 };
    return resp;
  }

  function paginacaoHTML({ pagina, totalPaginas, total }) {
    if (totalPaginas <= 1) return '';
    return `<div class="tia-hist-pag" style="display:flex;align-items:center;justify-content:center;gap:12px;margin-top:14px;">
      <button type="button" class="btn btn-ghost btn-sm" id="tia-hist-prev" ${pagina <= 1 ? 'disabled' : ''}
              aria-label="Página anterior"><i class="fa-solid fa-chevron-left"></i></button>
      <span style="color:var(--muted2);font-size:13px;">Página ${pagina} de ${totalPaginas} · ${total} plano(s)</span>
      <button type="button" class="btn btn-ghost btn-sm" id="tia-hist-next" ${pagina >= totalPaginas ? 'disabled' : ''}
              aria-label="Próxima página"><i class="fa-solid fa-chevron-right"></i></button>
    </div>`;
  }

  function historicoBodyHTML(resp) {
    const itens = resp.itens || [];
    // "Limpar histórico" só faz sentido se houver algo que ele de fato apague:
    // o ativo e os favoritados sobrevivem (#137).
    const temApagavel = itens.some((it) => !it.ativo && !it.favorito);
    const lista = itens.length
      ? itens.map(historicoLinhaHTML).join('')
      : '<p style="color:var(--muted2);">Nenhum plano gerado ainda.</p>';
    return `
      <div style="display:flex;justify-content:flex-end;margin-bottom:12px;">
        <button type="button" class="btn btn-danger btn-sm" id="tia-hist-limpar" ${temApagavel ? '' : 'disabled'}
                title="Preserva o plano atual e os favoritados">Limpar histórico</button>
      </div>
      <div id="tia-hist-lista" style="display:flex;flex-direction:column;gap:10px;">${lista}</div>
      ${paginacaoHTML(resp)}
    `;
  }

  function wireHistoricoModal(modal) {
    modal.querySelector('#tia-hist-limpar')?.addEventListener('click', async () => {
      const ok = await window.Modals.confirm({
        title: 'Excluir todos os planos anteriores?',
        message: 'O plano atual e os favoritados são preservados — só os demais inativos são excluídos.',
        confirmLabel: 'Limpar histórico',
        danger: true,
      });
      if (!ok) return;
      const resp = await window.Api.del('/weekly-training-plan/historico').catch(() => null);
      if (!resp || !resp.ok) { window.toast?.('Falha ao limpar histórico', { kind: 'error' }); return; }
      window.toast?.(resp.excluidos + ' plano(s) excluído(s)');
      abrirHistorico(1);   // a lista encolheu — volta ao começo
    });

    // #137: paginação. Recarrega o modal inteiro — o histórico é curto (5 por
    // página) e remontar evita estado parcial entre página e lista.
    modal.querySelector('#tia-hist-prev')?.addEventListener('click', () => { abrirHistorico(_histPagina - 1); });
    modal.querySelector('#tia-hist-next')?.addEventListener('click', () => { abrirHistorico(_histPagina + 1); });

    modal.querySelectorAll('.tia-hist-row').forEach((row) => {
      const id = row.dataset.id;
      // #137: favoritar/desfavoritar — protege de exclusão e do teto de 30.
      row.querySelector('[data-act="favorito"]')?.addEventListener('click', async (ev) => {
        const btn = ev.currentTarget;
        const novo = btn.getAttribute('aria-pressed') !== 'true';
        btn.disabled = true;
        const resp = await window.Api.post('/weekly-training-plan/' + id + '/favorito', { favorito: novo })
          .catch(() => null);
        btn.disabled = false;
        if (!resp || !resp.ok) { window.toast?.('Falha ao favoritar', { kind: 'error' }); return; }
        window.toast?.(resp.favorito ? 'Plano favoritado' : 'Favorito removido');
        abrirHistorico(_histPagina);   // reflete o botão Excluir, que depende disto
      });
      row.querySelector('[data-act="selecionar"]')?.addEventListener('click', async () => {
        const resp = await window.Api.post('/weekly-training-plan/' + id + '/ativar', {}).catch(() => null);
        if (!resp || !resp.ok) { window.toast?.('Falha ao selecionar o plano', { kind: 'error' }); return; }
        window.Modals.close();
        mostrarResultado(resp.payload, resp.geradoEm);
        window.toast?.('Plano reativado');
      });
      row.querySelector('[data-act="excluir"]')?.addEventListener('click', async () => {
        const ok = await window.Modals.confirm({
          title: 'Excluir este plano?',
          confirmLabel: 'Excluir',
          danger: true,
        });
        if (!ok) return;
        const resp = await window.Api.del('/weekly-training-plan/' + id).catch(() => null);
        if (!resp || !resp.ok) { window.toast?.((resp && resp.error) || 'Falha ao excluir o plano', { kind: 'error' }); return; }
        window.toast?.('Plano excluído');
        abrirHistorico(_histPagina);
      });
    });
  }

  async function abrirHistorico(pagina = 1) {
    // Coercao defensiva: esta funcao ja foi ligada direto como handler de
    // clique, e um MouseEvent aqui viraria `?page=NaN`. Qualquer coisa que
    // nao seja inteiro >= 1 cai em 1.
    const n = Math.floor(Number(pagina));
    const resp = await buscarHistorico(Number.isFinite(n) && n >= 1 ? n : 1);
    // A página pedida pode não existir mais (último item da última página foi
    // excluído): o backend devolve lista vazia, então recua para a que existe.
    if (!resp.itens.length && resp.total > 0 && resp.pagina > resp.totalPaginas) {
      return abrirHistorico(resp.totalPaginas);
    }
    _histPagina = resp.pagina;
    window.Modals.open({
      tag: 'Treino',
      title: 'Planos anteriores',
      bodyHTML: historicoBodyHTML(resp),
      actions: [{ label: 'Fechar', kind: 'ghost', onClick: () => window.Modals.close() }],
      onMount: (modal) => wireHistoricoModal(modal),
    });
  }

  async function load() {
    const btn = $('treino-ia-btn-gerar');
    if (btn && !btn._wiredWeeklyTrainingPlan) {
      btn._wiredWeeklyTrainingPlan = true;
      btn.addEventListener('click', gerar);
    }
    const histBtn = $('treino-ia-historico-toggle');
    if (histBtn && !histBtn._wiredWeeklyTrainingPlan) {
      histBtn._wiredWeeklyTrainingPlan = true;
      // Arrow, NAO a referencia direta: abrirHistorico(pagina) passou a ter
      // parametro na #137, e addEventListener entregaria o MouseEvent como
      // numero de pagina — o historico abria em "Pagina null".
      histBtn.addEventListener('click', () => abrirHistorico(1));
    }
    if (!document._wiredWeeklyTrainingPlanKeydown) {
      document._wiredWeeklyTrainingPlanKeydown = true;
      document.addEventListener('keydown', onKeydown);
    }

    const meu = _guardaPlano.novo();
    try {
      const resp = await window.Api.get('/weekly-training-plan').catch(() => ({ ok: false }));
      // Um render mais novo assumiu (outra entrada na seção, ou um `gerar()` que
      // já pintou): descartar é a única resposta certa (#376).
      if (!meu.valido()) return;
      if (resp && resp.ok) {
        mostrarResultado(resp.payload, resp.geradoEm);
      } else {
        mostrarVazio();
      }
    } catch (err) {
      console.error('[weekly-training-plan]', err);
      mostrarVazio('Falha ao carregar o plano de treino.');
    }
  }

  window.WeeklyTrainingPlanUI = { load };
})();
