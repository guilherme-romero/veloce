/* ═══════════════════════════════════════════════════════════════════════
   PRÓXIMO TREINO — seção da IDEIA-1+2 (backlog). Mostra a Sugestão de
   Treino do momento, calculada por TrainingSuggestion (js/core/), a partir
   dos mesmos dados que a seção Insights já busca.

   Sem cache: recalcula a cada onEnter (decisão do design — regra é barata,
   não vale o risco de mostrar sugestão desatualizada logo após um sync).

   Fase 2 (IDEIA-1+2): busca também os limiares calibrados (GET
   /garmin/calibration, cache de 7 dias NO BACKEND) e repassa pro
   TrainingSuggestion/SuggestionHistory — se a chamada falhar, os dois caem
   nos limiares fixos originais (parâmetro opcional, sem quebrar nada).
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const $ = (id) => document.getElementById(id);

  // Mapa determinístico (categoria, token) → estado visual do card Veredito
  // (handoff_desempenho/README.md) — a cor/ícone é por ESTADO, não reaproveita
  // o token vermelho/âmbar/verde antigo (ex.: os dois estados "zona-alvo"
  // usam o mesmo fundo lima, diferenciados só pelo ícone).
  const ESTADOS_VEREDITO = {
    'recuperacao':       { label: 'Recuperação',               bg: 'var(--magenta)', icon: 'fa-bed' },
    'volume':            { label: 'Treino leve / manutenção',  bg: 'var(--amber)',   icon: 'fa-feather' },
    'zona-alvo:amber':   { label: 'Treino forte / intervalado', bg: 'var(--lime)',   icon: 'fa-bolt' },
    'zona-alvo:green':   { label: 'Treino normal',             bg: 'var(--lime)',    icon: 'fa-bicycle' },
  };

  function estadoVeredito(sug) {
    const chave = sug.categoria === 'zona-alvo' ? `zona-alvo:${sug.token}` : sug.categoria;
    return ESTADOS_VEREDITO[chave] || ESTADOS_VEREDITO['zona-alvo:green'];
  }

  // As 4 mensagens de TrainingSuggestion seguem o padrão "Motivo — Ação" —
  // divide sem inventar texto novo: título = ação (vira o H em caixa alta),
  // subtítulo = motivo. Sem "—" na mensagem (não deveria acontecer hoje),
  // tudo vira título.
  function splitMotivoAcao(msg) {
    const idx = msg.indexOf(' — ');
    if (idx === -1) return { subtitulo: '', titulo: msg };
    return { subtitulo: msg.slice(0, idx), titulo: msg.slice(idx + 3) };
  }

  const EMPTY_MSG_DEFAULT = 'Sincronize com o Garmin e treine por pelo menos 7 dias para ver a sugestão aqui.';

  /**
   * #292 — aderência ao PLANO, ao lado da de descanso. Gêmeo de
   * js/mobile/desempenho-mobile.js: o markup difere, a conta e a frase vêm
   * ambas de WeightStats.adherenceDisplay, que é onde elas não podem divergir.
   *
   * Reusa as atividades que a view JÁ carregou e filtra para a janela aqui —
   * a alternativa seria um segundo fetch de atividades, e o Promise.all acima
   * existe justamente para não ter isso.
   *
   * A janela vem de WeightStats.JANELA_ADERENCIA, a MESMA que o anel de
   * descanso usa logo acima — é o que permite ler um anel contra o outro.
   */
  async function renderAderenciaPlano(todasAtividades) {
    const ring  = $('desemp-plano-ring');
    const texto = $('desemp-plano-text');
    const vazio = $('desemp-plano-empty');
    if (!ring || !texto || !vazio) return;

    const janelaCfg = window.WeightStats.JANELA_ADERENCIA;
    const plano = await window.Api.get('/weekly-training-plan').catch(() => null);
    const corte = window.Utils.dataLocalISO(new Date(Date.now() - janelaCfg.dias * 86400000));
    const janela = (todasAtividades || []).filter((a) => (a.data || '') >= corte);
    const d = (plano && plano.ok)
      ? window.WeightStats.adherenceDisplay(plano.payload, janela, janelaCfg.semanas)
      : { ok: false };

    if (!d.ok) {
      ring.hidden = true; texto.hidden = true; vazio.hidden = false;
      return;
    }
    ring.hidden = false;
    ring.style.background = `conic-gradient(var(--lime) 0 ${d.pctAnel}%, var(--border) ${d.pctAnel}% 100%)`;
    const pct = $('desemp-plano-pct');
    if (pct) pct.textContent = d.pct + '%';
    texto.hidden = false;
    texto.textContent = d.texto;
    vazio.hidden = true;
  }

  async function load() {
    const empty   = $('proximo-treino-empty');
    const content = $('proximo-treino-content');
    if (!empty || !content) return;

    empty.textContent = EMPTY_MSG_DEFAULT;

    try {
      // fcMax precisa vir antes do Promise.all — a calibração (Fase 2) é
      // buscada por fcMax na query string, já que o backend não replica o
      // cálculo de idade/FCM do perfil (Storage já está carregado no boot).
      const user  = window.Storage ? Storage.getUser() : {};
      const fcMax = window.Metrics.calcFCMax(user);

      const [unified, health, zoneDist, calibracao] = await Promise.all([
        window.UnifiedActivities.get(180).catch(() => ({ items: [] })),
        // 104 dias: os 60 originais + margem pro Cruzamento sugestão×execução.
        // A janela de EXIBIÇÃO dele encolheu para 4 semanas (JANELA_ADERENCIA),
        // mas a busca NÃO acompanha: fatigueIndex monta a baseline de HRV com
        // os 35 dias anteriores a cada dia analisado, então 28 dias de janela
        // ainda exigem ~63 de histórico — e os 104 continuam servindo os outros
        // blocos da tela que leem o mesmo array. Não muda o card de Sugestão do
        // dia, que só lê os primeiros 7-14 itens.
        window.Api.get('/garmin/health?days=104').catch(() => []),
        // Mesma URL que o Insights pede — getCached corta a segunda ida (#214).
        window.Api.getCached('/garmin/zone-distribution?days=30').catch(() => null),
        // Limiares calibrados (Fase 2) — sem fcMax não há o que calibrar;
        // se falhar, os módulos caem nos limiares fixos (parâmetro opcional).
        fcMax ? window.Api.get('/garmin/calibration?fcMax=' + fcMax).catch(() => null) : Promise.resolve(null),
      ]);

      const activities = (unified && unified.items) || [];
      // Mesmo pré-processamento de insights.js: mais recente primeiro.
      const healthArr = Array.isArray(health) ? [...health].sort((a, b) => b.data.localeCompare(a.data)) : [];

      const limiares = calibracao ? {
        zonaAltaMinPct: calibracao.zonaAltaMinPct,
        tsbSobrecarga:  calibracao.tsbSobrecarga,
      } : undefined;

      const sug = window.TrainingSuggestion.suggest({
        activities, health: healthArr, zoneDist, fcMax, limiares,
      });

      if (!sug.ok) {
        empty.hidden = false;
        content.hidden = true;
        return;
      }
      empty.hidden = true;
      content.hidden = false;

      const estado = estadoVeredito(sug);
      const { titulo, subtitulo } = splitMotivoAcao(sug.msg);

      const verdict = $('desemp-verdict');
      if (verdict) verdict.style.background = estado.bg;
      const icon = $('desemp-verdict-icon');
      if (icon) icon.className = 'fa-solid ' + estado.icon;
      const categoriaEl = $('desemp-verdict-categoria');
      if (categoriaEl) categoriaEl.textContent = estado.label;
      const tituloEl = $('desemp-verdict-title');
      if (tituloEl) tituloEl.textContent = titulo.replace(/\.$/, '').toUpperCase();
      const subEl = $('desemp-verdict-sub');
      if (subEl) subEl.textContent = subtitulo;

      const limiarTss = calibracao ? calibracao.tssRecuperacaoIgnorada : undefined;
      // MESMA janela do anel de aderência ao plano (JANELA_ADERENCIA): os dois
      // ficam lado a lado e eram 90 dias × 4 semanas, o que convidava a
      // comparar períodos diferentes sem perceber.
      const janelaCfg = window.WeightStats.JANELA_ADERENCIA;
      const hist = window.SuggestionHistory.analyze({ activities, health: healthArr, fcMax, days: janelaCfg.dias, limiarTss });
      const ring   = $('desemp-adherence-ring');
      const texto  = $('desemp-adherence-text');
      const vazio  = $('desemp-adherence-empty');
      if (hist.ok) {
        if (ring) {
          ring.hidden = false;
          ring.style.background = `conic-gradient(var(--lime) 0 ${hist.percentual}%, var(--border) ${hist.percentual}% 100%)`;
        }
        const pct = $('desemp-adherence-pct');
        if (pct) pct.textContent = hist.percentual + '%';
        if (texto) {
          texto.hidden = false;
          texto.replaceChildren();
          texto.append('Você seguiu a recuperação em ');
          const strong = document.createElement('strong');
          strong.style.color = 'var(--text)';
          strong.textContent = `${hist.seguiu} de ${hist.total}`;
          // Em SEMANAS, igual ao card vizinho: as duas frases descrevem a
          // mesma janela e precisam dizê-la na mesma unidade, senão o leitor
          // tem de converter 28 dias em 4 semanas de cabeça para comparar.
          texto.append(strong, ` ocasiões nas últimas ${janelaCfg.semanas} semanas.`);
        }
        if (vazio) vazio.hidden = true;
      } else {
        if (ring) ring.hidden = true;
        if (texto) texto.hidden = true;
        if (vazio) vazio.hidden = false;
      }

      renderAderenciaPlano(activities);
    } catch (err) {
      console.error('[proximo-treino]', err);
      empty.textContent = 'Falha ao calcular a sugestão de treino.';
      empty.hidden = false;
      content.hidden = true;
    }
  }

  window.ProximoTreino = { load };
})();
