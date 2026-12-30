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
const { calcularCalibracao } = require('../services/calibration');

/* Tetos por rota (#360). O plugin é registrado com `global: false`
   (`server/index.js:106`), então rota que NÃO declara não tem teto NENHUM — e
   este arquivo declarava zero. A regra do CLAUDE.md ("toda rota que chama IA ou
   gera arquivo declara `config.rateLimit`") tinha sido aplicada a IA e a arquivo,
   não a SPAWN e sync externo.

   Os números saem do que cada rota custa, não de um padrão:
   • login 5/min — é SSO via spawn, e o próprio código trata "bloqueou
     temporariamente" como falha esperada: martelar pode TRANCAR A CONTA;
   • syncs 3/min — spawn + chamada externa; o `sync-health` manual passa
     `noCache: true` e, antes da #359, disparava 180 requisições em série;
   • polyline e hr-zones 30/min — um spawn por cache miss, mas é caminho de
     TELA (abrir atividade), então o teto é folgado o suficiente para navegação
     normal e ainda assim corta o laço acidental no front. */
const LIM_LOGIN  = { config: { rateLimit: { max: 5,  timeWindow: '1 minute' } } };
const LIM_SYNC   = { config: { rateLimit: { max: 3,  timeWindow: '1 minute' } } };
const LIM_DETALHE = { config: { rateLimit: { max: 30, timeWindow: '1 minute' } } };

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
      ultimo_provedor, personal_api_falha_desde, personal_api_ultimo_erro,
      personal_api_causa, extras_last_sync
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
      // A causa classificada ('auth' | 'servidor' | 'rate_limit' | 'transporte'
      // | 'token'). É o que deixa a tela AFIRMAR o que aconteceu em vez de
      // supor "se a chave expirou…".
      st.personalApiCausa = meta.personal_api_causa || null;
      // #194: os extras têm ciclo próprio (job diário). Sem este campo na
      // tela, a tabela congelar não aparece em lugar nenhum — foi assim que
      // cinco semanas sem fitness scores passaram sem ninguém ver.
      st.extrasLastSync = meta.extras_last_sync || null;
    }
    /* Saúde POR FONTE do sync (#353). O `lastSyncAt` acima é carimbado apenas
       por `syncGarminActivities`: com saúde, readiness ou pesos falhando em todo
       ciclo, as atividades seguiam entrando, o carimbo continuava fresco e esta
       tela dizia verde enquanto o dado de saúde congelava.
       `erroDesde` é o que separa tropeço de problema instalado — um ciclo ruim
       acontece; três dias de ciclo ruim é outra conversa. */
    /* Contagem de distância incoerente (#270, opção 1 — "só contar").
       O invariante: `velocidade_avg` não pode ser maior que `velocidade_max`, e
       quando é, a distância da Garmin está errada (foi o caso da atividade
       21591570301, consertada à mão na v2.12.59 com a marca
       `distancia_ignorada`). A guarda da rota de recordes (v2.12.58) já impede o
       efeito visível, mas NADA avisava se uma segunda aparecesse — o sync grava
       o que a Garmin mandar.
       Escolhi a opção MENOS invasiva das três que a issue lista: contar e
       mostrar. Marcar sozinho ou corrigir sozinho mexe no caminho quente do sync
       para tratar um caso que aconteceu uma vez em 166 atividades, e
       auto-conserto silencioso pode alterar dado bom se o invariante um dia
       falhar por outro motivo.
       `corrigidas` sai junto porque sem ele o número fica ambíguo: 1 incoerente
       com 1 já marcada é "resolvido", não "pendente". */
    try {
      st.distanciaIncoerente = fastify.db.prepare(`
        SELECT COUNT(*) AS n FROM garmin_activities
        WHERE velocidade_max > 0 AND velocidade_avg > velocidade_max
      `).get().n;
      st.distanciaCorrigidas = fastify.db.prepare(
        'SELECT COUNT(*) AS n FROM garmin_activities WHERE distancia_ignorada = 1'
      ).get().n;
    } catch (_) { /* schema antigo: diagnóstico não derruba o status */ }

    st.fontes = require('../utils/job-meta').lerTodos(fastify.db)
      .filter((r) => r.job.startsWith('sync-'))
      .map((r) => ({
        fonte:      r.job.replace(/^sync-/, ''),
        ultimoOk:   r.ultimo_ok || null,
        ultimoErro: r.ultimo_erro || null,
        erroEm:     r.erro_em || null,
        erroDesde:  r.erro_desde || null,
      }));
    const total = fastify.db.prepare('SELECT COUNT(*) AS n FROM garmin_activities').get();
    st.totalActivities = total?.n || 0;
    return st;
  });

  // ── POST /api/garmin/login ───────────────────────────────────────
  fastify.post('/api/garmin/login', LIM_LOGIN, async (req, reply) => {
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
  fastify.post('/api/garmin/sync', LIM_SYNC, async (req, reply) => {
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
  fastify.post('/api/garmin/sync-weights', LIM_SYNC, async (req, reply) => {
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
  fastify.post('/api/garmin/sync-health', LIM_SYNC, async (req, reply) => {
    const days = Math.min(Math.max(parseInt((req.body && req.body.days) || 30, 10) || 30, 1), 365);
    try {
      // Idade fitness só para as datas que faltam — o endpoint dela é por dia
      // (#186). O SQL e o upsert são a fonte única de services/garmin.js.
      const datasIdadeFitness = fastify.db.prepare(garmin.DATAS_SEM_IDADE_FITNESS_SQL)
        .all({ days }).map((r) => r.data);

      /* O mesmo para o CLI (#359). Aqui pesa MAIS que no scheduler: a rota
         manual passa `noCache: true`, que fura o DiskCache do conector por
         construção — sem o filtro, um clique em "Sincronizar saúde" dispara 180
         requisições em série e segura a fila global por até 120 s. */
      const datasPendentes = fastify.db.prepare(garmin.DATAS_DAILY_HEALTH_PENDENTES_SQL)
        .all({ days, refetch: garmin.DAILY_HEALTH_REFETCH_DIAS }).map((r) => r.data);

      const items  = await garmin.listDailyHealth(days, { noCache: true, datasIdadeFitness, datas: datasPendentes, log: req.log });
      const upsert = fastify.db.prepare(garmin.DAILY_HEALTH_UPSERT_SQL);
      const trx    = fastify.db.transaction((rows) => rows.forEach((r) => upsert.run(garmin.bindDailyHealth(r))));
      trx(items);
      garmin.persistirProvedor(fastify.db);
      return { ok: true, days, synced: items.length, datasPendentes: datasPendentes.length,
               provedor: garmin.providerInfo().ultimoProvedor };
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
  fastify.get('/api/garmin/activity/:id/polyline', LIM_DETALHE, async (req, reply) => {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return reply.code(400).send({ error: 'id invalido' });
    try {
      const row = fastify.db.prepare('SELECT polyline FROM garmin_activities WHERE id_garmin = ?').get(id);
      if (!row) return reply.code(404).send({ error: 'atividade nao encontrada' });
      /* `!= null` e não truthiness (#371): `''` é a SENTINELA de "a Garmin
         afirmou que não há GPS" — atividade de esteira, por exemplo. Antes, só
         polyline não-vazia era cacheada, então todo acesso a uma atividade sem
         GPS repetia o spawn; medido: 4 de 134 atividades estão nesse estado, e o
         custo real não é a chamada, é a espera atrás da fila global (#362).
         O front recebe `''`, que é falsy, então nada muda para quem desenha o
         mapa — a mudança é só não perguntar de novo. */
      if (row.polyline != null) return { id, polyline: row.polyline, cached: true };
      const polyline = await garmin.getActivityPolyline(id, { log: req.log });
      /* Cacheia a AUSÊNCIA como `''`, mas só quando ela é uma afirmação da
         Garmin. Falha de busca estoura no catch abaixo e não chega aqui — é a
         distinção que a #299 estabeleceu entre "não tem GPS" e "não consegui
         perguntar", e cachear a segunda seria apagar o mapa de uma atividade que
         tem rota. */
      fastify.db.prepare('UPDATE garmin_activities SET polyline = ? WHERE id_garmin = ?')
        .run(polyline || '', id);
      return { id, polyline, cached: false };
    } catch (err) {
      /* Fila ocupada é 'busy', não 'fetch_failed' (#362): o dado existe e a
         Garmin não foi sequer consultada — foi o conector que estava tomado pelo
         sync. A distinção importa para a tela, que com `busy` pode convidar a
         tentar de novo em vez de dizer que o mapa não existe, e para o
         diagnóstico: 'fetch_failed' significa que a Garmin falhou. */
      if (err && err.filaOcupada) {
        req.log.info({ id }, 'garmin polyline: conector ocupado — pedido devolvido rápido');
        return { id, polyline: null, error: 'busy' };
      }
      req.log.warn({ err }, 'garmin polyline falhou');
      return { id, polyline: null, error: 'fetch_failed' };
    }
  });

  /* ── GET /api/garmin/activities/details?ids=1,2,3 ──────────────────
     Lote de polyline + zonas de FC (#212). O card das últimas 5 atividades
     fazia DUAS chamadas por atividade — 11 das 14 requisições da seção
     Histórico, medido em 02/12/2026 —, e a mais recente tinha a polyline
     pedida DUAS vezes, porque `renderLast5` e o mapa da última são caminhos
     independentes.

     Mesma semântica das rotas unitárias abaixo, que seguem existindo: lê do
     banco; o que faltar busca na Garmin e cacheia. A busca do que falta é
     PARALELA (Promise.all) para não trocar 10 idas de rede por uma resposta
     serializada — o ganho tem de ser de round-trips, não de latência.

     Teto de 20 ids: é chamada de usuário, não de scheduler, mas um `ids=` longo
     viraria 2×N chamadas à Garmin numa request só. O cliente pede 5. */
  const DETALHES_MAX_IDS = 20;

  fastify.get('/api/garmin/activities/details', async (req, reply) => {
    const brutos = String(req.query?.ids || '').split(',').map((x) => x.trim()).filter(Boolean);
    if (!brutos.length) return reply.code(400).send({ error: 'ids obrigatorio' });
    if (brutos.length > DETALHES_MAX_IDS) {
      return reply.code(400).send({ error: `no maximo ${DETALHES_MAX_IDS} ids por chamada` });
    }
    const ids = [...new Set(brutos.map((x) => parseInt(x, 10)))];
    if (ids.some((n) => !Number.isInteger(n))) {
      return reply.code(400).send({ error: 'id invalido' });
    }

    const t0 = Date.now();
    const sel = fastify.db.prepare('SELECT id_garmin, polyline, hr_zones FROM garmin_activities WHERE id_garmin = ?');
    const updPoly  = fastify.db.prepare('UPDATE garmin_activities SET polyline = ? WHERE id_garmin = ?');
    const updZonas = fastify.db.prepare('UPDATE garmin_activities SET hr_zones = ? WHERE id_garmin = ?');

    const items = await Promise.all(ids.map(async (id) => {
      const row = sel.get(id);
      if (!row) return { id, polyline: null, zones: [], error: 'not_found' };

      // `??` e não `||`: com `||`, a sentinela `''` da #371 virava `null` aqui e o
      // lote voltava a perguntar à Garmin a cada acesso — anulando a correção
      // uma linha depois de ela ser escrita.
      let polyline = row.polyline ?? null;
      let zones = null;
      if (row.hr_zones != null) {
        try { zones = JSON.parse(row.hr_zones); } catch (_) { zones = null; }
      }
      // `== null` e não truthiness: `''` é ausência JÁ CONFIRMADA (#371), então
      // não falta nada a buscar.
      const faltaPoly  = polyline == null;
      const faltaZonas = zones === null;
      if (!faltaPoly && !faltaZonas) return { id, polyline, zones, cached: true };

      /* `error` por item, e a ausência dele é uma AFIRMAÇÃO (#299).
         Até a v2.12.72 o catch abaixo só logava, e o item saía com
         `polyline: null` sem mais nada — o mesmo corpo que uma atividade
         genuinamente sem GPS. O front não tinha como distinguir, então o
         mapa sumia calado tanto numa Garmin fora do ar quanto numa pedalada
         de esteira. Foi assim que a rota morta da #298 passou despercebida.

         O contrato agora:
           polyline: "..."                    → tem mapa
           polyline: null, sem `error`        → a Garmin respondeu: não há GPS
           polyline: null, error:'fetch_failed' → a busca falhou; o dado pode existir

         As zonas seguem virando [] em falha, sem campo próprio: não há
         superfície de erro no gráfico de zonas para alimentar, e inventar uma
         aqui seria escopo de outra fatia. É assimetria consciente, não
         esquecimento. */
      let polyErro = null;
      // Uma atividade sem dado no banco custa até 2 chamadas à Garmin; as de
      // atividades diferentes correm em paralelo pelo Promise.all de fora.
      await Promise.all([
        faltaPoly ? garmin.getActivityPolyline(id, { log: req.log })
          // Mesma sentinela da rota unitária (#371): `''` grava "não há GPS".
          // O `.catch` abaixo é quem separa isto de "não consegui perguntar".
          .then((p) => { polyline = p; updPoly.run(p || '', id); })
          .catch((err) => {
            // Mesma distinção da rota unitária (#362).
            polyErro = (err && err.filaOcupada) ? 'busy' : 'fetch_failed';
            if (polyErro === 'busy') req.log.info({ id }, 'garmin polyline em lote: conector ocupado');
            else req.log.warn({ err, id }, 'garmin polyline em lote falhou');
          }) : null,
        faltaZonas ? garmin.getActivityHrZones(id)
          // Cacheia até vazio, para não repetir a ida à Garmin (igual à rota unitária).
          .then((z) => { zones = z || []; updZonas.run(JSON.stringify(zones), id); })
          .catch((err) => { req.log.warn({ err, id }, 'garmin hr-zones em lote falhou'); zones = []; }) : null,
      ]);
      return { id, polyline, zones: zones || [], cached: false, ...(polyErro ? { error: polyErro } : {}) };
    }));

    /* Instrumentação do custo (#298): desde que a polyline voltou ao conector
       Python, cada busca é um spawn, e `_runExclusive` em services/garmin.js é
       uma fila GLOBAL — compartilhada com o sync. O Promise.all acima dá
       paralelismo nominal que a fila anula, então o lote pode esperar atrás de
       um sync de saúde. Medir antes de otimizar: o conserto certo é preencher
       a polyline no scheduler, não paralelizar contra o rate limit da Garmin. */
    const buscados = items.filter((i) => i.cached === false).length;
    if (buscados) req.log.info({ ms: Date.now() - t0, ids: ids.length, buscados }, 'garmin detalhes em lote');

    return { items };
  });

  // ── GET /api/garmin/activity/:id/hr-zones ────────────────────────
  // Distribuição de tempo por zona de FC (lazy fetch + cache em hr_zones).
  fastify.get('/api/garmin/activity/:id/hr-zones', LIM_DETALHE, async (req, reply) => {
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
      if (idx >= 0 && idx < 5 && Number.isFinite(z.segundos)) {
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
  // como corte fixo. O CÁLCULO mudou-se para services/calibration.js na #289,
  // porque o job do Treino IA precisa do mesmo número sem passar por HTTP
  // (mesmo motivo de services/activities.js). Aqui ficou o que é de rota:
  // validação da query, o cache e a tradução de erro para 400.
  //
  // ⚠️ O CACHE FICA AQUI, e isso é a decisão que torna a extração segura.
  // Ele é por instância de plugin; no service viraria por PROCESSO,
  // compartilhado com a suíte — e como nunca é invalidado (nem após sync),
  // um teste que semeasse atividades envenenaria o próximo por 7 dias de TTL.
  // Cache de slot único — 1 atleta, 1 resultado — TTL de 7 dias (percentil de
  // 90 dias muda devagar).
  const CALIB_CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  let _calibCache = null; // { dados, ts, fcMax }

  fastify.get('/api/garmin/calibration', async (req, reply) => {
    const fcMax = parseInt(req.query?.fcMax, 10);

    if (_calibCache && _calibCache.fcMax === fcMax && (Date.now() - _calibCache.ts) < CALIB_CACHE_TTL_MS) {
      return _calibCache.dados;
    }

    let dados;
    try {
      dados = calcularCalibracao(fastify.db, fcMax);
    } catch (err) {
      // O guard de faixa mora no service desde a #289 — a rota só traduz.
      if (err.fcMaxInvalido) { reply.code(400); return { error: 'fcMax inválido' }; }
      throw err;
    }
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

  // ── POST /api/garmin/sync-extras ─────────────────────────────────
  fastify.post('/api/garmin/sync-extras', LIM_SYNC, async (req, reply) => {
    const days = Math.min(Math.max(parseInt((req.body && req.body.days) || 7, 10) || 7, 1), 90);
    try {
      // coletarExtras distingue FALHA de VAZIO — paridade com o job do
      // scheduler (#194 extraiu o SQL para o service justamente para não
      // haver duas cópias divergindo; isto estende a regra ao tratamento de
      // erro, que era a parte ainda duplicada).
      const { dados: { readiness, status, prs, scores }, falhas } = await garmin.coletarExtras({
        readiness: () => garmin.listTrainingReadiness(days, { noCache: true }),
        status:    () => garmin.listTrainingStatus(Math.min(days, 30), { noCache: true }),
        prs:       () => garmin.listPersonalRecords({ noCache: true }),
        scores:    () => garmin.listFitnessScores(days, { noCache: true }),
      });
      // Log com a mensagem INTEIRA (é o diagnóstico); a resposta leva só
      // `{ nome, causa }` — ver #358 e o JSDoc de `coletarExtras`.
      falhas.forEach((f) => req.log.warn({ falha: f }, `sync-extras ${f.nome} falhou`));

      // Upserts — SQL vem do service (fonte única com o job do scheduler, #194)
      const upReadiness = fastify.db.prepare(garmin.READINESS_UPSERT_SQL);
      const upStatus    = fastify.db.prepare(garmin.TRAINING_STATUS_UPSERT_SQL);
      const upPR        = fastify.db.prepare(garmin.PERSONAL_RECORD_UPSERT_SQL);
      const upScore     = fastify.db.prepare(garmin.FITNESS_SCORE_UPSERT_SQL);

      const trx = fastify.db.transaction(() => {
        readiness.forEach(r => upReadiness.run(garmin.bindReadiness(r)));
        status.forEach(x    => upStatus.run(garmin.bindTrainingStatus(x)));
        prs.forEach(p       => upPR.run(garmin.bindPersonalRecord(p)));
        scores.forEach(x    => upScore.run(garmin.bindFitnessScore(x)));
      });
      trx();

      // ⚠️ Carimbo só com as quatro chamadas OK. O carimbo é o guard de dedup
      // do job diário (extrasRodouHoje): carimbar um backfill manual que
      // falhou no meio suprimiria o job do dia, somando o buraco ao silêncio.
      const completo = falhas.length === 0;
      if (completo) garmin.marcarExtrasSync(fastify.db);

      // `ok` segue true — a REQUISIÇÃO funcionou. Quem quer saber se o dado
      // chegou inteiro lê `completo`/`falhas`. Mudar o `ok` quebraria os dois
      // chamadores (js/garmin.js:340 e js/backup.js:477), que hoje julgam o
      // passo por `.error` e pelas contagens.
      return {
        ok: true, days, completo,
        // Sem `mensagem`: era por ela que o stderr do Python chegava ao
        // navegador (#358).
        falhas: falhas.map(({ nome, causa }) => ({ nome, causa })),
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
