/* ═══════════════════════════════════════════════════════════════════════
   CORE / WEIGHT-STATS — análise de peso (regressão linear + previsão da
   meta), compartilhada pelo desktop (js/app.js#renderWeightAnalysis) e
   pela tela Perfil mobile (js/mobile/profile-mobile.js).

   Extraído VERBATIM de js/app.js na v2.8.0: a lógica é a mesma, só deixou
   de escrever direto no DOM. Quem chama decide como pintar o resultado —
   por isso `taxaPositiva` e `metaAtingida` são booleanos, nunca cores: as
   duas variantes divergem em --red/--yellow (ver css/mobile.css).

   Regras preservadas do original:
   - só pesagens tipo 'atual' entram;
   - múltiplas pesagens no mesmo dia viram a MÉDIA do dia (senão dois
     pontos em x=0 distorcem a regressão);
   - janela da regressão: dataInicioPlano → 180d → 90d → tudo, caindo para
     a próxima só enquanto houver menos de 3 pontos.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const DIA_MS = 86400000;

  /**
   * Pesagens 'atual' consolidadas por dia (média), em ordem cronológica.
   * @param  {Array} weights — Storage.getWeights()
   * @return {{data: string, peso: number}[]}
   */
  function dailyWeights(weights) {
    const raw = (weights || [])
      .filter(w => w && w.tipo === 'atual')
      .sort((a, b) => String(a.data).localeCompare(String(b.data)));

    const byDay = {};
    raw.forEach(w => {
      if (!byDay[w.data]) byDay[w.data] = [];
      byDay[w.data].push(w.peso);
    });

    return Object.entries(byDay)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([data, pesos]) => ({
        data,
        peso: pesos.reduce((s, p) => s + p, 0) / pesos.length,
      }));
  }

  /**
   * Análise completa. Devolve { ok: false } quando não há base para
   * calcular (menos de 2 pesagens, sem meta, ou regressão degenerada) —
   * exatamente os casos em que o desktop escondia o card.
   *
   * @param  {Object} user    — Storage.getUser()
   * @param  {Array}  weights — Storage.getWeights()
   */
  function weightAnalysis(user, weights) {
    const u = user || {};
    const allWeights = dailyWeights(weights);

    if (allWeights.length < 2 || !u.pesoMeta) return { ok: false };

    const planStart = u.dataInicioPlano || null;
    /* `Utils.dataLocalISO` (#410). Os dois cortes são comparados com `w.data`,
       que é dia LOCAL — derivá-los em UTC faz as duas pontas falarem fusos
       diferentes, e na borda da noite a janela ganha ou perde um dia de pesagem.
       Achado pela guarda de classe da própria #410, não pelos quatro testes que
       falhavam: nenhum deles exercitava este caminho. */
    const cutoff180 = window.Utils.dataLocalISO(new Date(Date.now() - 180 * DIA_MS));
    const cutoff90  = window.Utils.dataLocalISO(new Date(Date.now() - 90 * DIA_MS));

    let janela = planStart ? allWeights.filter(w => w.data >= planStart) : [];
    const planPts = janela.length;   // pesagens desde o início do plano
    if (janela.length < 3) janela = allWeights.filter(w => w.data >= cutoff180);
    if (janela.length < 3) janela = allWeights.filter(w => w.data >= cutoff90);
    if (janela.length < 3) janela = allWeights;

    const t0 = new Date(janela[0].data + 'T12:00:00').getTime();
    const pts = janela.map(w => ({
      x: (new Date(w.data + 'T12:00:00').getTime() - t0) / DIA_MS,
      y: w.peso,
    }));

    const n   = pts.length;
    const sx  = pts.reduce((s, p) => s + p.x, 0);
    const sy  = pts.reduce((s, p) => s + p.y, 0);
    const sxy = pts.reduce((s, p) => s + p.x * p.y, 0);
    const sx2 = pts.reduce((s, p) => s + p.x * p.x, 0);
    const denom = n * sx2 - sx * sx;
    if (denom === 0) return { ok: false };

    const slope      = (n * sxy - sx * sy) / denom;   // kg/dia
    const intercept  = (sy - slope * sx) / n;         // kg em x=0 (t0) — p/ o gráfico
    const taxaKgSem  = +(slope * 7).toFixed(2);       // negativo = perda
    const pesoAtual  = allWeights[allWeights.length - 1].peso;
    const faltam     = +(pesoAtual - u.pesoMeta).toFixed(1);

    // Direção do objetivo é fixada pelo peso no INÍCIO DA JANELA (a mesma
    // usada na regressão, que já prioriza dataInicioPlano → 180d → 90d →
    // tudo) vs a meta — não pela posição atual, nem pelo 1º registro de toda
    // a vida da conta (uma troca de objetivo anos atrás não deve definir a
    // direção de hoje). Se fosse pela posição atual, ultrapassar a meta de
    // perda (ex.: perder mais do que o combinado) faria o sistema concluir
    // "o objetivo agora é ganhar", e penalizar quem continua progredindo na
    // mesma direção.
    const inicial       = janela[0].peso;
    const objetivoGanho = u.pesoMeta > inicial;
    const metaAtingida  = objetivoGanho ? pesoAtual >= u.pesoMeta : pesoAtual <= u.pesoMeta;
    const faltamAbs      = Math.abs(faltam);
    // Normaliza "progresso bom" pra sempre ser > 0, independente da direção.
    const slopeAlvo      = objetivoGanho ? slope : -slope;

    let previsao = '—', semanas = '—', msg = '', diasNec = null;
    if (metaAtingida) {
      previsao = 'Meta atingida!';
      msg      = 'Parabéns! Você atingiu sua meta de peso.';
    } else if (slopeAlvo > 0) {
      const diasNecessarios = faltamAbs / Math.abs(slope);
      diasNec = diasNecessarios;
      const semsNec = Math.ceil(diasNecessarios / 7);
      previsao = new Date(Date.now() + diasNecessarios * DIA_MS)
        .toLocaleDateString('pt-BR', { month: 'short', year: 'numeric' });
      semanas  = String(semsNec);
      if (semsNec > 52)      msg = 'Taxa atual lenta — considere ajustar plano.';
      else if (semsNec > 26) msg = 'Progresso consistente — mantenha o ritmo!';
      else                   msg = `Meta em ~${semsNec} semanas no ritmo atual.`;
    } else if (planPts < 4) {
      msg = 'Poucos dados desde o início do plano — registre mais pesagens para estimar a previsão.';
    } else if (Math.abs(slope) < 0.01) {
      msg = objetivoGanho
        ? 'Peso estável — sem tendência de ganho no período.'
        : 'Peso estável — sem tendência de perda no período.';
    } else {
      msg = objetivoGanho
        ? 'Tendência de perda — revise alimentação e treinos.'
        : 'Tendência de ganho — revise alimentação e treinos.';
    }

    return {
      ok: true,
      slope, taxaKgSem, pesoAtual, faltam, faltamAbs, planPts,
      previsao, semanas, diasNec, msg, objetivoGanho,
      // Base da regressão exposta pro gráfico desenhar a mesma tendência que a
      // previsão usa (evita dois slopes divergentes): trend(x) = intercept +
      // slope * ((x - t0) / DIA_MS), x em ms.
      t0, intercept,
      // Semântica em vez de cor: progredir na direção do objetivo é "bom", e
      // cada variante escolhe o próprio token (lime/magenta).
      taxaPositiva: objetivoGanho ? taxaKgSem > 0 : taxaKgSem < 0,
      metaAtingida,
    };
  }

  /**
   * Aderência ao plano de treino: minutos realizados ÷ minutos planejados na
   * janela. Pura. @return {number|null} razão (0..1+) ou null se não dá pra medir.
   * @param {number} plannedWeeklyMin — soma de duracaoMin dos dias de treino do plano ativo
   * @param {number} realizedWindowMin — minutos pedalados (Garmin) na janela
   * @param {number} weeks — tamanho da janela em semanas (default 4)
   */
  function adherence(plannedWeeklyMin, realizedWindowMin, weeks = 4) {
    if (!plannedWeeklyMin || plannedWeeklyMin <= 0) return null;
    const planejado = plannedWeeklyMin * weeks;
    if (planejado <= 0) return null;
    return Math.max(0, realizedWindowMin || 0) / planejado;   // grampeia dado corrompido negativo
  }

  /**
   * Cenário "potencial" da previsão da meta (#92): escala o ritmo real pela
   * aderência (ritmo_potencial = ritmo_real × 1/aderência), com os 5
   * guarda-corpos. NUNCA substitui a previsão real — é um cenário otimista
   * ("se você cumprir 100% do plano"). Puro.
   * @param {Object} base — retorno de weightAnalysis({ok:true})
   * @param {{aderencia:number|null, pesoCorporal:number}} opts
   * @return {{mostra:boolean, motivo?:string, previsao?:string, semanas?:string,
   *           diasNec?:number, slopeAlvoPot?:number}}
   */
  function metaScenario(base, { aderencia, pesoCorporal } = {}) {
    if (!base || !base.ok) return { mostra: false };
    // 5. sem plano ativo / aderência não mensurável
    if (aderencia == null || !isFinite(aderencia)) return { mostra: false, motivo: 'sem-plano' };
    if (base.metaAtingida) return { mostra: false, motivo: 'meta-atingida' };
    // 2. aderência 0 (nenhum treino na janela)
    if (aderencia <= 0) return { mostra: false, motivo: 'sem-treino' };
    // 3. tendência real no sentido errado (não progride rumo à meta)
    const slopeAlvo = base.objetivoGanho ? base.slope : -base.slope; // >0 = progride
    if (slopeAlvo <= 0.0001) return { mostra: false, motivo: 'sentido-errado' };
    // 4. já cumpre/supera o plano — não há potencial a destravar
    if (aderencia >= 1) return { mostra: false, motivo: 'ja-cumpre' };

    let slopeAlvoPot = slopeAlvo / aderencia;
    // 1. cap fisiológico: 1%/semana do peso corporal → kg/dia. Sem peso válido
    // não dá pra limitar com segurança — não arrisca um cenário sem teto.
    const capKgDia = ((pesoCorporal || base.pesoAtual || 0) * 0.01) / 7;
    if (!(capKgDia > 0)) return { mostra: false, motivo: 'sem-peso' };
    slopeAlvoPot = Math.min(slopeAlvoPot, capKgDia);

    const diasNec = base.faltamAbs / slopeAlvoPot;
    /* ⚠️ A guarda do `null` aqui é a comparação ao lado, NÃO o `isFinite`:
       `isFinite(null)` é true, e quem barra é `null` coagir a 0 (#408).
       Remover a segunda metade por achá-la redundante reabre o defeito, e
       nenhum teste quebra — não há caso com `null` chegando aqui hoje. */
    if (!isFinite(diasNec) || diasNec <= 0) return { mostra: false };
    const semsNec = Math.ceil(diasNec / 7);
    const previsao = new Date(Date.now() + diasNec * DIA_MS)
      .toLocaleDateString('pt-BR', { month: 'short', year: 'numeric' });
    return { mostra: true, previsao, semanas: String(semsNec), diasNec, slopeAlvoPot };
  }

  /**
   * Minutos PLANEJADOS numa semana do plano ativo: soma `duracaoMin` dos dias
   * que não são descanso. Puro.
   *
   * Extraído na #292 porque esta conta estava copiada em js/app.js
   * (gatherAdherence) e js/mobile/profile-mobile.js (enrichScenario), e a
   * seção Desempenho ia virar a 3ª e a 4ª cópia. O I/O continua na borda de
   * cada tela — o que mora aqui é só a aritmética, que é o que não pode
   * divergir. Mesma lição do weekDelta: cálculo puro preso num arquivo de
   * página não ganha teste.
   *
   * @param {{dias?: Array}} payload — o `payload` de /api/weekly-training-plan
   * @return {number} minutos; 0 quando não há plano ou nenhum dia de treino
   */
  function plannedWeeklyMin(payload) {
    const dias = (payload && payload.dias) || [];
    return dias.reduce((s, d) => s + (d && !d.descanso ? (+d.duracaoMin || 0) : 0), 0);
  }

  /**
   * Minutos REALIZADOS numa lista de atividades unificadas. Puro.
   * @param {Array<{tempoMovS?: number}>} items
   * @return {number} minutos
   */
  function realizedMin(items) {
    return (items || []).reduce((s, a) => s + ((a && a.tempoMovS || 0) / 60), 0);
  }

  /**
   * JANELA ÚNICA das DUAS aderências da seção Desempenho — a de descanso
   * (SuggestionHistory.analyze) e a do plano (adherenceDisplay, abaixo).
   *
   * Existe porque elas nasceram em janelas diferentes: 90 dias o descanso e
   * 28 o plano. Enquanto um anel ficava embaixo do outro ninguém notava;
   * lado a lado (v2.12.69) virou armadilha de leitura — comparar um
   * trimestre com um mês sem perceber. Os quatro números estavam escritos à
   * mão nas duas superfícies, então "igualar" sem um ponto único só adiaria
   * a próxima divergência.
   *
   * `dias` é DERIVADO de `semanas`: os dois não podem discordar.
   *
   * ⚠️ Para subir a janela (90 dias, por exemplo), não basta trocar o número:
   * ela só é honesta enquanto os planos armazenados cobrirem a janela
   * inteira. Fora da cobertura, `adherenceDisplay` conta `porSemana × weeks`
   * para semanas que não tiveram plano nenhum, e a aderência despenca por
   * artefato de cálculo. O primeiro plano em produção é de 2026-11-02, em
   * semanas consecutivas — 90 dias de cobertura se fecham por volta de
   * 2027-01-31. Confira com MIN(gerado_em) de weekly_training_plans antes.
   */
  const SEMANAS_ADERENCIA = 4;
  const JANELA_ADERENCIA = { semanas: SEMANAS_ADERENCIA, dias: SEMANAS_ADERENCIA * 7 };

  /**
   * Tudo que a seção Desempenho precisa para desenhar o anel de aderência ao
   * plano (#292). Puro — devolve números e a FRASE, nunca markup: as duas UIs
   * montam HTML diferente mas dizem exatamente a mesma coisa, e é a frase que
   * não pode divergir.
   *
   * ⚠️ `pctAnel` existe porque a aderência PASSA DE 100% com frequência
   * (medido em produção: 129% e 125% — o atleta faz menos sessões e mais
   * longas que o plano pede). O `conic-gradient` não representa nada acima de
   * 100%: ele só enche. Então o anel recebe o valor grampeado e o texto
   * carrega o número verdadeiro — senão o anel cheio diria "cumpriu em cheio"
   * onde o caso é "fez 30% a mais, em outro formato".
   *
   * @param {object} payload — de /api/weekly-training-plan
   * @param {Array} items    — atividades unificadas JÁ filtradas à janela
   * @param {number} weeks   — tamanho da janela em semanas (default 4)
   * @return {{ok:boolean, pct?:number, pctAnel?:number, planejado?:number,
   *   realizado?:number, sessoes?:number, texto?:string}} `ok:false` quando
   *   não há plano ativo (ou ele não prescreve treino nenhum).
   */
  function adherenceDisplay(payload, items, weeks = 4) {
    const porSemana = plannedWeeklyMin(payload);
    const razao = adherence(porSemana, realizedMin(items), weeks);
    if (razao == null || !isFinite(razao)) return { ok: false };

    const lista = items || [];
    const realizado = Math.round(realizedMin(lista));
    const planejado = porSemana * weeks;
    const pct = Math.round(razao * 100);
    const sessoes = lista.length;
    return {
      ok: true,
      pct,
      pctAnel: Math.min(100, pct),
      planejado,
      realizado,
      sessoes,
      // A JANELA entra na frase, e não no rótulo de cada tela. Os dois anéis
      // hoje leem a MESMA janela (JANELA_ADERENCIA), mas ela continua dita em
      // voz alta: um anel sem período declarado não se deixa conferir, e o
      // rótulo é markup — duplicado entre desktop e mobile, é onde as duas
      // telas divergiriam. A frase sai daqui, de um lugar só.
      texto: `${weeks} semanas: ${realizado} de ${planejado} min em ${sessoes} ${sessoes === 1 ? 'sessão' : 'sessões'}.`,
    };
  }

  window.WeightStats = {
    dailyWeights, weightAnalysis, adherence, metaScenario,
    plannedWeeklyMin, realizedMin, adherenceDisplay, JANELA_ADERENCIA,
  };
})();
