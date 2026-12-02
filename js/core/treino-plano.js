/* ═══════════════════════════════════════════════════════════════════════
   CORE / TREINO-PLANO — vocabulário e regras puras do plano semanal (#208)

   Tudo aqui vivia DUAS vezes: em js/weekly-training-plan.js (desktop) e em
   js/mobile/treino-ia-mobile.js. Oito constantes e quatro funções, byte a
   byte iguais nos dois arquivos.

   Por que isso é mais que feiura: é a forma exata com que o carry quebrado da
   #188 sobreviveu no mobile até a v2.12.32, e com que a correção da #134
   chegou ao resumo do Telegram e não ao PDF (#142). Tabela em duas cópias
   divergem na primeira correção que alguém fizer com pressa.

   Sem DOM e sem rede: roda headless em Node (tests/core-load.js).

   ⚠️ O que NÃO entrou: as funções de MARKUP (`diaCardHTML`, `detailHTML`,
   `blocosHTML`). Elas têm o mesmo nome nos dois arquivos e montam HTML
   diferente de propósito — o mobile é um sheet, o desktop é um card em grid.
   Mesmo nome não é mesma função; só o que é puro e tem a MESMA saída mudou de
   casa.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const DIAS_SEMANA = ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado', 'domingo'];
  const DOW_LABEL  = { segunda: 'SEG', terca: 'TER', quarta: 'QUA', quinta: 'QUI', sexta: 'SEX', sabado: 'SÁB', domingo: 'DOM' };
  const DIA_FULL   = { segunda: 'Segunda', terca: 'Terça', quarta: 'Quarta', quinta: 'Quinta', sexta: 'Sexta', sabado: 'Sábado', domingo: 'Domingo' };
  const LABEL_TIPO = { resistencia: 'Resistência', intervalado: 'Intervalado', longao: 'Longão', descanso: 'Descanso' };

  /* Zona → token de cor do CSS. Note que são tokens (`--x`), não hex: quem
     pinta resolve com `var()`, então a paleta segue morando no `:root`. */
  const ZONA_VAR = { z1: '--blue', z2: '--yellow', z3: '--green', z4: '--red', z5: '--purple', z6: '--pink' };

  /* Resumo semanal: granularidade grossa, a mesma de
     js/comparative-performance.js. */
  const CATEGORIA_LABELS = ['Resistência', 'Limiar lático', 'Esforço máximo'];
  const CATEGORIA_CORES  = ['var(--blue)', 'var(--amber)', 'var(--red)'];
  const ZONA_CATEGORIA   = { z1: 0, z2: 0, z3: 1, z4: 1, z5: 2, z6: 2 };

  /**
   * Dias do plano na ordem da semana, descartando os que o plano não trouxe.
   * Recebe a lista (nas cópias antigas ela vinha do `_dados` do módulo, que é
   * justamente o que impedia de compartilhar).
   * @param {Array} dias — `plano.dias`, em qualquer ordem
   */
  function diasOrdenados(dias) {
    const porDia = {};
    (dias || []).forEach((d) => { if (d && d.dia) porDia[d.dia] = d; });
    return DIAS_SEMANA.map((slug) => porDia[slug]).filter(Boolean);
  }

  /**
   * Índice do próximo dia COM treino a partir de `i`, circulando a semana.
   * Devolve `i` se a semana inteira for descanso.
   */
  function proximoTreinoIdx(dias, i) {
    for (let k = 1; k <= 7; k++) {
      const j = (i + k) % 7;
      if (dias[j] && !dias[j].descanso) return j;
    }
    return i;
  }

  /** O perfil tem tudo que o gerador de plano exige? */
  function perfilCompleto(u) {
    const user = u || {};
    return Array.isArray(user.objetivosPrioridade) && user.objetivosPrioridade.length > 0
      && Array.isArray(user.diasDisponiveis) && user.diasDisponiveis.length > 0
      && !!user.duracaoSessaoMin && !!user.diaLongao && !!user.nivelExperiencia;
  }

  /**
   * Token de cor do dia: descanso é muted, longão é lima, e o resto segue a
   * zona DOMINANTE em minutos — não a primeira nem a mais alta.
   */
  function tipoCorVar(dia) {
    if (!dia || dia.descanso) return '--muted';
    if (dia.tipo === 'longao') return '--lime';
    const porZona = {};
    (dia.blocos || []).forEach((b) => { porZona[b.zona] = (porZona[b.zona] || 0) + b.min; });
    let zonaDom = null, max = -1;
    for (const z in porZona) if (porZona[z] > max) { max = porZona[z]; zonaDom = z; }
    return zonaDom ? ZONA_VAR[zonaDom] : '--blue';
  }

  window.TreinoPlano = {
    DIAS_SEMANA, DOW_LABEL, DIA_FULL, LABEL_TIPO, ZONA_VAR,
    CATEGORIA_LABELS, CATEGORIA_CORES, ZONA_CATEGORIA,
    diasOrdenados, proximoTreinoIdx, perfilCompleto, tipoCorVar,
  };
})();
