/* ═══════════════════════════════════════════════════════════════════════
   CORE / AIR-QUALITY — qualidade do ar do Open-Meteo para o modal de
   detalhe do dia da faixa de Passeios (#203). Compartilhado pelo desktop
   (js/rides.js), pelo mobile (js/mobile/rides-mobile.js) e pelo servidor
   (server/routes/weather.js, via server/utils/core-modules.js), que é quem
   agrega as horas em dias antes de responder.

   ── Por que a agregação é NOSSA, e não da API ──────────────────────────
   O `air-quality-api.open-meteo.com` não tem bloco `daily`:
   `daily=european_aqi_max` responde
   `Cannot initialize ForecastVariableDaily from invalid String value`.
   Só existe `current` e `hourly`. Então o "ar deste dia" é um número que
   nós escolhemos — e a escolha é o PICO DAS HORAS DE LUZ, não a média de
   24h, porque o pedal é de dia e o ozônio sobe à tarde: em 07/12/2026 São
   Paulo tinha média diurna de 33 de EAQI com pico de 50, e ozônio de
   110 μg/m³ às 15h (138 às 13h na previsão do dia 11). Uma média esconderia
   exatamente o pico que importa atrás da madrugada limpa.

   ── O ar NÃO reclassifica o dia ────────────────────────────────────────
   Nada aqui entra em `severidade`, `motivos` ou `alert` do WeatherRating.
   É o mesmo molde do UV, decidido na #184: avisa em qualquer faixa, nunca
   muda a escala. Acrescentar "ar" como causa nova desfaria o que a #184
   arrumou, e a decisão registrada na #203 é explícita em deixá-lo fora.

   Como em WeatherRating.rating e Metrics.tsbStatus, as funções devolvem o
   NOME do token e nunca um hex: --red e --amber divergem de propósito entre
   desktop e mobile.

   ── Por que a idade do dado não vai para a tela ────────────────────────
   A faixa de clima marca "dado de há Xh" porque mostra a previsão corrente.
   Aqui o número é um AGREGADO DO DIA — o pico de uma janela de 12h —, e o
   pico de hoje não muda porque o payload tem 6 horas. Por isso o `_stale` da
   resposta não é pintado, ao contrário do que o /forecast faz.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  /* Faixas oficiais do European AQI (EEA), com a COR um degrau mais rígida
     que a da população geral: em esforço aeróbico prolongado a ventilação é
     10–20× a de repouso e a dose inalada escala com ela, então "Moderada"
     (40–60), que para a população geral é silenciosa, aqui já sai em âmbar.
     Os NOMES e os NÚMEROS são os oficiais — só a cor é nossa.

     O limite superior pertence à faixa de baixo (EAQI 20 é "Boa"), como na
     tabela da EEA. */
  const FAIXAS = [
    { ate: 20,       categoria: 'Boa',        token: 'green'  },
    { ate: 40,       categoria: 'Razoável',   token: 'teal'   },
    { ate: 60,       categoria: 'Moderada',   token: 'amber'  },
    { ate: 80,       categoria: 'Ruim',       token: 'orange' },
    { ate: 100,      categoria: 'Muito ruim', token: 'red'    },
    { ate: Infinity, categoria: 'Péssima',    token: 'red'    },
  ];

  // Diretriz de 8h da OMS para ozônio — o limiar decidido na #203. É o
  // poluente que mais afeta atleta de endurance e o que mais varia na janela
  // de luz, por isso tem linha própria em vez de só pesar no índice.
  const OZONIO_OMS_8H = 100;
  // Limiar de INFORMAÇÃO da UE (média de 1h), onde o aviso deixa de ser
  // "evite o pico da tarde" e passa a ser "não pedale".
  const OZONIO_UE_INFO = 180;

  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : null);

  /**
   * Agrega o `hourly` do air-quality em um valor por dia, no mesmo formato de
   * arrays paralelos do `daily` do /forecast — assim as duas UIs indexam por
   * data do jeito que já fazem com o clima.
   *
   * Um dia só entra em `time` quando tem ao menos um dos dois valores dentro
   * da janela de luz. É assim que "sem previsão de ar" chega ao cliente: a
   * data simplesmente não está no mapa, sem campo-sentinela. E isso acontece
   * na maioria dos dias — o horizonte do ar é de ~5 dias, enquanto a faixa do
   * desktop vai a 16 e a do mobile a 7.
   *
   * @param {Object} hourly — { time: ['YYYY-MM-DDTHH:MM'], european_aqi: [], ozone: [] }
   * @param {number} [opts.horaIni=6]  — primeira hora da janela (inclusive)
   * @param {number} [opts.horaFim=18] — última hora da janela (inclusive)
   * @return {{time: string[], eaqi: Array<number|null>, ozone: Array<number|null>,
   *           ozoneHora: Array<string|null>}}
   */
  function agregarPorDia(hourly, { horaIni = 6, horaFim = 18 } = {}) {
    const out = { time: [], eaqi: [], ozone: [], ozoneHora: [] };
    if (!hourly || !Array.isArray(hourly.time)) return out;

    // Map e não objeto: `hourly.time` é cronológico e o Map preserva a ordem
    // de inserção, então `out.time` sai ordenado sem precisar de sort.
    const dias = new Map();

    hourly.time.forEach((t, i) => {
      const iso = String(t);
      const hora = Number(iso.slice(11, 13));
      if (!isFinite(hora) || hora < horaIni || hora > horaFim) return;

      const eaqi = num(hourly.european_aqi && hourly.european_aqi[i]);
      const oz   = num(hourly.ozone && hourly.ozone[i]);
      if (eaqi === null && oz === null) return;   // hora sem dado nenhum

      const dia = iso.slice(0, 10);
      let acc = dias.get(dia);
      if (!acc) { acc = { eaqi: null, ozone: null, ozoneHora: null }; dias.set(dia, acc); }

      if (eaqi !== null && (acc.eaqi === null || eaqi > acc.eaqi)) acc.eaqi = eaqi;
      if (oz !== null && (acc.ozone === null || oz > acc.ozone)) {
        acc.ozone = oz;
        acc.ozoneHora = iso.slice(11, 16);        // 'HH:MM'
      }
    });

    for (const [dia, acc] of dias) {
      out.time.push(dia);
      out.eaqi.push(acc.eaqi === null ? null : Math.round(acc.eaqi));
      out.ozone.push(acc.ozone === null ? null : Math.round(acc.ozone));
      out.ozoneHora.push(acc.ozoneHora);
    }
    return out;
  }

  /**
   * @param {number|null} eaqi
   * @return {{categoria: string, token: string, nivel: number}|null}
   *   `nivel` é o índice da faixa (0–5), sem a colisão que o `nivel` do
   *   WeatherRating tem (lá "Médio-Alto" e "Médio" são ambos 2).
   */
  function classificar(eaqi) {
    const v = num(eaqi);
    if (v === null) return null;
    for (let i = 0; i < FAIXAS.length; i++) {
      if (v <= FAIXAS[i].ate) {
        return { categoria: FAIXAS[i].categoria, token: FAIXAS[i].token, nivel: i };
      }
    }
    return null;   // inalcançável: a última faixa é Infinity
  }

  /**
   * @param {number|null} ozone — μg/m³
   * @return {{token: string, aviso: string, curto: string}|null} — null quando
   *   está dentro da diretriz, porque silêncio aqui significa "nada a dizer".
   *   `curto` é para caber numa linha do modal; `aviso` é a frase inteira.
   */
  function avisoOzonio(ozone) {
    const v = num(ozone);
    if (v === null || v <= OZONIO_OMS_8H) return null;
    if (v > OZONIO_UE_INFO) {
      return {
        token: 'red',
        aviso: `acima do limiar de informação da UE (${OZONIO_UE_INFO} μg/m³)`,
        curto: 'acima do limiar da UE',
      };
    }
    return {
      token: 'amber',
      aviso: `acima da diretriz da OMS (${OZONIO_OMS_8H} μg/m³)`,
      curto: 'acima da OMS',
    };
  }

  /**
   * As linhas do ar para o modal de detalhe do dia, SEM markup: rótulo, valor
   * e nome do token. O desktop e o mobile têm helpers de linha diferentes
   * (`row` com `var(--token)`, `linha` com o nome), então o markup é a única
   * coisa que fica duplicada entre as duas telas — o texto e o julgamento não.
   *
   * A causa entra no próprio valor ("· acima da OMS") em vez de só na cor: a
   * #184 fechou-se justamente porque "Alto" na tela não dizia de quê.
   *
   * @param {{eaqi: number|null, ozone: number|null, ozoneHora: string|null}|null} dado
   *   Ausente = dia fora do horizonte de ~5 dias do upstream, e aí a única
   *   linha diz isso. Dizer que não há é melhor que a informação sumir e
   *   reaparecer conforme o dia que se abre — a faixa vai a 16 dias.
   * @return {Array<{icone: string, rotulo: string, valor: string, token: string|null}>}
   */
  function linhasDoDia(dado) {
    if (!dado || (num(dado.eaqi) === null && num(dado.ozone) === null)) {
      return [{
        icone: 'fa-smog', rotulo: 'Qualidade do ar',
        valor: 'sem previsão além de 5 dias', token: 'muted2',
      }];
    }

    const linhas = [];
    const faixa = classificar(dado.eaqi);
    if (faixa) {
      linhas.push({
        icone: 'fa-smog', rotulo: 'Qualidade do ar',
        valor: `${faixa.categoria} · EAQI ${Math.round(dado.eaqi)}`,
        token: faixa.token,
      });
    }

    const oz = num(dado.ozone);
    if (oz !== null) {
      const aviso = avisoOzonio(oz);
      const hora = dado.ozoneHora ? ` às ${String(dado.ozoneHora).slice(0, 2)}h` : '';
      linhas.push({
        icone: 'fa-lungs', rotulo: 'Ozônio',
        valor: `${Math.round(oz)} μg/m³${hora}${aviso ? ` · ${aviso.curto}` : ''}`,
        token: aviso ? aviso.token : null,
      });
    }
    return linhas;
  }

  /** dateISO → { eaqi, ozone, ozoneHora } a partir do payload da rota. */
  function porData(ar) {
    const map = {};
    if (!ar || !Array.isArray(ar.time)) return map;
    ar.time.forEach((dia, i) => {
      map[dia] = {
        eaqi:      ar.eaqi ? ar.eaqi[i] : null,
        ozone:     ar.ozone ? ar.ozone[i] : null,
        ozoneHora: ar.ozoneHora ? ar.ozoneHora[i] : null,
      };
    });
    return map;
  }

  window.AirQuality = {
    agregarPorDia, classificar, avisoOzonio, linhasDoDia, porData,
    OZONIO_OMS_8H, OZONIO_UE_INFO, FAIXAS,
  };
})();
