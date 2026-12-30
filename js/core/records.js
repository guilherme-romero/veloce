/* ═══════════════════════════════════════════════════════════════════════
   CORE / RECORDS — recordes pessoais normalizados, compartilhados pelo
   desktop (js/insights.js#renderPRs) e pela aba Insights mobile.

   Extraído VERBATIM de js/insights.js na v2.9.0. O que sai daqui é uma
   LISTA DE LINHAS já formatadas em texto — cada variante monta o próprio
   HTML (.pr-item no desktop, .m-pr no mobile).

   A parte não óbvia, e o motivo de isto não poder ser reescrito de memória
   no mobile: a Garmin reutiliza type_ids de corrida em atividades de
   ciclismo com semântica diferente. Confirmado cruzando os valores do DB
   com as colunas distancia_m / elevacao_m das atividades:
     type 8 (cycling)     → distancia_m  → exibir como km
     type 9 (road_biking) → elevacao_m   → exibir como metros
     type 12              → centiwatts (÷100 para W)

   As linhas SINTÉTICAS (v2.12.57) não vêm da Garmin: são derivadas em SQL das
   atividades importadas das duas fontes — /api/activities/ride-records (por
   passeio e por mês) e /weekly-records (por semana). Entram antes das nativas e
   nunca levam selo de esporte nem "Novo!", porque não têm type_id nem data de
   PR confirmada pela fonte.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const DAYS_30 = 30 * 86400000;

  // Rótulos por type_id de PR da Garmin, confirmados cruzando os valores do
  // DB com as atividades e com o próprio usuário. Só os type_ids em
  // ALLOWED_PR_TYPES (8,9,11) são exibidos como PRs nativos; os recordes
  // semanais e o VO2máx entram como linhas sintéticas. Os demais type_ids
  // não foram confirmados.
  const TYPE_LABELS = {
    1:  '1 km mais rápido',          // corrida (tempo)
    2:  '1 milha mais rápida',       // corrida (tempo)
    3:  'Recorde de corrida',        // não confirmado — não exibido
    4:  'Maior duração',
    5:  'Velocidade máxima',
    6:  '5 km mais rápido',
    7:  'Corrida mais longa',        // não confirmado — não exibido
    8:  'Maior distância',           // ciclismo → ver CYCLING_LABEL_OVERRIDE
    9:  'Maior elevação',            // ciclismo → ver CYCLING_LABEL_OVERRIDE
    10: 'Maior cadência média',
    11: '40 km mais rápido (pedal)', // tempo
    12: 'Mais passos num dia',
    13: 'Mais passos numa semana',
    14: 'Mais passos num mês',
    15: 'Recorde semanal',           // não identificado — não exibido
    16: 'Recorde de carga',          // não identificado — não exibido
  };

  const ACTIVITY_TYPE_LABELS = {
    cycling: 'Ciclismo', road_biking: 'Ciclismo estrada',
    mountain_biking: 'MTB', gravel_cycling: 'Gravel',
    running: 'Corrida', treadmill_running: 'Esteira',
    trail_running: 'Trail', walking: 'Caminhada',
    swimming: 'Natação', strength_training: 'Força',
  };

  const CYCLING_TYPES = new Set(['cycling', 'road_biking', 'mountain_biking', 'gravel_cycling']);

  // Labels alternativos para type_ids cujo significado muda em ciclismo
  const CYCLING_LABEL_OVERRIDE = {
    8: 'Maior distância (ciclismo)',
    9: 'Maior elevação num pedal',
  };

  /* 8=dist. num pedal · 9=elev. num pedal · 11=40 km mais rápido.
   *
   * ⚠️ Por que os outros CINCO que existem no banco ficam de fora (#275, medido
   * contra a Garmin em 13/12/2026): os types 12–16 chegam **sem
   * `activity_type`, sem `activity_name` e com `activityId: 0`** — só com
   * `prStartTimeLocalFormatted` —, e a API **não os rotula**
   * (`prTypeLabelKey: null` em todos). O que são, pelos valores e pelas datas:
   *   12 → 26.583 em 2022-07-16 ........ passos num DIA
   *   13 → 89.810 em 2025-02-23 (dom) .. passos numa SEMANA (fecha no domingo)
   *   14 → 289.816 em 2025-03-31 ....... passos num MÊS (fecha no último dia)
   *   15 → 278 em 2026-09-20 (dom) ..... não identificado
   *   16 → 82 em 2026-12-12 ............ não identificado
   * Ou seja: é atividade diária, não ciclismo — não é recorde para este card. E
   * os dois últimos não têm semântica provada: exibir valor cru sob rótulo
   * adivinhado é pior que não exibir, que é o modo de falha que este filtro
   * evita desde que a Garmin reusa os type_id de corrida no ciclismo com outro
   * significado (ver CYCLING_LABEL_OVERRIDE). */
  const ALLOWED_PR_TYPES = new Set([8, 9, 11]);

  /* ── Tema e janela: a chave que ordena e a que decide precedência (#275/#276)
   *
   * `tema` é O QUE se mede; `janela` é SOBRE QUANTO. A dupla existe porque
   * "maior elevação num pedal" (nativa da Garmin) e "maior elevação numa
   * semana" (calculada aqui) são o mesmo tema e NÃO são duplicata — o que as
   * distingue é a janela. Precedência só vale com as DUAS iguais.
   *
   * A ordem de exibição agrupa por JANELA primeiro, que foi o pedido do usuário
   * ("velocidade média, potência média, maior elevação, maior distância, maior
   * elevação semanal, maior distância semanal"): tudo que é por passeio junto,
   * depois o que é por período. Antes a ordem era por ORIGEM
   * (`sinteticas.concat(nativas)`), e por isso "maior elevação num pedal" caía
   * depois das semanais, longe da irmã. */
  const ORDEM_JANELA = ['passeio', '40km', 'semana', 'mes', 'historico'];
  const ORDEM_TEMA   = ['velocidade', 'potencia', 'duracao', 'calorias', 'elevacao', 'distancia', 'vo2'];

  /** type_id nativo → {tema, janela}. Só os exibidos (ALLOWED_PR_TYPES). */
  const TEMA_NATIVO = {
    8:  { tema: 'distancia',  janela: 'passeio' },
    9:  { tema: 'elevacao',   janela: 'passeio' },
    // 40 km mais rápido é marca de velocidade medida em TEMPO sobre distância
    // fixa — tema de velocidade, janela própria. Não colide com a média de
    // velocidade por passeio, que é outra pergunta.
    11: { tema: 'velocidade', janela: '40km' },
  };

  /* Direção do recorde por type_id nativo, para desempatar DUAS nativas do mesmo
   * par tema+janela. A Garmin guarda um PR por `activity_type`, então o mesmo
   * recorde aparece duas vezes quando a pessoa registra em `cycling` e em
   * `road_biking` — medido em produção em 13/12/2026: **dois** type 11, com
   * 1:51:23 (cycling, 24/05) e 1:42:24 (road_biking, 08/12), sob rótulo
   * IDÊNTICO. Era a duplicata que o usuário viu, e ela é entre duas nativas: a
   * precedência nativa × calculada não a alcançava.
   *
   * 'menor' para o type 11 porque o valor é TEMPO sobre distância fixa — ali o
   * recorde é o menor número, e manter o maior seria exibir o pior resultado
   * como recorde. */
  const MELHOR_NATIVO = { 8: 'maior', 9: 'maior', 11: 'menor' };

  /* Temas medidos por DISPOSITIVO, sujeitos ao teto de idade (#277): aparelho
   * sai do setup e o recorde vira lembrança de hardware. A lista é EXPLÍCITA e
   * não heurística — distância e elevação também vêm de GPS, mas não envelhecem
   * do mesmo jeito. Evidência do pedido: o type 12 tem data de 2022. */
  const TEMAS_DE_DISPOSITIVO = new Set(['vo2', 'potencia']);
  const MESES_VALIDADE_DISPOSITIVO = 6;

  function formatValue(typeId, value, actType) {
    if (value == null) return '—';
    const isCycling = CYCLING_TYPES.has(actType);

    // type 8 para ciclismo = distância máxima do pedal (metros → km)
    if (typeId === 8 && isCycling) return (value / 1000).toFixed(1).replace('.', ',') + ' km';
    // type 9 para ciclismo = maior ganho de elevação (metros)
    if (typeId === 9 && isCycling) return Math.round(value).toLocaleString('pt-BR') + ' m';

    // Tempos em segundos: 1km, 5km, 10km, meia, maratona, duração (só corrida)
    if ([1, 4, 6, 7, 8, 9].includes(typeId)) {
      const h = Math.floor(value / 3600), m = Math.floor((value % 3600) / 60), s = Math.floor(value % 60);
      return h > 0 ? `${h}h${String(m).padStart(2, '0')}m` : `${m}min ${String(s).padStart(2, '0')}s`;
    }
    // Distância máxima (metros → km)
    if (typeId === 2) return (value / 1000).toFixed(1).replace('.', ',') + ' km';
    // Elevação acumulada (metros)
    if (typeId === 3) return Math.round(value).toLocaleString('pt-BR') + ' m';
    // Velocidade m/s → km/h
    if (typeId === 5) return (value * 3.6).toFixed(1).replace('.', ',') + ' km/h';
    // Cadência
    if (typeId === 10) return Math.round(value) + ' rpm';
    // type 11 = 40 km mais rápido pedalando (segundos → h:mm:ss)
    if (typeId === 11) {
      const hh = Math.floor(value / 3600), mm = Math.floor((value % 3600) / 60), ss = Math.floor(value % 60);
      return `${hh}:${String(mm).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
    }
    // Passos (dia/semana/mês)
    if ([12, 13, 14].includes(typeId)) return Math.round(value).toLocaleString('pt-BR') + ' passos';
    // type_ids 15/16 não identificados — número cru
    if (typeId === 15 || typeId === 16) return Math.round(value).toLocaleString('pt-BR');
    return value.toFixed(1).replace('.', ',');
  }

  function parseIsoDate(raw) {
    if (!raw) return null;
    // Suporta "YYYY-MM-DD HH:MM:SS" e "YYYY-MM-DDTHH:MM:SS"
    const iso = String(raw).split(/[T ]/)[0];
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
    const d = new Date(iso + 'T12:00:00');
    return isNaN(d.getTime()) ? null : d;
  }

  function fmtDataBr(raw) {
    const d = parseIsoDate(raw);
    /* ⚠️ `isFinite` CRU de propósito (#408): `d` é um Date. `isFinite(dateObj)`
       coage para timestamp e vale; `Number.isFinite(dateObj)` é SEMPRE false,
       então a troca mecânica desligaria esta validação por inteiro. */
    return d && isFinite(d)
      ? d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' })
      : '—';
  }

  // Abreviações próprias, e não toLocaleDateString: o ICU devolve "mar. de
  // 2026" em pt-BR, e "Mês de mar. de 2026" é ruído. Doze strings resolvem,
  // sem depender da versão do ICU (que difere entre o browser e o Node do PDF).
  const MESES = ['jan', 'fev', 'mar', 'abr', 'mai', 'jun',
                 'jul', 'ago', 'set', 'out', 'nov', 'dez'];

  /** 'YYYY-MM' → 'dez 2026'. O mês recorde não tem dia, e inventar o dia 1º
      daria a impressão de uma data exata que o dado não tem. */
  function fmtMesBr(raw) {
    const m = /^(\d{4})-(0[1-9]|1[0-2])$/.exec(String(raw || ''));
    return m ? `${MESES[+m[2] - 1]} ${m[1]}` : '—';
  }

  /* ── O selo "Novo!" e o teto de idade: uma conta de data só ──────────
   *
   * Até a v2.12.59 o `isNew` era calculado SÓ para as nativas e as calculadas
   * nasciam com `isNew: false` cravado (#278). Era decisão de desenho de quando
   * as sintéticas eram três linhas de período; com as cinco por passeio da
   * v2.12.57 virou oito linhas que não podiam avisar que acabaram de ser
   * batidas — justamente a informação pela qual se olha um card de recordes. E
   * o dado nunca faltou: toda linha calculada tem data.
   *
   * ⚠️ Selo de ESPORTE é outra regra, e continua só nas nativas: depende de
   * `activity_type`, que as calculadas não têm. "Novo!" depende só de data. */
  function _idade(raw, agora) {
    const d = parseIsoDate(raw);
    /* ⚠️ `isFinite` CRU de propósito (#408): `d` é um Date. `isFinite(dateObj)`
       coage para timestamp e vale; `Number.isFinite(dateObj)` é SEMPRE false,
       então a troca mecânica desligaria esta validação por inteiro. */
    return (d && isFinite(d)) ? (agora - d.getTime()) : null;
  }

  /** Bateu nos últimos 30 dias? `null`/data inválida → não. */
  function ehNovo(raw, agora) {
    const idade = _idade(raw, agora);
    return idade != null && idade >= 0 && idade < DAYS_30;
  }

  /** 'Nome do passeio · 12 dez 2026', com o que houver. */
  function metaDoPasseio(r) {
    return [r && r.nome, fmtDataBr(r && r.data)].filter(x => x && x !== '—').join(' · ') || '—';
  }

  /**
   * @param  {Array}  prs        — /api/garmin/personal-records
   * @param  {Object} vo2max     — /api/garmin/vo2max
   * @param  {Object} weeklyRec  — /api/activities/weekly-records
   * @param  {Object} [rideRec]   — /api/activities/ride-records (opcional)
   * @return {Object} { ok, linhas: [{label, valor, meta, sport, isNew, sintetica,
   *                  tema, janela}], total, temNovo }
   *                  `sintetica` distingue as linhas derivadas dos PRs nativos
   *                  da Garmin — só as nativas levam selo de ESPORTE. O selo
   *                  "Novo!" vale para as duas desde a v2.12.61 (#278).
   *                  `tema`+`janela` ordenam a lista e decidem precedência
   *                  (#275/#276): com as duas iguais, a nativa vence e a
   *                  calculada some.
   *                  `total` = linhas EXIBIDAS, já descontada a ocultação por
   *                  idade (#277) e a precedência — contador que promete linha
   *                  ausente é o defeito do `canceladosTotal` inflado.
   *                  Textos já formatados; quem renderiza ainda deve escapar.
   */
  function personalRecords(prs, vo2max, weeklyRec, rideRec) {
    const items = Array.isArray(prs) ? prs : [];

    const temSint = (weeklyRec && (weeklyRec.elevacao || weeklyRec.distancia))
                 || (vo2max && vo2max.max)
                 || (rideRec && (rideRec.velMedia || rideRec.duracao || rideRec.potencia
                              || rideRec.calorias || rideRec.mesDistancia
                              || rideRec.distancia || rideRec.elevacao));
    if (!items.length && !temSint) return { ok: false, linhas: [], total: 0, temNovo: false };

    const visible = items.filter(p =>
      ALLOWED_PR_TYPES.has(p.type_id) &&
      TYPE_LABELS[p.type_id] != null &&
      // type 8/9 só fazem sentido para ciclismo neste app; um PR 8/9 de corrida
      // cairia no formato de tempo (linha do array [1,4,6,7,8,9]) sob rótulo de
      // distância.
      ((p.type_id !== 8 && p.type_id !== 9) || CYCLING_TYPES.has(p.activity_type)));

    const now = Date.now();

    // Linhas sintéticas (não são PRs nativos da Garmin): recordes semanais de
    // ciclismo (calculados no backend) e o VO2max (máximo histórico; o Garmin
    // deste usuário só registra VO2max de corrida).
    const sinteticas = [];

    // ── Recordes POR PASSEIO (/api/activities/ride-records) ──────────
    // O piso de distância dos recordes de MÉDIA vai no rótulo, e não só no SQL:
    // "melhor velocidade média" sem critério visível parece arbitrário, e o
    // número ficaria inexplicável ao lado de um passeio curto mais rápido.
    const piso = (rideRec && rideRec.pisoKm) || 10;
    const rr = rideRec || {};

    if (rr.velMedia && rr.velMedia.value != null) {
      sinteticas.push({
        tema: 'velocidade', janela: 'passeio', dataRef: rr.velMedia.data,
        label: `Melhor velocidade média (${piso} km+)`,
        // m/s → km/h, mesma conta e mesma formatação do formatValue(5, …) e da
        // tela de atividades, pra o recorde não contradizer o passeio.
        valor: (rr.velMedia.value * 3.6).toFixed(1).replace('.', ',') + ' km/h',
        meta: metaDoPasseio(rr.velMedia),
        sport: '', sintetica: true,
      });
    }
    /* Maior distância num passeio (#414). Até a v2.12.120 só existia como PR
       NATIVO da Garmin (type 8), que sincroniza 1x/dia às 7h — um passeio que
       terminasse depois disso só era reconhecido no dia seguinte. Agora sai do
       banco local, que o sync de atividades atualiza a cada 30 min, como já
       faziam duração, velocidade e potência.
       `bruto` em METROS, mesma unidade do type 8 nativo: é o que permite a
       resolução de colisão comparar os dois números (ver `_resolverColisao`). */
    if (rr.distancia && rr.distancia.value != null) {
      sinteticas.push({
        tema: 'distancia', janela: 'passeio', dataRef: rr.distancia.data,
        label: 'Maior distância num passeio',
        valor: (rr.distancia.value / 1000).toFixed(1).replace('.', ',') + ' km',
        meta: metaDoPasseio(rr.distancia),
        bruto: rr.distancia.value, melhor: 'maior',
        sport: '', sintetica: true,
      });
    }
    /* Maior elevação num passeio (#418). Mesma causa e mesmo remédio da
       distância: vinha só do type 9 nativo, com a latência do job diário.
       A colisão com a nativa é resolvida pela precedência por VALOR (#414) logo
       abaixo — sem ela, a nativa velha venceria esta aqui. */
    if (rr.elevacao && rr.elevacao.value != null) {
      sinteticas.push({
        tema: 'elevacao', janela: 'passeio', dataRef: rr.elevacao.data,
        label: 'Maior elevação num passeio',
        valor: Math.round(rr.elevacao.value).toLocaleString('pt-BR') + ' m',
        meta: metaDoPasseio(rr.elevacao),
        bruto: rr.elevacao.value, melhor: 'maior',
        sport: '', sintetica: true,
      });
    }
    // Sem Utils (módulo carregado isolado) a linha some em vez de derrubar o
    // card — mesmo princípio das demais, que somem quando não há dado.
    const fmtDur = (window.Utils && window.Utils.fmtDuracaoCurta) || null;
    if (rr.duracao && rr.duracao.value != null && fmtDur) {
      sinteticas.push({
        tema: 'duracao', janela: 'passeio', dataRef: rr.duracao.data,
        label: 'Passeio mais longo em tempo',
        valor: fmtDur(rr.duracao.value),
        meta: metaDoPasseio(rr.duracao),
        sport: '', sintetica: true,
      });
    }
    if (rr.potencia && rr.potencia.value != null) {
      sinteticas.push({
        tema: 'potencia', janela: 'passeio', dataRef: rr.potencia.data,
        label: `Melhor potência média (${piso} km+)`,
        valor: Math.round(rr.potencia.value) + ' W',
        meta: metaDoPasseio(rr.potencia),
        sport: '', sintetica: true,
      });
    }
    if (rr.calorias && rr.calorias.value != null) {
      sinteticas.push({
        tema: 'calorias', janela: 'passeio', dataRef: rr.calorias.data,
        label: 'Mais calorias num passeio',
        valor: Math.round(rr.calorias.value).toLocaleString('pt-BR') + ' kcal',
        meta: metaDoPasseio(rr.calorias),
        sport: '', sintetica: true,
      });
    }
    if (rr.mesDistancia && rr.mesDistancia.value != null) {
      sinteticas.push({
        // `dataRef: null` de propósito (#278): o mês não tem dia, e inventar o
        // dia 1º para caber na janela de 30 dias daria falsa precisão — é o
        // mesmo motivo de `fmtMesBr` existir. Esta linha nunca leva "Novo!".
        tema: 'distancia', janela: 'mes', dataRef: null,
        label: 'Mês recorde de distância',
        valor: (rr.mesDistancia.value / 1000).toFixed(1).replace('.', ',') + ' km',
        meta: 'Mês de ' + fmtMesBr(rr.mesDistancia.mes),
        sport: '', sintetica: true,
      });
    }

    // ── Recordes por PERÍODO (/api/activities/weekly-records) ─────────
    const wElev = weeklyRec && weeklyRec.elevacao;
    if (wElev && wElev.value != null) {
      sinteticas.push({
        tema: 'elevacao', janela: 'semana', dataRef: wElev.weekStart,
        // "numa semana" e não "semanal": a irmã nativa é "num pedal", e com as
        // duas lado a lado (#276) a janela precisa estar no RÓTULO para a
        // vizinhança não parecer duplicata (#275).
        label: 'Maior elevação numa semana',
        valor: Math.round(wElev.value).toLocaleString('pt-BR') + ' m',
        meta: 'Semana de ' + fmtDataBr(wElev.weekStart),
        sport: '', sintetica: true,
      });
    }
    const wDist = weeklyRec && weeklyRec.distancia;
    if (wDist && wDist.value != null) {
      sinteticas.push({
        tema: 'distancia', janela: 'semana', dataRef: wDist.weekStart,
        label: 'Maior distância numa semana',
        valor: (wDist.value / 1000).toFixed(1).replace('.', ',') + ' km',
        meta: 'Semana de ' + fmtDataBr(wDist.weekStart),
        sport: '', sintetica: true,
      });
    }
    if (vo2max && vo2max.max && vo2max.max.value != null) {
      sinteticas.push({
        tema: 'vo2', janela: 'historico', dataRef: vo2max.max.date,
        label: 'Melhor VO2máx estimado',
        valor: Math.round(vo2max.max.value) + ' mL/kg/min',
        meta: fmtDataBr(vo2max.max.date),
        sport: '', sintetica: true,
      });
    }

    const nativas = visible.map(p => {
      const isCyc = CYCLING_TYPES.has(p.activity_type);
      const dataRef = p.pr_date || p.activity_date;
      const dataStr = fmtDataBr(dataRef);
      const t = TEMA_NATIVO[p.type_id] || {};
      return {
        tema: t.tema || '', janela: t.janela || '', dataRef,
        // `typeId` e `bruto` só servem ao desempate entre nativas (passo 0 da
        // montagem) — ficam no objeto porque a comparação é por valor numérico,
        // e o `valor` já saiu formatado como texto ("1:51:23").
        typeId: p.type_id, bruto: Number(p.valor),
        label: (isCyc && CYCLING_LABEL_OVERRIDE[p.type_id]) || TYPE_LABELS[p.type_id],
        valor: formatValue(p.type_id, p.valor, p.activity_type),
        meta: [p.activity_name, dataStr === '—' ? '' : dataStr].filter(Boolean).join(' · '),
        sport: p.activity_type ? (ACTIVITY_TYPE_LABELS[p.activity_type] || p.activity_type) : '',
        sintetica: false,
      };
    });

    /* ── Montagem final: precedência → idade → ordem ───────────────────
       A ordem destes três passos importa. A precedência roda antes da idade
       (senão esconder a nativa velha promoveria a calculada que ela suprime), e
       o `total` sai no fim, contando o que REALMENTE vai à tela. */

    // 0. Duas NATIVAS do mesmo par tema+janela: fica a melhor. É o caso real de
    //    produção — dois type 11 sob o mesmo rótulo, um por activity_type. O
    //    selo de esporte distinguia, o rótulo não, e a tela mostrava o mesmo
    //    recorde duas vezes com números diferentes. Guardar a melhor não perde
    //    nada: 1:42:24 em 40 km subsume 1:51:23.
    const melhorPorChave = new Map();
    for (const l of nativas) {
      const chave = `${l.tema}:${l.janela}`;
      if (!l.tema) { continue; }                     // sem tema não há como comparar
      const atual = melhorPorChave.get(chave);
      if (!atual) { melhorPorChave.set(chave, l); continue; }
      const menorEhMelhor = MELHOR_NATIVO[l.typeId] === 'menor';
      const troca = menorEhMelhor ? (l.bruto < atual.bruto) : (l.bruto > atual.bruto);
      if (troca) melhorPorChave.set(chave, l);
    }
    let nativasUnicas = nativas.filter(l => !l.tema || melhorPorChave.get(`${l.tema}:${l.janela}`) === l);

    /* 1. Colisão de `tema`+`janela`: vence o MELHOR VALOR, não a origem (#414).
     *
     * ⚠️ Até a v2.12.120 a regra era "a nativa vence e a calculada some", e o
     * comentário dizia que não havia colisão porque nenhuma calculada cobria
     * distância/elevação/40 km. A distância por passeio passou a ser calculada
     * e criou a PRIMEIRA colisão real — e a regra antiga daria o pior resultado
     * possível: a nativa da Garmin sincroniza 1x/dia às 7h, a calculada vem do
     * banco local atualizado a cada 30 min, então a nativa VELHA suprimiria a
     * calculada CORRETA. Medido em 25/12/2026: nativa 82,51 km contra passeio de
     * 100,2 km do mesmo dia.
     *
     * A premissa "nativa é mais confiável" não se sustenta quando a diferença
     * entre as duas é a IDADE do dado. Entre duas leituras do mesmo recorde,
     * quem decide é o valor.
     *
     * Conservador de propósito: só compara quando as duas têm `bruto` numérico
     * na MESMA unidade e a mesma direção. Faltando qualquer coisa, cai na regra
     * antiga (nativa vence) em vez de comparar número com significado diferente
     * — que é como "maior elevação" viraria comparação de metros com segundos. */
    const _direcao = (l) => l.melhor || MELHOR_NATIVO[l.typeId] || 'maior';
    const _comparavel = (a, b) => Number.isFinite(a.bruto) && Number.isFinite(b.bruto)
                              && _direcao(a) === _direcao(b);

    const porChave = new Map();
    for (const l of nativasUnicas) porChave.set(`${l.tema}:${l.janela}`, l);

    const calculadas = sinteticas.filter((l) => {
      const chave = `${l.tema}:${l.janela}`;
      const nativa = porChave.get(chave);
      if (!nativa) return true;                 // sem colisão: entra
      if (!_comparavel(l, nativa)) return false; // não dá para comparar: nativa vence
      const menorEhMelhor = _direcao(l) === 'menor';
      const calculadaGanha = menorEhMelhor ? (l.bruto < nativa.bruto) : (l.bruto > nativa.bruto);
      // Empate mantém a nativa: ela carrega o selo de ESPORTE, que a calculada
      // não tem. Mesmo recorde, a leitura mais informativa.
      if (calculadaGanha) porChave.delete(chave);
      return calculadaGanha;
    });
    nativasUnicas = nativasUnicas.filter(l => !l.tema || porChave.get(`${l.tema}:${l.janela}`) === l);

    // 2. Teto de idade dos temas de dispositivo (#277).
    const limite = MESES_VALIDADE_DISPOSITIVO * 30.44 * 86400000;
    const vigentes = calculadas.concat(nativasUnicas).filter((l) => {
      if (!TEMAS_DE_DISPOSITIVO.has(l.tema)) return true;
      const idade = _idade(l.dataRef, now);
      // Sem data não dá para afirmar que está velho — mantém. O que esta regra
      // esconde é o recorde PROVADAMENTE antigo, não o de data desconhecida.
      return idade == null || idade < limite;
    });

    // 3. Ordem canônica (#276): janela, depois tema. Dentro do mesmo par, a
    //    nativa primeiro (só acontece se a precedência for afrouxada um dia).
    const peso = (l) => [
      ORDEM_JANELA.indexOf(l.janela) < 0 ? ORDEM_JANELA.length : ORDEM_JANELA.indexOf(l.janela),
      ORDEM_TEMA.indexOf(l.tema) < 0 ? ORDEM_TEMA.length : ORDEM_TEMA.indexOf(l.tema),
      l.sintetica ? 1 : 0,
    ];
    const linhas = vigentes
      .map((l, i) => ({ l, i, k: peso(l) }))   // `i` mantém estável o empate
      .sort((a2, b2) => a2.k[0] - b2.k[0] || a2.k[1] - b2.k[1] || a2.k[2] - b2.k[2] || a2.i - b2.i)
      .map(x => Object.assign(x.l, { isNew: ehNovo(x.l.dataRef, now) }));

    return {
      ok: true,
      linhas,
      total: linhas.length,
      temNovo: linhas.some(l => l.isNew),
    };
  }

  /* `parseIsoDate` e `ALLOWED_PR_TYPES` saem daqui para o sino de notificações
     (#267): ele mantinha uma CÓPIA da lista de tipos — `{14,8,15,9,13}` contra
     `{8,9,11}` daqui — e fazia a sua própria conta de data, que estava errada.
     Regra que vale em duas superfícies mora em js/core, e esta não morava. */
  window.Records = {
    personalRecords, TYPE_LABELS, ACTIVITY_TYPE_LABELS, formatValue,
    parseIsoDate, ALLOWED_PR_TYPES,
  };
})();
