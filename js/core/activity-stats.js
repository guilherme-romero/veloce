/* ═══════════════════════════════════════════════════════════════════════
   CORE · ACTIVITY-STATS — agregações puras sobre a lista de atividades
   unificadas (/api/activities/unified). Sem DOM, sem Storage: só entra
   array e sai número.

   Extraído de js/home.js para ser consumido pelas DUAS UIs. O corpo das
   funções veio verbatim de lá; home.js passou a consumir daqui por alias,
   de modo que nenhuma chamada de render mudou.
═══════════════════════════════════════════════════════════════════════ */
(function () {

  // Garmin manda "YYYY-MM-DD HH:MM:SS" (espaço); Strava manda
  // "YYYY-MM-DDTHH:MM:SSZ", onde o Z é na verdade hora local. Datas sem
  // hora entram ao meio-dia para não escorregar de dia por fuso.
  function parseLocalDT(iso) {
    if (!iso) return null;
    const s = String(iso).replace(' ', 'T').replace(/Z$/, '');
    const d = new Date(s.includes('T') ? s : s + 'T12:00:00');
    return isNaN(d) ? null : d;
  }

  // Km desta semana vs. semana passada (ambas inteiras), com DOMINGO como
  // início da semana. Fonte: atividades unificadas (Garmin/Strava), que é o
  // que reflete de fato o que foi pedalado.
  function weekStatsFromActivities(items) {
    const today = new Date(); today.setHours(0, 0, 0, 0);
    const dow = today.getDay(); // 0 = domingo (início da semana)

    const startThis = new Date(today);     startThis.setDate(today.getDate() - dow);
    const startLast = new Date(startThis); startLast.setDate(startThis.getDate() - 7);
    const endThis   = new Date(startThis); endThis.setDate(startThis.getDate() + 7); // exclusivo

    let atual = 0, anterior = 0;
    (items || []).forEach(a => {
      /* `Number.isFinite`, não `isFinite` (#408). `isFinite(null)` é TRUE, porque
         `Number(null)` é 0 — e `distanciaKm` é explicitamente `null` quando a
         fonte não tem distância (`server/routes/garmin.js:42`), e com o
         `isFinite` cru essa atividade não era pulada: entrava na contagem somando
         0, em vez de ficar de fora. As linhas 52/78/102 escapam por usarem `|| 0`.

         ⚠️ LATENTE, não ativo. Medido em 30/12/2026: `typeof(distancia_m)` é `real`
         nas 171 atividades da Garmin e nas 107 do Strava — NENHUMA nula. Eu afirmei
         "2 atividades hoje" no commit que trouxe esta correção; era erro de leitura
         meu, de uma saída que juntava duas queries — os 2 nulos são de `elevacao_m`.
         A guarda continua certa porque o `null` é possível POR CONSTRUÇÃO do
         mapeamento, não porque exista hoje. */
      if (!Number.isFinite(a.distanciaKm)) return;
      const d = parseLocalDT(a.inicio || a.data);
      if (!d) return;
      const day = new Date(d); day.setHours(0, 0, 0, 0);
      if (day >= startThis && day < endThis)        atual    += a.distanciaKm;
      else if (day >= startLast && day < startThis) anterior += a.distanciaKm;
    });

    // Só há % quando existe base de comparação (> 0) na semana passada.
    const pct = anterior > 0 ? ((atual - anterior) / anterior) * 100 : null;
    return { atual, pct };
  }

  // Totais de um conjunto de atividades (mesmas somas dos KPIs do desktop
  // em js/activities.js#renderHistKpis).
  function totals(items) {
    return (items || []).reduce((acc, a) => {
      acc.km    += (a.distanciaKm || 0);
      acc.segs  += (a.tempoMovS   || 0);
      acc.elev  += (a.elevacaoM   || 0);
      acc.count += 1;
      return acc;
    }, { km: 0, segs: 0, elev: 0, count: 0 });
  }

  // 12 meses (Jan–Dez), mesmo formato do bucketByCalendarMonth do desktop.
  // Com `year`, filtra o ano; sem ele, agrega todos os anos no mesmo mês.
  function monthlyVolume(items, year) {
    const buckets = [];
    for (let m = 0; m < 12; m++) {
      const d = new Date(year || 2000, m, 1);
      buckets.push({
        key: m,
        label: d.toLocaleDateString('pt-BR', { month: 'short' }).replace('.', ''),
        km: 0, count: 0, elev: 0,
      });
    }
    (items || []).forEach(a => {
      const d = parseLocalDT(a.inicio || a.data);
      if (!d) return;
      if (year && d.getFullYear() !== year) return;
      const b = buckets[d.getMonth()];
      if (!b) return;
      b.km    += (a.distanciaKm || 0);
      b.count += 1;
      b.elev  += (a.elevacaoM || 0);
    });
    return buckets;
  }

  /**
   * Mapa de constância: uma célula por dia, os últimos `dias` dias.
   *
   * `padStart`/`padEnd` são as células VAZIAS que o chamador deve emitir
   * antes e depois das reais para que o grid feche em semanas inteiras —
   * com 7 linhas e fluxo por coluna, cada linha vira um dia da semana
   * (dom→sáb), como no heatmap desktop. Mesmas fórmulas de js/heatmap.js:92
   * e :123. Quem renderiza em fita corrida simplesmente ignora os dois.
   *
   * Níveis por km no dia: 0 = nada, 1 = até 15, 2 = até 40, 3 = acima.
   */
  function consistencyGrid(items, dias = 60) {
    const porDia = {};
    (items || []).forEach(a => {
      const d = parseLocalDT(a.inicio || a.data);
      if (!d) return;
      const key = window.Utils.dataLocalISO(d);   // #151 — fonte única
      porDia[key] = (porDia[key] || 0) + (a.distanciaKm || 0);
    });

    const hoje = new Date(); hoje.setHours(12, 0, 0, 0);
    const cells = [];
    for (let i = dias - 1; i >= 0; i--) {
      const d = new Date(hoje); d.setDate(d.getDate() - i);
      const key = window.Utils.dataLocalISO(d);   // #151 — fonte única
      const km = porDia[key] || 0;
      cells.push({
        date: key, km,
        lvl: km === 0 ? 0 : km <= 15 ? 1 : km <= 40 ? 2 : 3,
      });
    }
    const ativos = cells.filter(c => c.km > 0).length;

    // Alinhamento por dia da semana: quantos quadrados vazios entram antes do
    // dia mais antigo e depois de hoje para completar a primeira e a última
    // coluna do grid de 7 linhas.
    const primeiro = new Date(hoje);
    primeiro.setDate(primeiro.getDate() - (dias - 1));
    const padStart = primeiro.getDay();                    // dom=0 … sáb=6
    const padEnd   = (7 - ((padStart + dias) % 7)) % 7;

    return { cells, ativos, dias, pct: dias ? (ativos / dias) * 100 : 0, padStart, padEnd };
  }

  // Delta de uma métrica entre esta semana e a passada: texto pronto, classe de
  // cor, e — desde a v2.12.41 — o valor ABSOLUTO da semana passada já formatado.
  // O percentual sozinho não diz de onde você veio: "▲ 12%" tanto é 111→124 km
  // quanto 8→9 km, e a leitura de "foi uma boa semana?" depende da base.
  //
  // `fmt` formata o valor anterior; sem ele, `prev` vem vazio e a linha fica só
  // com o percentual — que é o comportamento de antes desta mudança.
  //
  // ⚠️ Quando não houve semana passada (prev === 0) NÃO há valor anterior a
  // mostrar: "· 0" seria ruído, e o "+nova" já afirma o que aconteceu.
  function weekDelta(curr, prev, fmt) {
    if (prev === 0 && curr === 0) return { txt: '—',     cls: '',   prev: '' };
    if (prev === 0)               return { txt: '+nova', cls: 'up', prev: '' };
    const pct  = ((curr - prev) / prev) * 100;
    const sign = pct >= 0 ? '▲ ' : '▼ ';
    return {
      txt:  sign + Math.abs(pct).toFixed(0) + '%',
      cls:  pct >= 0 ? 'up' : 'down',
      prev: fmt ? fmt(prev) : '',
    };
  }

  /**
   * Somas da semana corrente e da anterior (DOMINGO como início), por métrica:
   * km, tempo, elevação, calorias, pedaladas e velocidade média derivada.
   *
   * Alimenta o card "Esta semana vs. semana passada" nas DUAS telas. Veio
   * verbatim do `bucketByWeek` de `js/activities.js`, onde era lógica pura
   * morando na camada de desenho, sem teste — o mesmo caso de `weekDelta` e
   * `filtrarPorPeriodo`, e pela mesma razão: o mobile ia precisar da regra, e
   * copiá-la lá seria a TERCEIRA cópia desta tela livre para envelhecer (as
   * duas anteriores, a regra de ano e a formatação de duração, já divergiram
   * em silêncio — é o que `tests/historico-mobile-paridade.test.js` guarda).
   *
   * ⚠️ `weekStatsFromActivities` NÃO serve para isto: ela devolve `{atual, pct}`,
   * só de quilometragem, e descarta as outras cinco métricas. As duas convivem
   * porque respondem perguntas diferentes — uma é o KPI da Home, esta é o card
   * comparativo inteiro.
   *
   * ⚠️ A data sai de `parseLocalDT`, nunca de `new Date(iso)` cru: um pedal de
   * 23h30 de sábado escorregaria para domingo e cairia na semana seguinte
   * (BUG-#88). O desktop usava a sua própria `parseDT`, equivalente linha a
   * linha — a diferença é que a daqui devolve `null` em data inválida, e por
   * isso o filtro agora pula essa atividade em vez de compará-la como
   * `Invalid Date` (que nunca entra em faixa nenhuma: mesmo efeito, dito).
   */
  function weekBuckets(items) {
    const lista = Array.isArray(items) ? items : [];
    const hoje = new Date();
    const inicioEsta = new Date(hoje);
    inicioEsta.setHours(0, 0, 0, 0);
    inicioEsta.setDate(inicioEsta.getDate() - inicioEsta.getDay());   // domingo
    const inicioPassada = new Date(inicioEsta);
    inicioPassada.setDate(inicioPassada.getDate() - 7);
    const fimEsta = new Date(inicioEsta);
    fimEsta.setDate(fimEsta.getDate() + 7);                            // exclusivo

    const acc = (ini, fim) => {
      const r = lista.reduce((a, x) => {
        const d = parseLocalDT(x.inicio || x.data);
        if (d && d >= ini && d < fim) {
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

    return { curr: acc(inicioEsta, fimEsta), prev: acc(inicioPassada, inicioEsta) };
  }

  const MESES_CURTOS = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun',
                        'jul', 'ago', 'set', 'out', 'nov', 'dez'];

  /**
   * Filtra atividades por ano e, dentro dele, por mês (#245).
   *
   * Mora aqui, e não no `js/activities.js`, pelo mesmo motivo do `weekDelta`:
   * é regra, não desenho, e assim ganha teste. O desktop e o mobile consomem
   * a MESMA função, que é o que impede os dois de divergirem em silêncio —
   * eles já tinham duas cópias da regra de ano (`histActsForYear` e `forYear`).
   *
   * ⚠️ `mes` só vale DENTRO de um ano (a decisão do produto): com
   * `ano === 'all'`, "março" significaria "todo março de todos os anos", que é
   * análise de sazonalidade, outro conceito. Então o mês é ignorado.
   *
   * ⚠️ A data vem de `parseLocalDT(a.inicio || a.data)` — nunca de
   * `new Date(a.inicio)` cru nem de `toISOString()`, que resolvem em UTC e
   * jogam uma atividade de 23h30 para o dia (e o mês) seguinte. É o BUG-#88.
   *
   * @param {Array} items
   * @param {'all'|number} ano
   * @param {'all'|number} mes  1–12
   */
  function filtrarPorPeriodo(items, ano = 'all', mes = 'all') {
    const lista = Array.isArray(items) ? items : [];
    if (ano === 'all' || ano == null) return lista;
    const anoN = Number(ano);
    const mesN = (mes === 'all' || mes == null) ? null : Number(mes);
    return lista.filter(a => {
      const d = parseLocalDT(a.inicio || a.data);
      if (!d || isNaN(d.getTime())) return false;
      if (d.getFullYear() !== anoN) return false;
      return mesN == null || (d.getMonth() + 1) === mesN;
    });
  }

  /** Rótulo do período para as badges: "2026", "mar/2026" ou "Total". */
  function rotuloPeriodo(ano, mes, meses = MESES_CURTOS) {
    if (ano === 'all' || ano == null) return 'Total';
    if (mes === 'all' || mes == null) return String(ano);
    return `${meses[Number(mes) - 1]}/${ano}`;
  }

  /**
   * FORMATO REAL de treino do atleta: quantas sessões por semana e de que
   * duração ele de fato sustenta. Puro.
   *
   * Nasceu da #287: o plano era prescrito com `diasDisponiveis ×
   * duracaoSessaoMin` — muitas sessões curtas — enquanto a execução real eram
   * poucas sessões longas, semana após semana, e nada no sistema percebia. A
   * IA não estava errando: o intake fixava o formato e ela não tinha latitude.
   * Este número é o que lhe dá latitude com base em fato, não em suposição.
   *
   * ⚠️ MEDIANA, não média. Um passeio-fantasma de 2 minutos ou uma epopeia de
   * 6 horas distorcem a média e não representam o hábito. Mesma escolha que a
   * calibração de limiares faz com percentil.
   *
   * ⚠️ Conta SEMANAS CHEIAS da janela, não "semanas com treino": quem pedala
   * 4 vezes em 8 semanas treina 0,5×/semana, não 4. Diluir no denominador
   * certo é o que impede o plano de prescrever para um atleta que não existe.
   *
   * @param {Array} items    atividades unificadas (precisam de `data` e `tempoMovS`)
   * @param {number} semanas janela, em semanas (default 8)
   * @param {Date}   agora   injetável para teste
   * @return {{sessoesPorSemana:number, duracaoMedianaMin:number,
   *   sessoes:number, semanas:number}|null} `null` quando a amostra é curta
   *   demais para caracterizar hábito — e aí o prompt não recebe a linha, em
   *   vez de receber um número inventado.
   */
  function executionShape(items, semanas = 8, agora = new Date()) {
    const MIN_SESSOES = 4;
    const corte = window.Utils.dataLocalISO(new Date(agora.getTime() - semanas * 7 * 86400000));
    const janela = (items || [])
      .filter((a) => a && (a.data || '') >= corte && Number.isFinite(a.tempoMovS) && a.tempoMovS > 0);
    if (janela.length < MIN_SESSOES) return null;

    const duracoes = janela.map((a) => a.tempoMovS / 60).sort((x, y) => x - y);
    const meio = Math.floor(duracoes.length / 2);
    const mediana = duracoes.length % 2
      ? duracoes[meio]
      : (duracoes[meio - 1] + duracoes[meio]) / 2;

    return {
      sessoes: janela.length,
      semanas,
      sessoesPorSemana: Math.round((janela.length / semanas) * 10) / 10,
      duracaoMedianaMin: Math.round(mediana),
    };
  }

  window.ActivityStats = {
    parseLocalDT, weekStatsFromActivities, totals, monthlyVolume, consistencyGrid,
    weekDelta, weekBuckets, filtrarPorPeriodo, rotuloPeriodo, MESES_CURTOS,
    executionShape,
  };
})();
