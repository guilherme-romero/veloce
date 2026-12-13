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

  // 8=dist. num pedal · 9=elev. num pedal · 11=40 km mais rápido.
  const ALLOWED_PR_TYPES = new Set([8, 9, 11]);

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

  /** 'Nome do passeio · 12 dez 2026', com o que houver. */
  function metaDoPasseio(r) {
    return [r && r.nome, fmtDataBr(r && r.data)].filter(x => x && x !== '—').join(' · ') || '—';
  }

  /**
   * @param  {Array}  prs        — /api/garmin/personal-records
   * @param  {Object} vo2max     — /api/garmin/vo2max
   * @param  {Object} weeklyRec  — /api/activities/weekly-records
   * @param  {Object} [rideRec]   — /api/activities/ride-records (opcional)
   * @return {Object} { ok, linhas: [{label, valor, meta, sport, isNew, sintetica}], total, temNovo }
   *                  `sintetica` distingue as linhas derivadas (semanais,
   *                  VO2máx) dos PRs nativos da Garmin — só as nativas podem
   *                  ganhar selo de esporte ou "Novo!".
   *                  `total` = PRs nativos + sintéticos (o contador do card).
   *                  Textos já formatados; quem renderiza ainda deve escapar.
   */
  function personalRecords(prs, vo2max, weeklyRec, rideRec) {
    const items = Array.isArray(prs) ? prs : [];

    const temSint = (weeklyRec && (weeklyRec.elevacao || weeklyRec.distancia))
                 || (vo2max && vo2max.max)
                 || (rideRec && (rideRec.velMedia || rideRec.duracao || rideRec.potencia
                              || rideRec.calorias || rideRec.mesDistancia));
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
        label: `Melhor velocidade média (${piso} km+)`,
        // m/s → km/h, mesma conta e mesma formatação do formatValue(5, …) e da
        // tela de atividades, pra o recorde não contradizer o passeio.
        valor: (rr.velMedia.value * 3.6).toFixed(1).replace('.', ',') + ' km/h',
        meta: metaDoPasseio(rr.velMedia),
        sport: '', isNew: false, sintetica: true,
      });
    }
    // Sem Utils (módulo carregado isolado) a linha some em vez de derrubar o
    // card — mesmo princípio das demais, que somem quando não há dado.
    const fmtDur = (window.Utils && window.Utils.fmtDuracaoCurta) || null;
    if (rr.duracao && rr.duracao.value != null && fmtDur) {
      sinteticas.push({
        label: 'Passeio mais longo em tempo',
        valor: fmtDur(rr.duracao.value),
        meta: metaDoPasseio(rr.duracao),
        sport: '', isNew: false, sintetica: true,
      });
    }
    if (rr.potencia && rr.potencia.value != null) {
      sinteticas.push({
        label: `Melhor potência média (${piso} km+)`,
        valor: Math.round(rr.potencia.value) + ' W',
        meta: metaDoPasseio(rr.potencia),
        sport: '', isNew: false, sintetica: true,
      });
    }
    if (rr.calorias && rr.calorias.value != null) {
      sinteticas.push({
        label: 'Mais calorias num passeio',
        valor: Math.round(rr.calorias.value).toLocaleString('pt-BR') + ' kcal',
        meta: metaDoPasseio(rr.calorias),
        sport: '', isNew: false, sintetica: true,
      });
    }
    if (rr.mesDistancia && rr.mesDistancia.value != null) {
      sinteticas.push({
        label: 'Mês recorde de distância',
        valor: (rr.mesDistancia.value / 1000).toFixed(1).replace('.', ',') + ' km',
        meta: 'Mês de ' + fmtMesBr(rr.mesDistancia.mes),
        sport: '', isNew: false, sintetica: true,
      });
    }

    // ── Recordes por PERÍODO (/api/activities/weekly-records) ─────────
    const wElev = weeklyRec && weeklyRec.elevacao;
    if (wElev && wElev.value != null) {
      sinteticas.push({
        label: 'Maior elevação semanal',
        valor: Math.round(wElev.value).toLocaleString('pt-BR') + ' m',
        meta: 'Semana de ' + fmtDataBr(wElev.weekStart),
        sport: '', isNew: false, sintetica: true,
      });
    }
    const wDist = weeklyRec && weeklyRec.distancia;
    if (wDist && wDist.value != null) {
      sinteticas.push({
        label: 'Maior distância semanal',
        valor: (wDist.value / 1000).toFixed(1).replace('.', ',') + ' km',
        meta: 'Semana de ' + fmtDataBr(wDist.weekStart),
        sport: '', isNew: false, sintetica: true,
      });
    }
    if (vo2max && vo2max.max && vo2max.max.value != null) {
      sinteticas.push({
        label: 'Melhor VO2máx estimado',
        valor: Math.round(vo2max.max.value) + ' mL/kg/min',
        meta: fmtDataBr(vo2max.max.date),
        sport: '', isNew: false, sintetica: true,
      });
    }

    const nativas = visible.map(p => {
      const isCyc = CYCLING_TYPES.has(p.activity_type);
      const d = parseIsoDate(p.pr_date || p.activity_date);
      const dataStr = d && isFinite(d)
        ? d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short', year: 'numeric' })
        : '—';
      return {
        label: (isCyc && CYCLING_LABEL_OVERRIDE[p.type_id]) || TYPE_LABELS[p.type_id],
        valor: formatValue(p.type_id, p.valor, p.activity_type),
        meta: [p.activity_name, dataStr].filter(Boolean).join(' · '),
        sport: p.activity_type ? (ACTIVITY_TYPE_LABELS[p.activity_type] || p.activity_type) : '',
        isNew: !!(d && isFinite(d) && (now - d.getTime()) < DAYS_30),
        sintetica: false,
      };
    });

    return {
      ok: true,
      linhas: sinteticas.concat(nativas),
      total: visible.length + sinteticas.length,
      temNovo: nativas.some(l => l.isNew),
    };
  }

  window.Records = { personalRecords, TYPE_LABELS, ACTIVITY_TYPE_LABELS, formatValue };
})();
