/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/garmin
   GET  /api/garmin/status        estado da sessao
   POST /api/garmin/login         primeiro login (opcional: { mfa })
   POST /api/garmin/logout        remove sessao salva
   POST /api/garmin/sync          importa atividades de bike
   GET  /api/garmin/activities    lista atividades importadas
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');
const garmin = require('../services/garmin');
const { autoFillBike } = require('../utils/training-log-helper');
const { runMatching } = require('../utils/activity-matcher');

const DEFAULT_DAYS = 90;

function rowToActivity(r) {
  return {
    id:           r.id_garmin,
    nome:         r.nome,
    tipo:         r.tipo,
    data:         r.data_inicio,
    inicio:       r.inicio_local,
    distanciaKm:  r.distancia_m != null ? +(r.distancia_m / 1000).toFixed(2) : null,
    tempoMovS:    r.tempo_mov_s,
    tempoTotalS:  r.tempo_total_s,
    elevacaoM:    r.elevacao_m,
    fcMedia:      r.fc_media,
    fcMax:        r.fc_max,
    wattsAvg:     r.watts_avg,
    wattsMax:     r.watts_max,
    cadenciaAvg:  r.cadencia_avg,
    velMediaKmh:  r.velocidade_avg != null ? +(r.velocidade_avg * 3.6).toFixed(2) : null,
    velMaxKmh:    r.velocidade_max != null ? +(r.velocidade_max * 3.6).toFixed(2) : null,
    calorias:     r.calorias,
    deviceId:     r.device_id,
    importedAt:   r.imported_at,
  };
}

// Traduz a falha do garmin_cli.py para uma mensagem util ao usuario, sem
// vazar stderr. O detalhe completo vai para o log (req.log.error).
function garminLoginMessage(err) {
  const raw = String((err && err.message) || '').toLowerCase();
  if (/senha|password|credential|unauthorized|401|invalid/.test(raw)) {
    return 'Credenciais recusadas pela Garmin — confira e-mail e senha no .env.';
  }
  if (/too many|rate|429|blocked|forbidden|403/.test(raw)) {
    return 'A Garmin bloqueou o acesso temporariamente (proteção de SSO). Tente de novo mais tarde.';
  }
  if (/timeout|timed out|etimedout/.test(raw)) {
    return 'A Garmin demorou demais para responder. Tente de novo.';
  }
  return 'Falha ao conectar na Garmin. Veja o log do serviço para o detalhe.';
}

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  const upsertStmt = fastify.db.prepare(garmin.ACTIVITY_UPSERT_SQL);
  // #168: hoisted junto do upsert, não dentro do laço. Não é por performance —
  // medido em 134 atividades, a diferença é 0,18 ms por sync, a cada 30 min.
  // É por consistência: o upsertStmt logo acima já é preparado uma vez, e o
  // scheduler faz o mesmo com comentário explícito. Ter os dois padrões lado a
  // lado é o que confunde quem lê depois.
  const existsStmt = fastify.db.prepare('SELECT 1 FROM garmin_activities WHERE id_garmin = ?');

  function markBikeDay(dataISO, bikeMetrics, fonteId) {
    return autoFillBike(fastify.db, dataISO, bikeMetrics, 'garmin', fonteId);
  }

  // ── GET /api/garmin/status ───────────────────────────────────────
  fastify.get('/api/garmin/status', async () => {
    const st = await garmin.status();
    const meta = fastify.db.prepare(`SELECT last_sync, last_count, last_total_count,
      ultimo_provedor, personal_api_falha_desde, personal_api_ultimo_erro
      FROM garmin_sync_meta WHERE id = 1`).get();
    if (meta) {
      st.lastSyncAt = meta.last_sync;
      st.lastSyncCount = meta.last_count;       // atividades de bike importadas
      st.lastSyncTotal = meta.last_total_count; // total retornado pelo Garmin
      // #186: qual provedor atendeu e, se a Personal API caiu, desde quando.
      // Vem do BANCO e não da memória: a chave expira sem aviso e um restart
      // zeraria justamente o "desde quando".
      st.provedor = meta.ultimo_provedor || null;
      st.personalApiConfigured = garmin.providerInfo().personalApiConfigured;
      st.personalApiFalhaDesde = meta.personal_api_falha_desde || null;
      st.personalApiUltimoErro = meta.personal_api_ultimo_erro || null;
    }
    const total = fastify.db.prepare('SELECT COUNT(*) AS n FROM garmin_activities').get();
    st.totalActivities = total?.n || 0;
    return st;
  });

  // ── POST /api/garmin/login ───────────────────────────────────────
  fastify.post('/api/garmin/login', async (req, reply) => {
    const mfa = (req.body && req.body.mfa) || null;
    if (mfa != null && !/^\d{6,8}$/.test(String(mfa))) {
      return reply.code(400).send({ error: 'Código MFA inválido (6 a 8 dígitos)' });
    }
    try {
      const res = await garmin.login(mfa);
      return res;
    } catch (err) {
      if (err.code === 'MFA_REQUIRED') {
        return reply.code(409).send({ error: 'MFA_REQUIRED' });
      }
      // Nao devolver err.message cru: e' a 1a linha do stderr do Python e pode
      // trazer URL interna ou traceback (BUG-062). Traduz os modos de falha
      // reais desta integracao e guarda o detalhe no log.
      req.log.error({ err }, 'garmin login falhou');
      return reply.code(502).send({ error: garminLoginMessage(err) });
    }
  });

  // ── POST /api/garmin/logout ──────────────────────────────────────
  fastify.post('/api/garmin/logout', async () => garmin.logout());

  // ── POST /api/garmin/sync ────────────────────────────────────────
  fastify.post('/api/garmin/sync', async (req, reply) => {
    const days = Math.min(Math.max(parseInt((req.body && req.body.days) || DEFAULT_DAYS, 10) || DEFAULT_DAYS, 1), 1095);
    try {
      const acts = await garmin.listActivities(days, { noCache: true });
      const bikeActs = acts.filter(garmin.isBikeActivity);

      let imported = 0, updated = 0, daysMarked = 0;
      const trx = fastify.db.transaction((items) => {
        for (const a of items) {
          const startLocal = a.startTimeLocal || a.startTimeGMT;
          if (!startLocal) continue;
          // Ver nota em server/scheduler.js (BUG-065): sem startTimeLocal a
          // atividade nunca casa com a da Strava; so registramos.
          if (!a.startTimeLocal) {
            req.log.warn({ activityId: a.activityId, startTimeGMT: a.startTimeGMT },
              'garmin: atividade sem startTimeLocal — nao vai casar com a Strava');
          }
          const dataIso = String(startLocal).slice(0, 10);
          const before = existsStmt.get(a.activityId);
          upsertStmt.run({
            id_garmin:       a.activityId,
            nome:            a.activityName || null,
            tipo:            a.activityType || null,
            data_inicio:     dataIso,
            inicio_local:    a.startTimeLocal || null,
            inicio_gmt:      a.startTimeGMT || null,
            distancia_m:     a.distance ?? null,
            tempo_mov_s:     a.movingDuration != null ? Math.round(a.movingDuration) : null,
            tempo_total_s:   a.duration != null ? Math.round(a.duration) : null,
            elevacao_m:      a.elevationGain ?? null,
            fc_media:        a.averageHR ?? null,
            fc_max:          a.maxHR ?? null,
            watts_avg:       a.averagePower ?? null,
            watts_max:       a.maxPower ?? null,
            cadencia_avg:    a.averageBikingCadenceInRevPerMinute ?? null,
            velocidade_avg:  a.averageSpeed ?? null,
            velocidade_max:  a.maxSpeed ?? null,
            calorias:        a.calories ?? null,
            device_id:       a.deviceId ?? null,
            payload:         JSON.stringify(a),
          });
          if (before) updated++; else imported++;
          const bikeMetrics = {
            km:        a.distance != null ? +(a.distance / 1000).toFixed(2) : null,
            tempoMovS: a.movingDuration != null ? Math.round(a.movingDuration) : null,
            elevM:     a.elevationGain ?? null,
            fcMedia:   a.averageHR ?? null,
            fcMax:     a.maxHR ?? null,
          };
          const tag = markBikeDay(dataIso, bikeMetrics, a.activityId);
          if (tag === 'created' || tag === 'updated') daysMarked++;
        }
      });
      trx(bikeActs);

      const nowIso = new Date().toISOString();
      fastify.db.prepare(`
        INSERT INTO garmin_sync_meta (id, last_sync, last_count, last_total_count) VALUES (1, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          last_sync = excluded.last_sync,
          last_count = excluded.last_count,
          last_total_count = excluded.last_total_count
      `).run(nowIso, bikeActs.length, acts.length);

      const matchRes = runMatching(fastify.db);

      return {
        ok: true,
        days,
        totalRetornadas: acts.length,
        totalBike: bikeActs.length,
        imported, updated, daysMarked,
        links: matchRes.created,
        lastSync: nowIso,
      };
    } catch (err) {
      req.log.error({ err }, 'garmin sync falhou');
      if (err.code === 'NO_SESSION' || err.code === 'MFA_REQUIRED') {
        return reply.code(401).send({ error: err.code });
      }
      return reply.code(502).send({ error: 'Falha ao sincronizar com Garmin' });
    }
  });

  // ── POST /api/garmin/sync-weights ────────────────────────────────
  // Importa pesagens da Garmin. Manual vence; pesagem garmin existente
  // do mesmo dia eh atualizada pra mais recente.
  fastify.post('/api/garmin/sync-weights', async (req, reply) => {
    const days = Math.min(Math.max(parseInt((req.body && req.body.days) || 365, 10) || 365, 1), 3650);
    try {
      const weighins = await garmin.listWeighIns(days, { noCache: true });
      let imported = 0, updated = 0, skipped = 0;

      const findByDateStmt = fastify.db.prepare('SELECT id, fonte FROM weights WHERE data = ? ORDER BY id DESC');
      const updateStmt     = fastify.db.prepare('UPDATE weights SET peso = ? WHERE id = ?');
      const insertStmt     = fastify.db.prepare('INSERT INTO weights (data, peso, tipo, fonte) VALUES (?, ?, ?, ?)');

      const trx = fastify.db.transaction((items) => {
        for (const w of items) {
          if (!w.data || w.pesoKg == null) continue;
          const existing = findByDateStmt.all(w.data);
          const hasManual = existing.some(r => (r.fonte || 'manual') === 'manual');
          if (hasManual) { skipped++; continue; }
          const existingGarmin = existing.find(r => r.fonte === 'garmin');
          if (existingGarmin) {
            updateStmt.run(w.pesoKg, existingGarmin.id);
            updated++;
          } else {
            insertStmt.run(w.data, w.pesoKg, 'atual', 'garmin');
            imported++;
          }
        }
      });
      trx(weighins);

      // Atualiza pesoAtual no perfil com o registro mais recente importado do Garmin
      const latestGarmin = fastify.db
        .prepare("SELECT peso FROM weights WHERE fonte='garmin' ORDER BY data DESC LIMIT 1")
        .get();
      if (latestGarmin) {
        const profileRow = fastify.db.prepare('SELECT payload FROM user_profile WHERE id=1').get();
        if (profileRow) {
          try {
            const p = JSON.parse(profileRow.payload || '{}');
            p.pesoAtual = latestGarmin.peso;
            fastify.db
              .prepare('UPDATE user_profile SET payload=?, updated_at=CURRENT_TIMESTAMP WHERE id=1')
              .run(JSON.stringify(p));
          } catch (_) {}
        }
      }

      return { ok: true, days, totalRetornadas: weighins.length, imported, updated, skipped };
    } catch (err) {
      req.log.error({ err }, 'garmin sync-weights falhou');
      if (err.code === 'NO_SESSION') return reply.code(401).send({ error: err.code });
      return reply.code(502).send({ error: 'Falha ao sincronizar pesagens' });
    }
  });

  // ── POST /api/garmin/sync-health ─────────────────────────────────
  fastify.post('/api/garmin/sync-health', async (req, reply) => {
    const days = Math.min(Math.max(parseInt((req.body && req.body.days) || 30, 10) || 30, 1), 365);
    try {
      // Idade fitness só para as datas que faltam — o endpoint dela é por dia
      // (#186). O SQL e o upsert são a fonte única de services/garmin.js.
      const datasIdadeFitness = fastify.db.prepare(garmin.DATAS_SEM_IDADE_FITNESS_SQL)
        .all({ days }).map((r) => r.data);

      const items  = await garmin.listDailyHealth(days, { noCache: true, datasIdadeFitness, log: req.log });
      const upsert = fastify.db.prepare(garmin.DAILY_HEALTH_UPSERT_SQL);
      const trx    = fastify.db.transaction((rows) => rows.forEach((r) => upsert.run(garmin.bindDailyHealth(r))));
      trx(items);
      garmin.persistirProvedor(fastify.db);
      return { ok: true, days, synced: items.length, provedor: garmin.providerInfo().ultimoProvedor };
    } catch (err) {
      req.log.error({ err }, 'garmin sync-health falhou');
      return reply.code(502).send({ error: 'Falha ao sincronizar saude' });
    }
  });

  // ── GET /api/garmin/health?days=N ────────────────────────────────
  fastify.get('/api/garmin/health', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || 30, 10) || 30, 1), 365);
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
    return fastify.db.prepare('SELECT * FROM garmin_daily_health WHERE data >= ? ORDER BY data DESC').all(cutoff);
  });

  // ── GET /api/garmin/activity/:id/polyline ────────────────────────
  // Cache: salva no campo polyline da tabela garmin_activities
  fastify.get('/api/garmin/activity/:id/polyline', async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'id invalido' });
    try {
      const row = fastify.db.prepare('SELECT polyline FROM garmin_activities WHERE id_garmin = ?').get(id);
      if (!row) return reply.code(404).send({ error: 'atividade nao encontrada' });
      if (row.polyline) return { id, polyline: row.polyline, cached: true };
      const polyline = await garmin.getActivityPolyline(id);
      if (polyline) {
        fastify.db.prepare('UPDATE garmin_activities SET polyline = ? WHERE id_garmin = ?').run(polyline, id);
      }
      return { id, polyline, cached: false };
    } catch (err) {
      req.log.warn({ err }, 'garmin polyline falhou');
      return { id, polyline: null, error: 'fetch_failed' };
    }
  });

  // ── GET /api/garmin/activity/:id/hr-zones ────────────────────────
  // Distribuição de tempo por zona de FC (lazy fetch + cache em hr_zones).
  fastify.get('/api/garmin/activity/:id/hr-zones', async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'id invalido' });
    try {
      const row = fastify.db.prepare('SELECT hr_zones FROM garmin_activities WHERE id_garmin = ?').get(id);
      if (!row) return reply.code(404).send({ error: 'atividade nao encontrada' });
      if (row.hr_zones != null) {
        try { return { id, zones: JSON.parse(row.hr_zones), cached: true }; }
        catch (_) { /* cache corrompido — refaz abaixo */ }
      }
      const zones = await garmin.getActivityHrZones(id);
      // Cacheia sempre (mesmo vazio) para não repetir a chamada à Garmin.
      fastify.db.prepare('UPDATE garmin_activities SET hr_zones = ? WHERE id_garmin = ?')
        .run(JSON.stringify(zones || []), id);
      return { id, zones: zones || [], cached: false };
    } catch (err) {
      req.log.warn({ err }, 'garmin hr-zones falhou');
      return { id, zones: [], error: 'fetch_failed' };
    }
  });

  // Parsing compartilhado de hr_zones (JSON [{zona, segundos}, ...], 5 zonas)
  // — usado por /zone-distribution (agregado) e /zone-distribution-by-activity
  // (por atividade, Comparativo de Desempenho/GLOSSARY.md). Devolve [z1..z5]
  // em segundos, ou null se a linha não tiver dado de zona utilizável.
  function _parseHrZonesRow(hrZonesRaw) {
    let zs;
    try { zs = JSON.parse(hrZonesRaw); } catch (_) { return null; }
    if (!Array.isArray(zs) || zs.length === 0) return null;
    const seg = [0, 0, 0, 0, 0];
    let usou = false;
    for (const z of zs) {
      const idx = (z.zona || 0) - 1;
      if (idx >= 0 && idx < 5 && isFinite(z.segundos)) {
        seg[idx] += z.segundos;
        usou = true;
      }
    }
    return usou ? seg : null;
  }

  // ── GET /api/garmin/calorias-mensal ──────────────────────────────
  // Gasto calórico agregado por MÊS, para o bloco de Insights (#182). Só
  // leitura do que já está no banco: nenhum sync, nenhuma chamada externa.
  //
  // Endpoint próprio em vez de acrescentar `calorias` ao /activities/unified:
  // o unified não traz esse campo e é o payload mais consumido do app (cache
  // compartilhado por várias telas em js/core/unified-activities.js) — mexer
  // nele para servir um gráfico só seria tocar caminho quente sem motivo.
  //
  // ⚠️ `data_inicio` JÁ É data local (vem do startTimeLocal do Garmin), então
  // `substr(...,1,7)` basta. NÃO use strftime sobre timestamp UTC aqui: num
  // fuso -03:00 a ride das 21h cai no mês seguinte quando vira o dia 1º — é a
  // mesma armadilha do BUG-#88, que Utils.mesLocalISO existe para evitar no
  // cliente.
  //
  // Só o Garmin: strava_activities NÃO tem coluna de calorias. Medido em
  // produção, 3 das 107 atividades do Strava não têm par em activity_links
  // (2 nos últimos 12 meses), então o furo é quase teórico — e estimar kcal
  // para elas seria pôr número inventado ao lado de número medido.
  fastify.get('/api/garmin/calorias-mensal', async (req) => {
    const months = Math.min(Math.max(parseInt(req.query?.months || 12, 10) || 12, 1), 60);
    const rows = fastify.db.prepare(`
      SELECT substr(data_inicio, 1, 7)        AS mes,
             COUNT(*)                         AS atividades,
             COALESCE(SUM(calorias), 0)       AS kcal,
             COALESCE(SUM(tempo_mov_s), 0)    AS segundos
        FROM garmin_activities
       WHERE data_inicio >= date('now', 'localtime', '-' || @months || ' months')
       GROUP BY mes
       ORDER BY mes
    `).all({ months });

    return {
      meses: months,
      items: rows.map((r) => ({
        mes:         r.mes,
        atividades:  r.atividades,
        kcal:        Math.round(r.kcal),
        segundos:    r.segundos,
        // null, não 0, quando não há tempo em movimento: taxa indefinida é
        // diferente de taxa zero, e 0 na linha do gráfico seria mentira.
        kcalPorHora: r.segundos > 0 ? Math.round(r.kcal / (r.segundos / 3600)) : null,
      })),
    };
  });

  // ── GET /api/garmin/zone-distribution ────────────────────────────
  // Agrega o tempo (segundos) por zona de FC das atividades já sincronizadas
  // (usa o hr_zones cacheado, sem refazer fetch). Garmin usa 5 zonas.
  fastify.get('/api/garmin/zone-distribution', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || 90, 10) || 90, 1), 365);
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
    const rows = fastify.db
      .prepare(`SELECT hr_zones FROM garmin_activities
                WHERE data_inicio >= ? AND hr_zones IS NOT NULL
                  AND hr_zones != '' AND hr_zones != 'null'`)
      .all(cutoff);

    const segPorZona = [0, 0, 0, 0, 0]; // zonas 1..5
    let atividades = 0;
    for (const r of rows) {
      const seg = _parseHrZonesRow(r.hr_zones);
      if (!seg) continue;
      for (let i = 0; i < 5; i++) segPorZona[i] += seg[i];
      atividades++;
    }
    const totalSegundos = segPorZona.reduce((s, v) => s + v, 0);
    return { dias: days, atividades, totalSegundos, segundosPorZona: segPorZona };
  });

  // ── GET /api/garmin/zone-distribution-by-activity ────────────────
  // Igual a /zone-distribution, mas devolve o tempo por zona POR ATIVIDADE
  // em vez de agregado — necessário pro Comparativo de Desempenho recortar
  // dois períodos de 30 dias (GLOSSARY.md "Categoria de zona"). Mesma query/
  // parsing de hr_zones, só sem somar tudo num total único.
  fastify.get('/api/garmin/zone-distribution-by-activity', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || 90, 10) || 90, 1), 365);
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
    const rows = fastify.db
      .prepare(`SELECT id_garmin, data_inicio, hr_zones FROM garmin_activities
                WHERE data_inicio >= ? AND hr_zones IS NOT NULL
                  AND hr_zones != '' AND hr_zones != 'null'`)
      .all(cutoff);

    const items = [];
    for (const r of rows) {
      const seg = _parseHrZonesRow(r.hr_zones);
      if (!seg) continue;
      items.push({ id: r.id_garmin, data: r.data_inicio, segundosPorZona: seg });
    }
    return { dias: days, items };
  });

  // ── GET /api/garmin/calibration ───────────────────────────────────
  // Limiares calibrados (Fase 2 da evolução Desempenho, IDEIA-1+2) — percentil
  // do próprio histórico do atleta pros 3 números que a Sugestão de Treino usa
  // como corte fixo hoje: zona-alvo (p25 de janelas móveis de 30 dias, mesma
  // unidade do sinal real), TSS "treino pesado" (mediana, p50 — centraliza o
  // que js/core/suggestion-history.js calcula inline como fallback) e TSB
  // "Sobrecarga" (p10). Calculado aqui (não no frontend) pra servir desktop e
  // mobile com o mesmo número. Cache de slot único — 1 atleta, 1 resultado —
  // TTL de 7 dias (percentil de 90 dias muda devagar). Fórmulas de TSS/EMA
  // duplicadas de js/core/metrics.js (tssDeAtividade, emaSeries): runtime
  // diferente (Node vs browser), sem import possível — manter em sincronia
  // se a fórmula mudar lá. Datas por corte UTC (Date.now() - N*86400_000),
  // mesmo padrão já usado pelo cutoff de /zone-distribution acima — suficiente
  // pra uma janela de dias, diferente da comparação exata dia-a-dia do
  // Cruzamento sugestão×execução (que por isso usa data local no frontend).
  const CALIB_JANELA_DIAS = 90;
  const CALIB_WARMUP_DIAS = 60; // mesmo warm-up de calcTSBMetrics
  const CALIB_MIN_DIAS = 30;    // abaixo disso, cada limiar cai no valor fixo
  const CALIB_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  let _calibCache = null; // { dados, ts, fcMax }

  // Igual a tssDeAtividade (js/core/metrics.js), exceto pelo console.warn de
  // FC média > FCMax — omitido de propósito (é telemetria de debug de UI, sem
  // valor num cálculo de calibração em background).
  function _calibTss(tempoMovS, fcMedia, fcMax) {
    if (!tempoMovS || !fcMax) return 0;
    const tempoH = tempoMovS / 3600;
    const min = tempoMovS / 60;
    let intensity = min > 0 && min < 45 ? 0.75 : (min > 180 ? 0.65 : 0.70);
    if (fcMedia) intensity = Math.min(fcMedia / fcMax, 1.0);
    return tempoH * intensity * intensity * 100;
  }

  function _calibEmaSeries(serie, tau) {
    const out = [];
    let ema = 0;
    for (let i = 0; i < serie.length; i++) { ema = ema + (serie[i] - ema) / tau; out.push(ema); }
    return out;
  }

  // Percentil por interpolação linear — em p=50 equivale exatamente à mediana
  // (média dos dois valores centrais em array de tamanho par), mesma definição
  // usada em js/core/suggestion-history.js.
  function _calibPercentil(valores, p) {
    if (!valores.length) return 0;
    const ord = [...valores].sort((a, b) => a - b);
    const idx = (p / 100) * (ord.length - 1);
    const lo = Math.floor(idx), hi = Math.ceil(idx);
    return lo === hi ? ord[lo] : ord[lo] + (ord[hi] - ord[lo]) * (idx - lo);
  }

  function _isoSub(n) {
    return new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);
  }

  fastify.get('/api/garmin/calibration', async (req, reply) => {
    const fcMax = parseInt(req.query?.fcMax, 10);
    if (!fcMax || fcMax <= 0 || fcMax > 250) { reply.code(400); return { error: 'fcMax inválido' }; }

    if (_calibCache && _calibCache.fcMax === fcMax && (Date.now() - _calibCache.ts) < CALIB_CACHE_TTL_MS) {
      return _calibCache.dados;
    }

    const cutoff = _isoSub(CALIB_JANELA_DIAS + CALIB_WARMUP_DIAS);
    const rows = fastify.db
      .prepare(`SELECT data_inicio, tempo_mov_s, fc_media, hr_zones
                FROM garmin_activities WHERE data_inicio >= ?`)
      .all(cutoff);

    const tssPorDia = {};
    const zonaPorDia = {};
    for (const r of rows) {
      const tss = _calibTss(r.tempo_mov_s, r.fc_media, fcMax);
      if (tss > 0) tssPorDia[r.data_inicio] = (tssPorDia[r.data_inicio] || 0) + tss;

      if (r.hr_zones && r.hr_zones !== 'null') {
        let zs;
        try { zs = JSON.parse(r.hr_zones); } catch (_) { zs = null; }
        if (Array.isArray(zs)) {
          const arr = zonaPorDia[r.data_inicio] || (zonaPorDia[r.data_inicio] = [0, 0, 0, 0, 0]);
          for (const z of zs) {
            const idx = (z.zona || 0) - 1;
            if (idx >= 0 && idx < 5 && isFinite(z.segundos)) arr[idx] += z.segundos;
          }
        }
      }
    }

    // Amostra = dias com atividade DENTRO da janela de calibração (90 dias),
    // não do período estendido de 150 dias buscado só pro warm-up do TSB.
    const dias90 = [];
    for (let i = CALIB_JANELA_DIAS - 1; i >= 0; i--) dias90.push(_isoSub(i));
    const amostraDias = dias90.filter(d => tssPorDia[d] != null || zonaPorDia[d] != null).length;
    // Amostra específica de TSS — amostraDias combina TSS OU zona; um atleta com
    // muita zona e pouco TSS "real" passaria o gate geral mas teria mediana
    // degenerada (perto de 0). Guard dedicado, mesmo espírito do de zona-alvo.
    const amostraDiasTss = dias90.filter(d => tssPorDia[d] != null).length;

    const fallback = { zonaAlvo: false, tss: false, tsb: false };

    let tssRecuperacaoIgnorada = 50; // referência genérica pré-calibração
    if (amostraDiasTss >= CALIB_MIN_DIAS) {
      tssRecuperacaoIgnorada = _calibPercentil(dias90.map(d => tssPorDia[d] || 0), 50);
    } else {
      fallback.tss = true;
    }

    let zonaAltaMinPct = 0.10;
    if (amostraDias >= CALIB_MIN_DIAS) {
      const serieJanelas = [];
      for (const d of dias90) {
        let altaSeg = 0, totalSeg = 0;
        for (let j = 0; j < 30; j++) {
          const dj = new Date(d + 'T12:00:00'); dj.setDate(dj.getDate() - j);
          const arr = zonaPorDia[dj.toISOString().slice(0, 10)];
          if (!arr) continue;
          altaSeg += (arr[3] || 0) + (arr[4] || 0);
          totalSeg += arr.reduce((s, v) => s + v, 0);
        }
        if (totalSeg > 0) serieJanelas.push(altaSeg / totalSeg);
      }
      if (serieJanelas.length >= CALIB_MIN_DIAS) {
        zonaAltaMinPct = _calibPercentil(serieJanelas, 25);
      } else {
        fallback.zonaAlvo = true;
      }
    } else {
      fallback.zonaAlvo = true;
    }

    let tsbSobrecarga = -20;
    if (amostraDias >= CALIB_MIN_DIAS) {
      const serieTsb = [];
      for (const d of dias90) {
        const refDate = new Date(d + 'T12:00:00');
        const serie60 = [];
        for (let k = 59; k >= 0; k--) {
          const dk = new Date(refDate); dk.setDate(dk.getDate() - k);
          serie60.push(tssPorDia[dk.toISOString().slice(0, 10)] || 0);
        }
        const ctlSerie = _calibEmaSeries(serie60, 42);
        const atlSerie = _calibEmaSeries(serie60, 7);
        const ctl = ctlSerie[ctlSerie.length - 1] || 0;
        const atl = atlSerie[atlSerie.length - 1] || 0;
        serieTsb.push(ctl - atl);
      }
      tsbSobrecarga = _calibPercentil(serieTsb, 10);
    } else {
      fallback.tsb = true;
    }

    const dados = {
      calibradoEm: new Date().toISOString(),
      amostraDias,
      zonaAltaMinPct,
      tssRecuperacaoIgnorada,
      tsbSobrecarga,
      fallback,
    };
    _calibCache = { dados, ts: Date.now(), fcMax };
    return dados;
  });

  // ── GET /api/garmin/activities ───────────────────────────────────
  fastify.get('/api/garmin/activities', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || DEFAULT_DAYS, 10) || DEFAULT_DAYS, 1), 365);
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
    // Colunas explícitas: rowToActivity() não usa polyline/payload/hr_zones.
    const rows = fastify.db
      .prepare(`
        SELECT id_garmin, nome, tipo, data_inicio, inicio_local, distancia_m,
               tempo_mov_s, tempo_total_s, elevacao_m, fc_media, fc_max,
               watts_avg, watts_max, cadencia_avg, velocidade_avg, velocidade_max,
               calorias, device_id, imported_at
          FROM garmin_activities
         WHERE data_inicio >= ?
         ORDER BY inicio_local DESC
      `)
      .all(cutoff);
    return rows.map(rowToActivity);
  });

  // ═══════════════════════════════════════════════════════════════
  // FASE 9 — extras (Training Readiness, Training Status, PBs, Hill+Endurance)
  // ═══════════════════════════════════════════════════════════════

  // Mapa numérico do trainingStatus (Garmin retorna código)
  const TS_LABELS = {
    0: 'NO_STATUS', 1: 'DETRAINING', 2: 'RECOVERY', 3: 'MAINTAINING',
    4: 'PRODUCTIVE', 5: 'RECOVERY', 6: 'PEAKING', 7: 'OVERREACHING',
    8: 'UNPRODUCTIVE', 9: 'STRAINED',
  };

  // ── POST /api/garmin/sync-extras ─────────────────────────────────
  fastify.post('/api/garmin/sync-extras', async (req, reply) => {
    const days = Math.min(Math.max(parseInt((req.body && req.body.days) || 7, 10) || 7, 1), 90);
    try {
      const [readiness, status, prs, scores] = await Promise.all([
        garmin.listTrainingReadiness(days, { noCache: true }).catch(e => { req.log.warn('readiness:' + e.message); return []; }),
        garmin.listTrainingStatus(Math.min(days, 30), { noCache: true }).catch(e => { req.log.warn('status:' + e.message); return []; }),
        garmin.listPersonalRecords({ noCache: true }).catch(e => { req.log.warn('pr:' + e.message); return []; }),
        garmin.listFitnessScores(days, { noCache: true }).catch(e => { req.log.warn('scores:' + e.message); return []; }),
      ]);

      // Upserts
      const upReadiness = fastify.db.prepare(`
        INSERT INTO garmin_training_readiness
          (data, score, level, feedback_short, feedback_long, sleep_score,
           sleep_factor_pct, recovery_time_min, recovery_factor_pct,
           acwr_factor_pct, hrv_factor_pct, hrv_weekly_avg, stress_factor_pct)
        VALUES
          (@data, @score, @level, @feedback_short, @feedback_long, @sleep_score,
           @sleep_factor_pct, @recovery_time_min, @recovery_factor_pct,
           @acwr_factor_pct, @hrv_factor_pct, @hrv_weekly_avg, @stress_factor_pct)
        ON CONFLICT(data) DO UPDATE SET
          score=excluded.score, level=excluded.level,
          feedback_short=excluded.feedback_short, feedback_long=excluded.feedback_long,
          sleep_score=excluded.sleep_score, sleep_factor_pct=excluded.sleep_factor_pct,
          recovery_time_min=excluded.recovery_time_min, recovery_factor_pct=excluded.recovery_factor_pct,
          acwr_factor_pct=excluded.acwr_factor_pct, hrv_factor_pct=excluded.hrv_factor_pct,
          hrv_weekly_avg=excluded.hrv_weekly_avg, stress_factor_pct=excluded.stress_factor_pct
      `);
      const upStatus = fastify.db.prepare(`
        INSERT INTO garmin_training_status
          (data, status_code, status_label, status_feedback, load_ratio, load_balance,
           fitness_trend, fitness_trend_sport, vo2max_cycling, vo2max_generic, weekly_load)
        VALUES
          (@data, @status_code, @status_label, @status_feedback, @load_ratio, @load_balance,
           @fitness_trend, @fitness_trend_sport, @vo2max_cycling, @vo2max_generic, @weekly_load)
        ON CONFLICT(data) DO UPDATE SET
          status_code=excluded.status_code, status_label=excluded.status_label,
          status_feedback=excluded.status_feedback, load_ratio=excluded.load_ratio,
          load_balance=excluded.load_balance, fitness_trend=excluded.fitness_trend,
          fitness_trend_sport=excluded.fitness_trend_sport,
          vo2max_cycling=excluded.vo2max_cycling, vo2max_generic=excluded.vo2max_generic,
          weekly_load=excluded.weekly_load
      `);
      const upPR = fastify.db.prepare(`
        INSERT INTO garmin_personal_records
          (id, type_id, status, valor, activity_id, activity_name, activity_type, pr_date, activity_date)
        VALUES (@id, @type_id, @status, @valor, @activity_id, @activity_name, @activity_type, @pr_date, @activity_date)
        ON CONFLICT(id) DO UPDATE SET
          type_id=excluded.type_id, status=excluded.status, valor=excluded.valor,
          activity_id=excluded.activity_id, activity_name=excluded.activity_name,
          activity_type=excluded.activity_type, pr_date=excluded.pr_date,
          activity_date=excluded.activity_date
      `);
      const upScore = fastify.db.prepare(`
        INSERT INTO garmin_fitness_scores
          (data, hill_score, hill_classification, endurance_score, endurance_classification,
           endurance_gauge_lower, endurance_gauge_upper, vo2_max)
        VALUES
          (@data, @hill_score, @hill_classification, @endurance_score, @endurance_classification,
           @endurance_gauge_lower, @endurance_gauge_upper, @vo2_max)
        ON CONFLICT(data) DO UPDATE SET
          hill_score=excluded.hill_score, hill_classification=excluded.hill_classification,
          endurance_score=excluded.endurance_score,
          endurance_classification=excluded.endurance_classification,
          endurance_gauge_lower=excluded.endurance_gauge_lower,
          endurance_gauge_upper=excluded.endurance_gauge_upper,
          -- preserva o VO2max já gravado quando o sync recente vem sem valor
          -- (a Garmin não retorna max_metrics todo dia); evita apagar o histórico
          vo2_max=COALESCE(excluded.vo2_max, vo2_max)
      `);

      const trx = fastify.db.transaction(() => {
        readiness.forEach(r => upReadiness.run({
          data: r.data, score: r.score ?? null, level: r.level ?? null,
          feedback_short: r.feedbackShort ?? null, feedback_long: r.feedbackLong ?? null,
          sleep_score: r.sleepScore ?? null, sleep_factor_pct: r.sleepScoreFactorPercent ?? null,
          recovery_time_min: r.recoveryTime ?? null, recovery_factor_pct: r.recoveryTimeFactorPercent ?? null,
          acwr_factor_pct: r.acwrFactorPercent ?? null, hrv_factor_pct: r.hrvFactorPercent ?? null,
          hrv_weekly_avg: r.hrvWeeklyAverage ?? null, stress_factor_pct: r.stressHistoryFactorPercent ?? null,
        }));
        status.forEach(s => upStatus.run({
          data: s.data,
          status_code: typeof s.status === 'number' ? s.status : null,
          status_label: typeof s.status === 'number' ? (TS_LABELS[s.status] || null) : (s.status ?? null),
          status_feedback: s.statusFeedback ?? null,
          load_ratio: s.loadRatio ?? null, load_balance: s.loadBalance ?? null,
          fitness_trend: typeof s.fitnessTrend === 'number' ? s.fitnessTrend : null,
          fitness_trend_sport: s.fitnessTrendSport ?? null,
          vo2max_cycling: s.vo2MaxCycling ?? null, vo2max_generic: s.vo2MaxGeneric ?? null,
          weekly_load: s.weeklyTrainingLoad ?? null,
        }));
        prs.forEach(p => upPR.run({
          id: p.id, type_id: p.typeId ?? null, status: p.status ?? null,
          valor: p.value ?? null, activity_id: p.activityId ?? null,
          activity_name: p.activityName ?? null, activity_type: p.activityType ?? null,
          pr_date: p.prDate ?? null, activity_date: p.activityDate ?? null,
        }));
        scores.forEach(s => upScore.run({
          data: s.data, hill_score: s.hillScore ?? null,
          hill_classification: s.hillClassification ?? null,
          endurance_score: s.enduranceScore ?? null,
          endurance_classification: s.enduranceClassification ?? null,
          endurance_gauge_lower: s.enduranceGaugeLower ?? null,
          endurance_gauge_upper: s.enduranceGaugeUpper ?? null,
          vo2_max: s.vo2Max ?? null,
        }));
      });
      trx();

      return {
        ok: true, days,
        readiness: readiness.length, status: status.length,
        prs: prs.length, scores: scores.length,
      };
    } catch (err) {
      req.log.error({ err }, 'garmin sync-extras falhou');
      return reply.code(502).send({ error: 'Falha ao sincronizar extras' });
    }
  });

  // ── GET endpoints dos extras ─────────────────────────────────────
  fastify.get('/api/garmin/training-readiness', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || 14, 10) || 14, 1), 365);
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
    return fastify.db.prepare(
      'SELECT * FROM garmin_training_readiness WHERE data >= ? ORDER BY data DESC'
    ).all(cutoff);
  });

  fastify.get('/api/garmin/training-status', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || 30, 10) || 30, 1), 365);
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
    return fastify.db.prepare(
      'SELECT * FROM garmin_training_status WHERE data >= ? ORDER BY data DESC'
    ).all(cutoff);
  });

  fastify.get('/api/garmin/personal-records', async () => {
    return fastify.db.prepare(
      `SELECT * FROM garmin_personal_records
       WHERE status = 'ACCEPTED'
       ORDER BY pr_date DESC, activity_date DESC`
    ).all();
  });

  fastify.get('/api/garmin/fitness-scores', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || 90, 10) || 90, 1), 365);
    const cutoff = new Date(Date.now() - days * 86400_000).toISOString().slice(0, 10);
    return fastify.db.prepare(
      'SELECT * FROM garmin_fitness_scores WHERE data >= ? ORDER BY data DESC'
    ).all(cutoff);
  });

  // VO2max: resumo sobre todo o historico (nao so a janela recente). A Garmin
  // deste usuario so registra VO2max de corrida ("generic") ate ~2024; nao ha
  // valor recente. Por isso devolvemos o maximo historico (para o card de
  // Recordes) e o ultimo medido com a data (para o card "atual" de Insights).
  // `asOf=YYYY-MM-DD` (#134): faz `latest` significar "último valor ATÉ essa
  // data" em vez do mais recente absoluto. O resumo mensal do Telegram precisa
  // disso para duas coisas: mostrar o VO2máx do mês que fechou (e não um valor
  // de meses depois, se o render for sob demanda) e comparar com o mês anterior
  // — esta tabela guarda uma leitura por dia, mas não havia como pedir "o valor
  // naquele ponto do tempo". Sem o parâmetro, resposta idêntica à de antes.
  // Formato inválido é ignorado (cai no caminho sem filtro) em vez de 400: quem
  // chama é um template de render, e um PNG sem a comparação é melhor que um
  // PNG que não sai.
  fastify.get('/api/garmin/vo2max', async (req) => {
    const asOf = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.asOf || '')) ? req.query.asOf : null;
    const max = fastify.db.prepare(
      `SELECT vo2_max AS value, data AS date FROM garmin_fitness_scores
       WHERE vo2_max IS NOT NULL ORDER BY vo2_max DESC, data DESC LIMIT 1`
    ).get();
    const latest = asOf
      ? fastify.db.prepare(
        `SELECT vo2_max AS value, data AS date FROM garmin_fitness_scores
         WHERE vo2_max IS NOT NULL AND data <= ? ORDER BY data DESC LIMIT 1`
      ).get(asOf)
      : fastify.db.prepare(
        `SELECT vo2_max AS value, data AS date FROM garmin_fitness_scores
         WHERE vo2_max IS NOT NULL ORDER BY data DESC LIMIT 1`
      ).get();
    return { max: max || null, latest: latest || null };
  });
}

module.exports = routes;
