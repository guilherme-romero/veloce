/* ═══════════════════════════════════════════════════════════════════════
   CORE / WEATHER-RATING — monta o dia da previsão do Open-Meteo e avalia a
   condição para pedalar. Compartilhado pela faixa de clima do desktop
   (js/rides.js), pelo sino de notificações (Rides.dayRating), pela aba
   Passeios mobile (js/mobile/rides-mobile.js), pelo modal de clima de
   Rotas (js/routes.js, desde a #184) e pelo digest de push
   (server/services/push-digest.js, via server/utils/core-modules.js).

   Extraído VERBATIM de js/rides.js na v2.9.0 (buildWeatherDay e
   ridesEsforco). Única diferença de valor: o '#f5923a' cravado no
   "Médio-Alto" virou o token `orange`, que é exatamente esse hex em
   css/style.css:51 — o desktop não muda de cor.

   Como em Metrics.tsbStatus, `rating` devolve o NOME do token e nunca um
   hex: --red e --amber divergem de propósito entre desktop e mobile.

   Ordem das regras importa: os três alertas críticos vêm ANTES da escala
   normal e a sobrescrevem — um dia fresco com rajadas de 60 km/h não pode
   sair como "Ideal".

   ── #184: severidade, causa e ícone são campos SEPARADOS ───────────────
   Até a v2.12.22 `label` fazia três trabalhos numa string só: "Alto" era
   severidade, "Vento perigoso" era causa e o "⚠" era ícone. O resultado
   era ambíguo na tela ("Alto" de quê? chuva, vento, UV ou temperatura?) e
   ilegível no push, que monta a frase com o label cru e exibia
   "clima ⚠ Vento perigoso" no celular.

   Agora `rating` devolve `severidade`, `motivos[]`, `emoji` e `icone` em
   campos próprios, e `label` é só a composição conveniente
   ("Médio (chuva)"). Quem tem espaço compõe o que quiser; o push usa
   `label`, que é texto puro.

   `motivos` lista APENAS os fatores que classificaram o dia. O UV é
   deliberadamente deixado de fora: ele avisa em qualquer faixa (via
   `alert`) mas nunca muda a severidade — decisão de produto da #184.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const WEEKDAY_PT  = ['dom', 'seg', 'ter', 'qua', 'qui', 'sex', 'sáb'];
  const MONTH_SHORT = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun',
                       'jul', 'ago', 'set', 'out', 'nov', 'dez'];

  // Ícone por fator. O mobile pinta o glifo da causa dominante na coluna de
  // 40px, onde o rótulo não cabe — e isso tira a cor de sozinha como único
  // sinal da condição (vermelho × verde não serve para todo mundo).
  const ICONE_FATOR = {
    vento: 'fa-wind',
    chuva: 'fa-cloud-rain',
    calor: 'fa-temperature-high',
  };

  // Qual fator representa o dia quando mais de um classificou. Vento primeiro
  // porque é o que efetivamente impede o pedal; calor por último porque é o
  // mais fácil de contornar (sair mais cedo).
  const PRIORIDADE = ['vento', 'chuva', 'calor'];

  /**
   * Normaliza um dia da previsão. `get(chave)` devolve o valor de um campo do
   * Open-Meteo — é o único ponto que conhece os nomes desses campos, para que
   * buildDay (arrays) e buildDayFlat (um valor por chave) não divirjam.
   */
  function montarDia(get, dateStr, isToday) {
    const d    = new Date(dateStr + 'T12:00:00');
    const arr  = (k) => get(k);
    const round = (v) => (v == null ? null : Math.round(v));
    const wmo  = arr('weathercode');
    return {
      dateStr,
      wd:       WEEKDAY_PT[d.getDay()],
      dm:       d.getDate(),
      mon:      MONTH_SHORT[d.getMonth()],
      tMax:     Math.round(arr('temperature_2m_max')),
      tMin:     Math.round(arr('temperature_2m_min')),
      tSens:    round(arr('apparent_temperature_max')),
      tSensMin: round(arr('apparent_temperature_min')),
      chuva:    arr('precipitation_probability_max') ?? 0,
      chuvaMm:  arr('precipitation_sum') ?? 0,
      vento:    arr('wind_speed_10m_max') ?? 0,
      rajada:   arr('windgusts_10m_max') ?? null,
      uv:       arr('uv_index_max') ?? null,
      sunrise:  arr('sunrise') || null,
      sunset:   arr('sunset')  || null,
      wmo,
      icon:     window.Utils.wmoIcon(wmo),
      isToday,
    };
  }

  /**
   * Um dia da resposta de /api/weather/forecast, normalizado.
   * @param {Object} daily — payload do proxy Open-Meteo (um array por campo)
   * @param {number} i     — índice do dia
   */
  function buildDay(daily, i) {
    return montarDia((k) => daily[k]?.[i], daily.time[i], i === 0);
  }

  /**
   * Mesma saída de buildDay, a partir do objeto ACHATADO que
   * /api/weather/point?date= devolve (um valor por chave, não um array) —
   * é a forma que a aba Rotas recebe. Existe para que Rotas use esta mesma
   * escala sem recriar o mapeamento de campos do Open-Meteo.
   * @param {Object} day — dia achatado, com `time` = 'YYYY-MM-DD'
   */
  function buildDayFlat(day) {
    return montarDia((k) => day[k], String(day.time).slice(0, 10), false);
  }

  /** Fator que representa o dia entre os que classificaram. */
  function dominante(motivos) {
    for (const fator of PRIORIDADE) {
      const achado = motivos.find((m) => m.fator === fator);
      if (achado) return achado;
    }
    return null;
  }

  /**
   * Monta o retorno de `rating`.
   * @param {boolean} comCausa — anexa "(fator)" ao label. Falso nos alertas
   *   críticos, cuja severidade JÁ É a causa ("Vento perigoso (vento)" seria
   *   redundante).
   */
  function montarStatus({ severidade, emoji, token, nivel, motivos, alert, comCausa }) {
    const dom   = dominante(motivos);
    const causa = dom ? dom.fator : null;
    return {
      label: comCausa && causa ? `${severidade} (${causa})` : severidade,
      emoji,
      severidade,
      token,
      nivel,
      motivos,
      alert,
      causa,
      // Sem fator classificante mas com aviso de UV, o glifo é o sol — o
      // mobile o pinta apagado, porque `causa` é null e o dia não foi
      // reclassificado.
      icone: causa ? ICONE_FATOR[causa] : (alert ? 'fa-sun' : null),
    };
  }

  /**
   * Condição estimada para pedalar.
   * @param  {Object} day — saída de buildDay ou buildDayFlat
   * @return {Object} { label, emoji, severidade, token, nivel, motivos,
   *                    alert, causa, icone }
   *                  `nivel` 0–5 (ideal → crítico) serve para ordenar ou
   *                  escolher ícone sem depender do texto do rótulo. Desde a
   *                  #184 cada faixa tem o seu: antes "Médio-Alto" e "Médio"
   *                  eram ambos 2, o que tornava o campo inútil para ordenar.
   */
  function rating(day) {
    const tMax    = day.tMax;
    const tSens   = day.tSens ?? day.tMax;
    const vento   = day.vento;
    const rajada  = day.rajada ?? day.vento;
    const chuva   = day.chuva;
    const chuvaMm = day.chuvaMm ?? 0;
    const uv      = day.uv ?? 0;

    const m = (fator, valor, unidade) => ({ fator, valor, unidade });

    // Aviso de UV. Vale em QUALQUER faixa, inclusive Ideal — um dia de 24°C
    // com céu limpo e UV 11 saía calado antes da #184 — e nunca reclassifica.
    const avisoUv = uv >= 9 ? `UV ${Math.round(uv)} — protetor solar obrigatório`
                  : uv >= 8 ? `UV ${Math.round(uv)} — proteção solar necessária`
                  : '';

    // Alertas críticos (alta prioridade — sobrescrevem o esforço). O alerta
    // próprio prevalece sobre o de UV: num dia de rajada de 60 km/h, protetor
    // solar não é o recado que importa.
    if (rajada > 50) {
      return montarStatus({
        severidade: 'Vento perigoso', emoji: '⚠', token: 'red', nivel: 5, comCausa: false,
        motivos: [m('vento', Math.round(rajada), 'km/h')],
        alert: `Rajadas de ${Math.round(rajada)} km/h — pedalar não recomendado`,
      });
    }
    if (chuvaMm > 10) {
      return montarStatus({
        severidade: 'Chuva forte', emoji: '🌧', token: 'red', nivel: 5, comCausa: false,
        motivos: [m('chuva', Number(chuvaMm.toFixed(1)), 'mm')],
        alert: `${chuvaMm.toFixed(1)} mm de chuva previstos — considere adiar`,
      });
    }
    if (tSens > 40) {
      return montarStatus({
        severidade: 'Calor extremo', emoji: '🌡', token: 'red', nivel: 5, comCausa: false,
        motivos: [m('calor', Math.round(tSens), '°C')],
        alert: `Sensação térmica ${Math.round(tSens)}°C — risco de golpe de calor`,
      });
    }

    // Esforço regular. Cada regra é uma disjunção, e `motivos` recebe os
    // termos que de fato bateram — é o que faz "Alto" parar de ser opaco.
    if (tMax > 38 || chuva > 60 || vento > 40) {
      const motivos = [];
      if (tMax  > 38) motivos.push(m('calor', tMax, '°C'));
      if (chuva > 60) motivos.push(m('chuva', chuva, '%'));
      if (vento > 40) motivos.push(m('vento', Math.round(vento), 'km/h'));
      return montarStatus({ severidade: 'Alto', emoji: '', token: 'red', nivel: 4,
                            motivos, alert: avisoUv, comCausa: true });
    }
    if (tMax > 35 || (chuva > 30 && vento > 20)) {
      const motivos = [];
      if (tMax > 35) motivos.push(m('calor', tMax, '°C'));
      if (chuva > 30 && vento > 20) {
        motivos.push(m('chuva', chuva, '%'), m('vento', Math.round(vento), 'km/h'));
      }
      return montarStatus({ severidade: 'Médio-Alto', emoji: '', token: 'orange', nivel: 3,
                            motivos, alert: avisoUv, comCausa: true });
    }
    if (tMax > 30 || vento > 25 || chuva > 20) {
      const motivos = [];
      if (tMax  > 30) motivos.push(m('calor', tMax, '°C'));
      if (chuva > 20) motivos.push(m('chuva', chuva, '%'));
      if (vento > 25) motivos.push(m('vento', Math.round(vento), 'km/h'));
      return montarStatus({ severidade: 'Médio', emoji: '', token: 'amber', nivel: 2,
                            motivos, alert: avisoUv, comCausa: true });
    }
    if (tMax > 25 || vento > 15) {
      const motivos = [];
      if (tMax  > 25) motivos.push(m('calor', tMax, '°C'));
      if (vento > 15) motivos.push(m('vento', Math.round(vento), 'km/h'));
      return montarStatus({ severidade: 'Baixo-Médio', emoji: '', token: 'teal', nivel: 1,
                            motivos, alert: avisoUv, comCausa: true });
    }
    return montarStatus({ severidade: 'Ideal', emoji: '✅', token: 'green', nivel: 0,
                          motivos: [], alert: avisoUv, comCausa: false });
  }

  /**
   * "chuva 45% · vento 22 km/h" — a lista completa de motivos, para o modal e
   * o sheet de detalhe, onde há espaço para todos.
   */
  function motivosTexto(motivos) {
    if (!motivos || !motivos.length) return '';
    return motivos
      .map((mo) => `${mo.fator} ${mo.valor}${mo.unidade === '%' ? '%' : ` ${mo.unidade}`}`)
      .join(' · ');
  }

  window.WeatherRating = {
    buildDay, buildDayFlat, rating, motivosTexto, WEEKDAY_PT, MONTH_SHORT,
  };
})();
