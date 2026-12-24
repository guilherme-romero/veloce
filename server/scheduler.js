/* ═══════════════════════════════════════════════════════════════════════
   SCHEDULER — sincronização automática a cada 30 minutos (horário local).
   Chamado uma vez em index.js após o servidor subir.
═══════════════════════════════════════════════════════════════════════ */
const garmin = require('./services/garmin');
const strava = require('./services/strava');
const { autoFillBike } = require('./utils/training-log-helper');
const { runMatching }  = require('./utils/activity-matcher');
const { getUnifiedActivities } = require('./services/activities');
const { analisar, lerCache, gerarEArmazenarAnalise } = require('./services/performance-analysis');
const pushDigest = require('./services/push-digest');
const calendarOutbox = require('./services/calendar-outbox');
const calendarInbox = require('./services/calendar-inbox');
const manutencao = require('./services/manutencao');
const jobMeta = require('./utils/job-meta');
const treinoIa = require('./services/weekly-training-plan');
const { diaLocalKey } = require('./utils/datas');
const { Utils } = require('./utils/core-modules');

const SYNC_INTERVAL_MIN = 30;     // intervalo do sync automático (minutos)
const CHECK_INTERVAL_MS = 60_000; // verifica a cada minuto
const ANALISE_HORA      = 6;      // horário fixo (local da LXC, America/Sao_Paulo) do job de IA
const RELATORIO_HORA    = 8;      // dia 1º: envio do relatório mensal pelo Telegram (#95)
const PUSH_HORA         = 18;     // digest de push da véspera dos passeios (#3 F2)
// Não há mais TREINO_IA_DIA: desde a #160 o job é avaliado TODO DIA nesta
// hora, e quem decide se há trabalho é planoCobreSemanaAtual() no service.
const TREINO_IA_HORA    = 6;      // geração automática do plano semanal de Treino IA (#136)
// #194 — extras do Garmin (estado de treino, PRs, Hill+Endurance) uma vez por
// DIA, não no ciclo de 30 min. O hill-score do CLI faz 3 chamadas HTTP por dia
// pedido (hill + endurance + max_metrics) e o training-status faz 1: com
// days=7 no ciclo seriam 29 × 48 = 1.392 chamadas/dia, a mesma armadilha que a
// idade fitness da #186 já pagou. São métricas de granularidade diária — pedir
// 48× por dia não traz frescor, só cota. 7h e não 6h para não empilhar com a
// análise de performance e o Treino IA no mesmo tick.
const EXTRAS_HORA       = 7;
// Janela do job. 7 dias e não 1 porque a janela é o auto-conserto: se um dia
// falhar, ou a Garmin publicar o score com atraso, a execução seguinte
// preenche o buraco sem ninguém clicar em nada. Teto do training-status no
// CLI é 30 — manter abaixo disso.
const EXTRAS_DIAS       = 7;

// Manutenção/expurgo: DOMINGO às 3h30. Meia hora depois do snapshot semanal
// (veloce-backup.timer, domingo 03:00) de propósito — o VACUUM reescreve o
// banco, e é melhor que o backup da semana seja tirado ANTES disso, não no
// meio. Fora da janela de uso em qualquer caso.
const MANUTENCAO_DIA  = 0;   // 0 = domingo (Date.getDay)
const MANUTENCAO_HORA = 3;
const MANUTENCAO_MIN  = 30;

// Evita disparo duplo no mesmo slot (chave = "YYYY-MM-DD:HH:bloco")
const _synced = new Set();
// Evita disparo duplo da Análise de Performance no mesmo dia (chave = "YYYY-MM-DD")
const _analisadoHoje = new Set();
/* O relatório mensal NÃO usa Set de memória (#351) — a dedup vive em `job_meta`,
   carimbada só em sucesso. Ver o bloco do job, no fim do arquivo. */
const JOB_RELATORIO = 'relatorio-mensal';

// diaLocalKey vem de ./utils/datas — extraído daqui quando o job do Treino
// IA (#136) passou a precisar da mesma chave de dia local no service.

function slotKey() {
  const now = new Date();
  const block = Math.floor(now.getMinutes() / SYNC_INTERVAL_MIN);
  return `${now.toISOString().slice(0, 10)}:${now.getHours()}:${block}`;
}

// ── Garmin: atividades de bike ─────────────────────────────────────────
async function syncGarminActivities(db, log) {
  const upsert = db.prepare(garmin.ACTIVITY_UPSERT_SQL);
  // Preparado uma vez (fora da transação) — só distingue import de update.
  const exists = db.prepare('SELECT 1 FROM garmin_activities WHERE id_garmin = ?');

  const acts      = await garmin.listActivities(90);
  const bikeActs  = acts.filter(garmin.isBikeActivity);
  let imported = 0, updated = 0;
  const novos = [];   // ids importados AGORA — ver preencherPolylines (#338)

  const trx = db.transaction((items) => {
    for (const a of items) {
      const startLocal = a.startTimeLocal || a.startTimeGMT;
      if (!startLocal) continue;
      // Sem startTimeLocal, inicio_local fica null e o matcher com a Strava
      // devolve Infinity — a atividade NUNCA casa (BUG-065). Nao inventamos o
      // horario local a partir do GMT: rotular GMT como local seria errado e o
      // desvio de 3h continuaria fora da tolerancia de 300s. Fica registrado.
      if (!a.startTimeLocal) {
        log.warn({ activityId: a.activityId, startTimeGMT: a.startTimeGMT },
          'garmin: atividade sem startTimeLocal — nao vai casar com a Strava');
      }
      const dataIso = String(startLocal).slice(0, 10);
      const before = exists.get(a.activityId);
      upsert.run({
        id_garmin:      a.activityId,
        nome:           a.activityName   || null,
        tipo:           a.activityType   || null,
        data_inicio:    dataIso,
        inicio_local:   a.startTimeLocal || null,
        inicio_gmt:     a.startTimeGMT   || null,
        distancia_m:    a.distance       ?? null,
        tempo_mov_s:    a.movingDuration != null ? Math.round(a.movingDuration) : null,
        tempo_total_s:  a.duration       != null ? Math.round(a.duration)       : null,
        elevacao_m:     a.elevationGain  ?? null,
        fc_media:       a.averageHR      ?? null,
        fc_max:         a.maxHR          ?? null,
        watts_avg:      a.averagePower   ?? null,
        watts_max:      a.maxPower       ?? null,
        cadencia_avg:   a.averageBikingCadenceInRevPerMinute ?? null,
        velocidade_avg: a.averageSpeed   ?? null,
        velocidade_max: a.maxSpeed       ?? null,
        calorias:       a.calories       ?? null,
        device_id:      a.deviceId       ?? null,
        payload:        JSON.stringify(a),
      });
      if (before) updated++; else imported++;
      if (!before) novos.push(a.activityId);   // #338 — só o que chegou agora
      autoFillBike(db, dataIso, {
        km:        a.distance != null ? +(a.distance / 1000).toFixed(2) : null,
        tempoMovS: a.movingDuration != null ? Math.round(a.movingDuration) : null,
        elevM:     a.elevationGain ?? null,
        fcMedia:   a.averageHR ?? null,
        fcMax:     a.maxHR ?? null,
      }, 'garmin', a.activityId);
    }
  });
  trx(bikeActs);

  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO garmin_sync_meta (id, last_sync, last_count, last_total_count) VALUES (1, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      last_sync=excluded.last_sync, last_count=excluded.last_count,
      last_total_count=excluded.last_total_count
  `).run(nowIso, bikeActs.length, acts.length);

  const polys = await preencherPolylines(db, novos, log);

  log.info({ imported, updated, total: bikeActs.length, polylines: polys },
           '[scheduler] garmin atividades');
  return { imported, updated, polylines: polys };
}

/* Preenche a polyline das atividades RECÉM-IMPORTADAS (#338).
 *
 * Por que tirar isso do caminho do usuário: desde a #298 cada polyline é um
 * SPAWN do conector Python, buscado sob demanda ao abrir o Histórico. Medido no
 * journal de produção, três aberturas: 958 ms, 2.840 ms e 1.222 ms — sempre com
 * `buscados=1`, porque o cache cobre as outras quatro. Tolerável hoje, e ruim em
 * dois cenários que o número não mostra: cinco atividades novas (volta de
 * viagem) serializam cinco spawns, e a abertura que cai numa virada de :00/:30
 * espera o sync inteiro na frente — a fila é a mesma (#362).
 *
 * As decisões que a issue deixou em aberto, resolvidas aqui:
 *   • FORA da transação — ela é síncrona e a busca é um spawn;
 *   • só o que foi importado AGORA (`!before`), nunca varredura geral: a
 *     `listActivities(90)` devolve 90 dias e isso seriam dezenas de spawns por
 *     ciclo;
 *   • TETO por ciclo, para um backlog não virar maratona de spawns — o resto cai
 *     no ciclo seguinte, porque continua sem polyline no banco;
 *   • falha NÃO carimba nada: a atividade segue com `polyline NULL` e a próxima
 *     passada tenta de novo (a lição da #228);
 *   • a rota sob demanda PERMANECE como rede — isto é o caminho rápido, não a
 *     única porta.
 *
 * ⚠️ A issue listava "atividade sem GPS seria retentada para sempre" como ponto
 * em aberto. A #371 (v2.12.114) resolveu isso antes: `''` é a sentinela de "a
 * Garmin afirmou que não há GPS", e a gravação abaixo a usa — esteira entra uma
 * vez e nunca mais. */
const POLYLINES_POR_CICLO = 3;

async function preencherPolylines(db, ids, log) {
  if (!ids.length) return 0;
  const alvo = ids.slice(0, POLYLINES_POR_CICLO);
  const upd = db.prepare('UPDATE garmin_activities SET polyline = ? WHERE id_garmin = ?');
  let feitas = 0;
  for (const id of alvo) {
    try {
      const p = await garmin.getActivityPolyline(id, { log });
      upd.run(p || '', id);   // `|| ''` grava a ausência confirmada (#371)
      feitas++;
    } catch (err) {
      // Sem carimbo e sem sentinela: a atividade continua com `polyline NULL`, e
      // é esse NULL que faz a próxima passada — ou a rota sob demanda — tentar de
      // novo. Falha aqui não pode virar "sem mapa" permanente.
      log.warn({ err, id }, '[scheduler] polyline do sync falhou — fica para a próxima passada');
    }
  }
  if (ids.length > alvo.length) {
    log.info({ pendentes: ids.length - alvo.length },
      '[scheduler] polylines além do teto do ciclo — o próximo continua');
  }
  return feitas;
}

// ── Garmin: saúde diária ───────────────────────────────────────────────
async function syncGarminHealth(db, log) {
  // As datas sem idade fitness vão para o provedor porque o endpoint dela é
  // POR DIA: sem esse filtro, 30 dias × 48 ciclos seriam 1.440 chamadas
  // diárias. No primeiro sync depois do deploy isto backfilla o período; do
  // segundo em diante só o dia de hoje está pendente (#186).
  const datasIdadeFitness = db.prepare(garmin.DATAS_SEM_IDADE_FITNESS_SQL)
    .all({ days: 30 }).map((r) => r.data);

  /* E o mesmo filtro para o CLI inteiro (#359): cada data custa SEIS
     requisições sequenciais, então pedir os 30 dias refaz 29 datas imutáveis.
     A janela de refetch garante que o dado recente — sono consolidado de
     madrugada, passos do dia — continue sendo atualizado. */
  const datasPendentes = db.prepare(garmin.DATAS_DAILY_HEALTH_PENDENTES_SQL)
    .all({ days: 30, refetch: garmin.DAILY_HEALTH_REFETCH_DIAS }).map((r) => r.data);

  const items  = await garmin.listDailyHealth(30, { datasIdadeFitness, datas: datasPendentes, log });
  const upsert = db.prepare(garmin.DAILY_HEALTH_UPSERT_SQL);
  const trx    = db.transaction((rows) => rows.forEach((r) => upsert.run(garmin.bindDailyHealth(r))));
  trx(items);
  garmin.persistirProvedor(db);
  const prov = garmin.providerInfo();
  log.info({ synced: items.length, provedor: prov.ultimoProvedor,
             idadeFitnessBuscadas: datasIdadeFitness.length,
             // 6 requisições por data no caminho Python — é o número que diz se
             // o filtro da #359 está funcionando.
             datasPendentes: datasPendentes.length },
           '[scheduler] garmin saúde');
}

// ── Garmin: readiness ──────────────────────────────────────────────────
// SQL e bind vêm do service desde a #194 — eram cópia literal do que a rota
// POST /api/garmin/sync-extras já tinha.
async function syncGarminReadiness(db, log) {
  const items = await garmin.listTrainingReadiness(14);
  const upsert = db.prepare(garmin.READINESS_UPSERT_SQL);
  const trx = db.transaction((rows) => rows.forEach(r => upsert.run(garmin.bindReadiness(r))));
  trx(items);
  log.info({ synced: items.length }, '[scheduler] garmin readiness');
}

// ── Garmin: extras — estado de treino, PRs, Hill+Endurance (#194) ──────
// Job DIÁRIO (ver EXTRAS_HORA). Até a #194 nada disso estava no ciclo: só
// entrava pela rota manual, que rodou por último em 26/10 — e o card de
// Hill+Endurance em Insights se esconde quando a tabela não tem os últimos 14
// dias, levando com ele o modal do Guia do Endurance Score.
//
// Cada chamada tem catch próprio devolvendo []: uma falha de PR não pode
// custar o score do dia. Mesmo tratamento da rota (via garmin.coletarExtras).
//
// ⚠️ O CARIMBO SÓ SAI SE AS TRÊS PASSAREM. Em 02–05/12/2026 o venv do conector
// Python quebrou, as três chamadas falharam, voltaram [] e o
// `marcarExtrasSync` rodava de qualquer forma: `extras_last_sync` ficou "de
// hoje às 7h" por três dias em que nada chegou, e como ele É o guard de dedup
// (extrasRodouHoje), ele também SUPRIMIA a retentativa. O carimbo afirmava "o
// job rodou" quando a leitura honesta era "os dados chegaram".
//
// Não carimbar numa falha custa no máximo UMA retentativa: o job só dispara
// quando a hora é EXTRAS_HORA, que tem dois ticks (:00 e :30). O gate da hora
// é o que impede isto de virar loop no ciclo de 30 min — e é a mesma
// filosofia que extrasRodouHoje já aplica ao devolver false para lixo na
// coluna: o modo de falha certo é rodar, não nunca rodar.
async function syncGarminExtras(db, log) {
  /* O `hill-score` faz TRÊS requisições por data (#361): 7 dias = 21, e 42 no dia
     em que o job falha e o tick de :30 repete. O piso vem de `extras_last_sync`,
     carimbado só em sucesso — job que rodou ontem pede 2 datas (6 chamadas), job
     parado há dias pede o intervalo todo, e banco sem carimbo pede a janela
     inteira. O auto-conserto que a janela existe para dar (ver o comentário
     acima) fica preservado.
     ⚠️ Só aqui, não na rota manual de extras: lá o usuário pediu N dias
     explicitamente, e filtrar pelo carimbo devolveria menos do que ele pediu. */
  const datasScores = db.prepare(garmin.DATAS_FITNESS_SCORES_PENDENTES_SQL)
    .all({ days: EXTRAS_DIAS }).map((r) => r.data);

  const { dados: { status, prs, scores }, falhas } = await garmin.coletarExtras({
    status: () => garmin.listTrainingStatus(EXTRAS_DIAS),
    prs:    () => garmin.listPersonalRecords(),
    scores: () => garmin.listFitnessScores(EXTRAS_DIAS, { datas: datasScores }),
  });
  falhas.forEach((f) => log.warn({ falha: f }, `[scheduler] extras ${f.nome} falhou`));

  const upStatus = db.prepare(garmin.TRAINING_STATUS_UPSERT_SQL);
  const upPR     = db.prepare(garmin.PERSONAL_RECORD_UPSERT_SQL);
  const upScore  = db.prepare(garmin.FITNESS_SCORE_UPSERT_SQL);
  const trx = db.transaction(() => {
    status.forEach(x => upStatus.run(garmin.bindTrainingStatus(x)));
    prs.forEach(p    => upPR.run(garmin.bindPersonalRecord(p)));
    scores.forEach(x => upScore.run(garmin.bindFitnessScore(x)));
  });
  trx();

  // `datasScores` no log: 3 requisições por data é o que diz se o filtro da #361
  // está valendo — `scores.length` sozinho não distingue "pedi pouco" de
  // "a Garmin não tinha nada".
  const contagens = { status: status.length, prs: prs.length, scores: scores.length,
                      datasScores: datasScores.length };

  if (falhas.length) {
    // Sem carimbo: o tick de :30 tenta de novo, e se ele também falhar a
    // janela de EXTRAS_DIAS do dia seguinte preenche o buraco — o
    // auto-conserto que a #194 projetou e que o carimbo cego anulava.
    log.warn({ ...contagens, falhas },
             '[scheduler] garmin extras INCOMPLETO — carimbo não gravado');
    return { ...contagens, completo: false, falhas };
  }

  garmin.marcarExtrasSync(db);
  log.info(contagens, '[scheduler] garmin extras');
  return { ...contagens, completo: true, falhas: [] };
}

// Guard de dedup do job de extras. PERSISTENTE, não um Set em memória: a hora
// tem dois ticks (:00 e :30) e um restart entre eles zeraria o Set, pagando as
// 29 chamadas de novo — a mesma razão do planoGeradoHoje do Treino IA. Falha
// de leitura devolve false: o modo de falha certo é rodar, não nunca rodar.
function extrasRodouHoje(db) {
  const ultimo = garmin.lerExtrasSync(db);
  if (!ultimo) return false;
  const d = new Date(ultimo);
  if (isNaN(d)) return false;
  return diaLocalKey(d) === diaLocalKey(new Date());
}

// ── Garmin: pesagens ───────────────────────────────────────────────────
async function syncGarminWeights(db, log) {
  const weighins = await garmin.listWeighIns(30);
  const findStmt = db.prepare('SELECT id, fonte FROM weights WHERE data = ? ORDER BY id DESC');
  const updateStmt = db.prepare('UPDATE weights SET peso = ? WHERE id = ?');
  const insertStmt = db.prepare('INSERT INTO weights (data, peso, tipo, fonte) VALUES (?, ?, ?, ?)');
  let imported = 0;

  const trx = db.transaction((items) => {
    for (const w of items) {
      if (!w.data || w.pesoKg == null) continue;
      const existing = findStmt.all(w.data);
      if (existing.some(r => (r.fonte || 'manual') === 'manual')) continue;
      const existingGarmin = existing.find(r => r.fonte === 'garmin');
      if (existingGarmin) {
        updateStmt.run(w.pesoKg, existingGarmin.id);
      } else {
        insertStmt.run(w.data, w.pesoKg, 'atual', 'garmin');
        imported++;
      }
    }
  });
  trx(weighins);

  // Atualiza pesoAtual no perfil
  const latest = db.prepare("SELECT peso FROM weights WHERE fonte='garmin' ORDER BY data DESC LIMIT 1").get();
  if (latest) {
    const row = db.prepare('SELECT payload FROM user_profile WHERE id=1').get();
    if (row) {
      try {
        const p = JSON.parse(row.payload || '{}');
        p.pesoAtual = latest.peso;
        db.prepare('UPDATE user_profile SET payload=?, updated_at=CURRENT_TIMESTAMP WHERE id=1').run(JSON.stringify(p));
      } catch (_) {}
    }
  }
  log.info({ imported, total: weighins.length }, '[scheduler] garmin pesos');
}

// ── Strava: atividades ─────────────────────────────────────────────────
// DESLIGADO no sync automatico desde 2026-08-30: o Strava mudou a politica de
// uso das APIs e a integracao passou a responder 403 (Application Inactive).
// A tentativa a cada 30 min so acumulava ruido no log (330 erros em uma semana)
// sem tocar em dado nenhum. A Garmin atende o projeto; migrar o Strava para o
// modelo novo esta no treino_bike_docs/ROADMAP.md como evolutiva futura, sem previsao.
// Para religar sem mexer no codigo: STRAVA_AUTO_SYNC=on no server/.env.
// A rota MANUAL (POST /api/strava/sync) continua ativa de proposito — serve
// para testar quando a migracao acontecer.
// A flag mora em services/strava.js (`autoSyncHabilitado`) para que a rota
// /api/strava/status possa devolvê-la à UI — assim o toggle da #135 não promete
// um sync periódico que o servidor não executa. Aqui era um `const` de módulo,
// avaliado no require; a função também torna a flag alterável em teste.
async function syncStravaActivities(db, log) {
  if (!strava.autoSyncHabilitado()) { log.info('[scheduler] strava: sync automatico desligado por ambiente — pulando'); return; }
  if (!syncAutoLigado(db, 'stravaSyncAuto')) { log.info('[scheduler] strava: toggle de Conexões desligado — pulando'); return; }
  if (!strava.isConfigured()) { log.info('[scheduler] strava não configurado — pulando'); return; }

  const days = 30;
  const after = Math.floor((Date.now() - days * 86400_000) / 1000);
  const activities = await strava.listActivities({ after });
  const bikeActs = activities.filter(strava.isBikeActivity);

  const upsert = db.prepare(`
    INSERT INTO strava_activities (
      id_strava, nome, tipo, data_inicio, inicio_iso,
      distancia_m, tempo_mov_s, tempo_total_s, elevacao_m,
      fc_media, fc_max, watts_avg, cadencia_avg,
      velocidade_avg, velocidade_max, kudos, payload
    ) VALUES (
      @id_strava, @nome, @tipo, @data_inicio, @inicio_iso,
      @distancia_m, @tempo_mov_s, @tempo_total_s, @elevacao_m,
      @fc_media, @fc_max, @watts_avg, @cadencia_avg,
      @velocidade_avg, @velocidade_max, @kudos, @payload
    )
    ON CONFLICT(id_strava) DO UPDATE SET
      nome=excluded.nome, tipo=excluded.tipo, distancia_m=excluded.distancia_m,
      tempo_mov_s=excluded.tempo_mov_s, tempo_total_s=excluded.tempo_total_s,
      elevacao_m=excluded.elevacao_m, fc_media=excluded.fc_media, fc_max=excluded.fc_max,
      watts_avg=excluded.watts_avg, cadencia_avg=excluded.cadencia_avg,
      velocidade_avg=excluded.velocidade_avg, velocidade_max=excluded.velocidade_max,
      kudos=excluded.kudos, payload=excluded.payload
  `);
  // Preparado uma vez (fora da transação) — só distingue import de update.
  const exists = db.prepare('SELECT 1 FROM strava_activities WHERE id_strava = ?');

  let imported = 0, updated = 0, semHoraLocal = 0;
  const trx = db.transaction((items) => {
    for (const a of items) {
      // Hora local vem de uma fonte só (#355) — ver services/strava.js
      const inicioIso = strava.inicioLocalIso(a);
      const dataIso = (inicioIso || '').slice(0, 10);
      if (!dataIso) { semHoraLocal++; continue; }
      const before = exists.get(a.id);
      upsert.run({
        id_strava:      a.id,
        nome:           a.name || null,
        tipo:           a.sport_type || a.type || null,
        data_inicio:    dataIso,
        inicio_iso:     inicioIso,
        distancia_m:    a.distance ?? null,
        tempo_mov_s:    a.moving_time ?? null,
        tempo_total_s:  a.elapsed_time ?? null,
        elevacao_m:     a.total_elevation_gain ?? null,
        fc_media:       a.average_heartrate ?? null,
        fc_max:         a.max_heartrate ?? null,
        watts_avg:      a.average_watts ?? null,
        cadencia_avg:   a.average_cadence ?? null,
        velocidade_avg: a.average_speed ?? null,
        velocidade_max: a.max_speed ?? null,
        kudos:          a.kudos_count ?? null,
        payload:        JSON.stringify(a),
      });
      if (before) updated++; else imported++;
      autoFillBike(db, dataIso, {
        km:        a.distance != null ? +(a.distance / 1000).toFixed(2) : null,
        tempoMovS: a.moving_time ?? null,
        elevM:     a.total_elevation_gain ?? null,
        fcMedia:   a.average_heartrate ?? null,
        fcMax:     a.max_heartrate ?? null,
      }, 'strava', a.id);
    }
  });
  trx(bikeActs);

  const nowIso = new Date().toISOString();
  db.prepare(`
    INSERT INTO strava_sync_meta (id, last_sync, last_count) VALUES (1, ?, ?)
    ON CONFLICT(id) DO UPDATE SET last_sync=excluded.last_sync, last_count=excluded.last_count
  `).run(nowIso, bikeActs.length);

  runMatching(db);
  if (semHoraLocal) {
    log.warn({ semHoraLocal }, '[scheduler] strava: atividades sem hora local e sem utc_offset — ignoradas (#355)');
  }
  log.info({ imported, updated, total: bikeActs.length }, '[scheduler] strava atividades');
}

// ── Toggle de ativação por conexão (#135) ──────────────────────────────
// Lê um booleano do JSON de `user_profile` e gateia SÓ o sync automático: o
// sync manual, o "Sincronizar tudo" da Home e o login do Garmin seguem
// funcionando com o toggle desligado (decisão de produto da #135).
//
// `undefined` = LIGADO, e essa inversão é deliberada. O outro toggle do
// perfil (`relatorioMensalTelegram`) é opt-in e usa `!!valor`, então nasce
// desligado; aqui o valor ausente significa "perfil nunca salvou esta chave",
// e tratar isso como desligado pararia o sync de quem nunca abriu o Perfil —
// uma feature nova silenciando uma integração que já funcionava.
//
// Qualquer falha de leitura/parse também devolve `true`: o modo de falha certo
// é continuar sincronizando, não parar sem o usuário ter pedido.
function syncAutoLigado(db, chave) {
  try {
    const row = db.prepare('SELECT payload FROM user_profile WHERE id=1').get();
    if (!row) return true;
    const v = JSON.parse(row.payload || '{}')[chave];
    return v === undefined ? true : !!v;
  } catch (_) {
    return true;
  }
}

// ── Sync completo ──────────────────────────────────────────────────────
async function runFullSync(db, log) {
  log.info('[scheduler] iniciando sync automático');
  const garminOk = garmin.isConfigured() && syncAutoLigado(db, 'garminSyncAuto');
  const results = { garmin: {}, strava: {}, errors: [] };

  /* Cada fonte carimba o PRÓPRIO resultado em `job_meta` (#353).
     Antes, só `syncGarminActivities` tocava o `last_sync` que o status exibe. Se
     saúde, readiness ou pesos falhassem em TODO ciclo, as atividades seguiam
     entrando, o carimbo continuava fresco e a tela ficava verde enquanto o dado
     de saúde congelava — com um `warn` a cada 30 min no journal, que o próprio
     `services/garmin.js:40` já diz que ninguém lê ("log sem tela ninguém lê").
     Carimbo só em sucesso é seguro aqui: nenhum destes é guard de execução, ao
     contrário do `extras_last_sync`. */
  const porFonte = async (fonte, fn) => {
    try {
      const r = await fn();
      jobMeta.marcarOk(db, `sync-${fonte}`);
      return r;
    } catch (e) {
      jobMeta.marcarErro(db, `sync-${fonte}`, e && e.message);
      results.errors.push(`${fonte}: ${e.message}`);
      return undefined;
    }
  };

  if (garminOk) {
    results.garmin.acts = await porFonte('garmin-acts', () => syncGarminActivities(db, log));
    await porFonte('garmin-health', () => syncGarminHealth(db, log));
    await porFonte('garmin-readiness', () => syncGarminReadiness(db, log));
    await porFonte('garmin-weights', () => syncGarminWeights(db, log));
  } else if (!garmin.isConfigured()) {
    log.info('[scheduler] garmin sem sessão — pulando');
  } else {
    log.info('[scheduler] garmin: toggle de Conexões desligado — pulando');
  }

  await porFonte('strava', () => syncStravaActivities(db, log));

  if (results.errors.length) log.warn({ errors: results.errors }, '[scheduler] sync com erros');
  else log.info('[scheduler] sync automático concluído');
}

// ── Análise de Performance automática (6h) ──────────────────────────────
// Roda depois do sync (a Atividade de referência precisa já estar no banco).
// Só chama a IA se a referência mudou desde a última análise cacheada —
// evita gastar cota Gemini/Groq em dias sem treino novo (decisão do grilling
// desta feature). Sem retry no mesmo dia se falhar: a UI mostra o cache
// antigo até a tentativa de amanhã às 6h — mesmo comportamento já existente
// quando a IA falha sob demanda.
async function runAnalisePerformance(db, log) {
  const { items } = getUnifiedActivities(db, 365);
  const resultado = analisar({ activities: items });
  if (!resultado.ok) {
    log.info('[scheduler] análise de performance: grupo de comparação insuficiente — pulando');
    return;
  }

  const cache = lerCache(db);
  if (cache && cache.atividade_referencia_id === String(resultado.referenciaId)) {
    log.info('[scheduler] análise de performance: referência sem mudança — pulando (sem gastar IA)');
    return;
  }

  const ultima = resultado.grupo[resultado.grupo.length - 1];
  const grupoResumo = {
    tamanho:     resultado.grupo.length,
    distanciaKm: Math.round(ultima.distanciaKm),
    elevacaoM:   Math.round(ultima.elevacaoM || 0),
  };

  try {
    const row = await gerarEArmazenarAnalise(db, { referenciaId: resultado.referenciaId, deltas: resultado.deltas, grupoResumo });
    const payload = JSON.parse(row.payload);
    log.info({ provider: payload.provider, model: payload.model, custoIA: row.custoIA },
      '[scheduler] análise de performance gerada');
    /* #373 — a cascata acertou, mas DEPOIS de alguém falhar. Sem este aviso, um
       provedor 100% morto fica invisível enquanto o fallback segura a feature: é
       literalmente o caso que a #163 documentou, e o aviso existia só no Treino
       IA. */
    if (row.tentativasFalhas && row.tentativasFalhas.length) {
      log.warn({ tentativasFalhas: row.tentativasFalhas },
        '[scheduler] análise de performance: a cascata só acertou DEPOIS de falhas — verificar provedor');
    }
    if (row.custoIA && row.custoIA.posicaoNaFila > 1) {
      log.warn({ posicaoNaFila: row.custoIA.posicaoNaFila, filaTamanho: row.custoIA.filaTamanho },
        '[scheduler] análise de performance: o provedor PREFERIDO não atendeu');
    }
  } catch (e) {
    log.warn({ err: e.message, cascata: e.cascata, usoDescartado: e.usoDescartado },
      '[scheduler] análise de performance: todos os provedores de IA falharam — tenta de novo amanhã');
  }
}

// ── Relatório mensal pelo Telegram (#95, dia 1º) ─────────────────────────
// Gera o PNG resumido (últimos 30 dias) e envia pelo bot. Pula sem ruído se o
// Telegram não está configurado (.env) ou se o toggle do Perfil está desligado
// — mesmo padrão opt-in das outras integrações. Sem retry no mesmo mês: se
// falhar, tenta de novo no dia 1º seguinte.
async function runRelatorioMensal(db, log) {
  const telegram = require('./services/telegram');
  if (!telegram.isConfigured()) {
    log.info('[scheduler] relatório mensal: telegram não configurado — pulando');
    return;
  }
  let ligado = false;
  try {
    const row = db.prepare('SELECT payload FROM user_profile WHERE id=1').get();
    if (row) ligado = !!JSON.parse(row.payload || '{}').relatorioMensalTelegram;
  } catch (_) {}
  if (!ligado) {
    log.info('[scheduler] relatório mensal: toggle do Perfil desligado — pulando');
    return;
  }

  const reportRender = require('./services/report-render');
  const { png, falhou, ruido } = await reportRender.renderPng();
  // Diferente do PDF: aqui um resumo parcial ainda é melhor que nenhum envio
  // mensal (o job só roda no dia 1º), então falha de montagem vira log e o
  // envio segue. `ruido` é console/pageerror — diagnóstico, não veredito.
  if (falhou) log.error({ erro: falhou }, '[scheduler] resumo falhou ao montar — enviando como saiu');
  else if (ruido.length) log.warn({ ruido: ruido.slice(0, 5) }, '[scheduler] erros no console do render do resumo');
  // Relatório de FECHAMENTO do mês anterior (#106/#107): a legenda cita o mês
  // que fechou, não o atual. Dia 0 do mês atual = último dia do mês anterior.
  const mesAnt = new Date(); mesAnt.setDate(0);
  const mes = mesAnt.toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  await telegram.sendPhoto(png, `Veloce Labs · fechamento de ${mes}`);
  log.info('[scheduler] relatório mensal enviado pelo Telegram');
}

// ── Treino IA automático (#136, segunda às TREINO_IA_HORA) ───────────────
// Gera o plano semanal sem depender de o usuário abrir o app e clicar em
// Gerar. Decisão de produto: sempre gera — o plano anterior vira ativo=0 e
// fica no histórico, igual ao que o botão faz.
//
// A dedup é PERSISTENTE (planoGeradoHoje, no service) em vez do Set em
// memória dos outros jobs: a hora do job tem dois slots de tick (:00 e :30)
// e um restart entre eles zeraria o Set, gerando um segundo plano e uma
// segunda chamada de IA. Efeito colateral aceito: se o usuário gerou um
// plano manualmente mais cedo na mesma segunda, o job pula em vez de
// queimar outra chamada.
//
// atribuirDatas() ancora na segunda da semana corrente, então rodando na
// própria segunda o plano cobre hoje→domingo — nada a ajustar aqui.
async function runTreinoIa(db, log) {
  // #160 — guard de SEMANA, não de dia. O job passou a rodar todo dia às 6h
  // (antes, só segunda), e é este guard que o faz parar assim que a semana
  // está coberta. Olha as datas dentro do plano ativo, não o gerado_em.
  if (treinoIa.planoCobreSemanaAtual(db)) {
    log.info('[scheduler] treino IA: já existe plano cobrindo a semana corrente — pulando');
    return;
  }
  if (treinoIa.planoGeradoHoje(db)) {
    log.info('[scheduler] treino IA: já existe plano gerado hoje — pulando');
    return;
  }
  const perfil = treinoIa.lerPerfilTreinoIa(db);
  if (!perfil) {
    log.info('[scheduler] treino IA: perfil de Treino IA incompleto — pulando');
    return;
  }
  try {
    const insumos = treinoIa.montarInsumos(db);
    const row = await treinoIa.gerarEArmazenarPlano(db, { perfil, insumos });
    const payload = JSON.parse(row.payload);
    // #290 — o custo entra no MESMO log de sucesso, e não num warn: consumo
    // normal não é anomalia, é a série que falta para a #254 (quantos tokens
    // por dia, por provedor, por modelo) e para perceber um prompt que
    // cresceu. `posicaoNaFila` diz se os padrões preferidos estão acertando
    // de primeira ou se a cascata está vivendo do rabo da fila.
    log.info({ provider: payload.provider, model: payload.model, custoIA: row.custoIA },
      '[scheduler] plano semanal de Treino IA gerado');
    // #163 — sucesso que precisou atravessar falhas é sinal de provedor
    // doente, e antes dessa linha isso não aparecia em lugar nenhum: o Gemini
    // ficou 100% indisponível por dias sem deixar rastro, porque o Groq
    // segurava a feature. Nível warn de propósito — é para ser visto.
    if (row.tentativasFalhas) {
      log.warn({ tentativasFalhas: row.tentativasFalhas },
        '[scheduler] treino IA: a cascata de IA só acertou DEPOIS de falhas — verificar provedor');
    }
  } catch (e) {
    // Mesmo tratamento da análise de performance: a cascata de provedores de
    // IA falhar é esperado de vez em quando e não pode derrubar o sync. O
    // plano ativo anterior fica intacto — gerarEArmazenarPlano só desativa
    // dentro da transação que insere o novo, e a IA roda antes dela.
    //
    // Retry: como nada foi gravado, planoGeradoHoje segue false e o slot :30
    // da mesma hora tenta mais uma vez (custa uma segunda cascata). Se
    // falhar de novo, amanhã às 6h (o job é DIÁRIO desde a #160, não semanal).
    log.warn({ err: e.message, cascata: e.cascata, bruto: e.bruto && String(e.bruto).slice(0, 500) },
      '[scheduler] treino IA: geração falhou — o plano anterior segue ativo');
    // #160 — a mesma falha, agora também no banco. Antes isto vivia só aqui no
    // journal, cuja leitura exige senha: em 2026-11-09 o diagnóstico dependeu
    // de o usuário rodar o journalctl. Nenhuma tela lê essa tabela.
    treinoIa.registrarTentativaFalha(db, {
      erro: e.message,
      detalhe: JSON.stringify({ cascata: e.cascata, bruto: e.bruto && String(e.bruto).slice(0, 500) }),
    });
  }
}

// ── Setup ──────────────────────────────────────────────────────────────
function setup(db, log) {
  setInterval(() => {
    const now = new Date();
    // Dispara apenas nas viradas de :00 e :30 (alinhado ao relógio).
    if (now.getMinutes() % SYNC_INTERVAL_MIN !== 0) return;
    const key = slotKey();
    if (_synced.has(key)) return;
    _synced.add(key);
    // Mantém o Set pequeno — basta lembrar dos slots recentes.
    if (_synced.size > 10) {
      const oldest = [..._synced][0];
      _synced.delete(oldest);
    }
    let chain = runFullSync(db, log).catch(e => log.error({ err: e }, '[scheduler] erro no sync automático'));

    // Análise de Performance: só às ANALISE_HORA:00, uma vez por dia — sempre
    // cai num slot de sync (minuto 0 é múltiplo de 30), por isso fica
    // encadeada aqui em vez de um segundo setInterval: espera o sync
    // terminar (sucesso ou erro — runFullSync já trata cada fonte com seu
    // próprio try/catch, então uma falha aqui seria algo bem incomum) antes
    // de rodar, pra dar a melhor chance de já ter a Atividade de referência
    // mais recente no banco. Se o sync falhar mesmo assim, a análise roda
    // com o que já estava no banco — nunca pior do que não encadear.
    if (now.getHours() === ANALISE_HORA) {
      const diaKey = diaLocalKey(now);
      if (!_analisadoHoje.has(diaKey)) {
        _analisadoHoje.add(diaKey);
        if (_analisadoHoje.size > 5) {
          const oldest = [..._analisadoHoje][0];
          _analisadoHoje.delete(oldest);
        }
        chain = chain
          .then(() => runAnalisePerformance(db, log))
          .catch(e => log.error({ err: e }, '[scheduler] erro na análise de performance automática'));
      }
    }

    // Treino IA: TODO DIA às TREINO_IA_HORA (#160 — antes era só segunda).
    // Quem decide se há trabalho é runTreinoIa, por planoCobreSemanaAtual():
    // na prática gera na segunda e, nos outros dias, só se a semana ainda
    // estiver descoberta. A mudança existe porque em 2026-11-09 o job falhou
    // nos dois ticks da segunda e a próxima tentativa seria 16/11 — uma semana
    // inteira sem plano. Encadeado depois da análise pra rodar com o banco já
    // sincronizado (os insumos CTL/ATL/TSB e tendência de peso saem das
    // atividades e das pesagens). Sem Set de dedup: os guards consultam o
    // banco e por isso sobrevivem a restart (ver o comentário de runTreinoIa).
    if (now.getHours() === TREINO_IA_HORA) {
      chain = chain
        .then(() => runTreinoIa(db, log))
        .catch(e => log.error({ err: e }, '[scheduler] erro no treino IA automático'));
    }

    // Extras do Garmin: uma vez por dia, às EXTRAS_HORA (#194). Encadeado
    // depois do sync e gateado pelo mesmo par isConfigured + toggle que
    // runFullSync usa — o toggle de Conexões desligado também silencia este.
    // O guard olha o banco, então os dois ticks da hora convergem e um
    // backfill manual pela rota dispensa o job do dia.
    if (now.getHours() === EXTRAS_HORA) {
      chain = chain
        .then(() => {
          if (!garmin.isConfigured() || !syncAutoLigado(db, 'garminSyncAuto')) return;
          if (extrasRodouHoje(db)) { log.info('[scheduler] garmin extras: já sincronizados hoje — pulando'); return; }
          return syncGarminExtras(db, log);
        })
        .catch(e => log.error({ err: e }, '[scheduler] erro no sync de extras do Garmin'));
    }

    // Relatório mensal pelo Telegram: dia 1º, às RELATORIO_HORA:00 (slot de
    // sync), uma vez por mês. Encadeado no fim pra rodar depois do sync (dados
    // já atualizados). Dedup por "YYYY-MM".
    /* Dedup PERSISTENTE e carimbo só em sucesso (#351). O `Set` de memória que
       estava aqui tinha três modos de falha, todos vistos no projeto:
         1. restart entre 8:00 e 8:30 do dia 1º → o Set zerava e o PNG saía DUAS
            vezes;
         2. falha de `renderPng`/`sendPhoto` → o Set já tinha o mês, o slot de
            8:30 não retentava, e ficava só um `log.error`: mês sem relatório;
         3. servidor fora das 8:00 às 8:59 do dia 1º → nunca enviava, sem
            catch-up.
       Por isso a condição é `>= RELATORIO_HORA` e não `===`: a partir da hora,
       TODO tick reavalia, e quem decide se já foi é o banco. A memória do projeto
       registra que o deploy exige `playwright install`, então falha de render não
       é hipótese remota. */
    if (now.getDate() === 1 && now.getHours() >= RELATORIO_HORA) {
      const mesKey = Utils.mesLocalISO(now);   // #151 — fonte única
      if (!jobMeta.jaFez(db, JOB_RELATORIO, mesKey)) {
        chain = chain
          .then(() => runRelatorioMensal(db, log))
          .then(() => { jobMeta.marcarOk(db, JOB_RELATORIO, mesKey); })
          .catch((e) => {
            jobMeta.marcarErro(db, JOB_RELATORIO, e && e.message);
            log.error({ err: e }, '[scheduler] erro no relatório mensal — será retentado no próximo tick');
          });
      }
    }

    // Digest de push da véspera (#3 F2): às PUSH_HORA, encadeado no fim. Sem
    // Set de dedup aqui — a tabela push_sent (passeio+dia) garante um push só
    // por dia, então os dois slots de PUSH_HORA (:00 e :30) convergem: o
    // primeiro que tem assinante envia e marca, o segundo vê tudo notificado e
    // pula. Não depende do sync (passeios são dado local), mas rodar depois
    // não custa nada.
    if (now.getHours() === PUSH_HORA) {
      chain = chain
        .then(() => pushDigest.runDigest(db, log))
        .catch(e => log.error({ err: e }, '[scheduler] erro no digest de push'));
    }

    // Fila do Google Calendar — em todo SLOT (:00 e :30), sem gate de hora.
    // Não é job diário, é retentativa: o caminho normal é a drenagem imediata
    // que a rota de passeios dispara, e isto é a rede de segurança para 5xx,
    // timeout e rate limit, com no máximo 30 min de atraso.
    //
    // E não precisa de guard em banco, ao contrário dos jobs acima: não há
    // trabalho a duplicar. Rodar duas vezes no mesmo slot só encontraria a
    // fila vazia na segunda, porque sucesso REMOVE a linha — a idempotência
    // mora na própria fila, não num carimbo. Fila vazia é um SELECT indexado.
    chain = chain
      .then(() => calendarOutbox.drenar(db, log))
      .catch(e => log.error({ err: e }, '[scheduler] erro na fila do calendario'));

    // A VOLTA (#240 fatia 1) — lê o que mudou no Google, DEPOIS da drenagem.
    //
    // ⚠️ A ORDEM É A REGRA, não uma preferência. Invertida, o pull leria
    // eventos que a drenagem está a ponto de sobrescrever: veria o estado
    // ANTIGO no Google, o compararia com o passeio já editado aqui e
    // decidiria conflito contra um dado que ele mesmo tornaria obsoleto
    // meio segundo depois. Drenar primeiro significa que o Google já reflete
    // o Veloce quando a leitura começa, e toda diferença que sobra é
    // genuinamente de lá.
    chain = chain
      .then(() => calendarInbox.puxar(db, log))
      .catch(e => log.error({ err: e }, '[scheduler] erro no pull do calendario'));

    // Manutenção semanal — o primeiro expurgo periódico do projeto. Domingo
    // 3h30, encadeado no fim para não competir com o sync.
    //
    // Sem Set de dedup, e por um motivo: o job é idempotente por natureza.
    // Rodar duas vezes no mesmo slot acha o cache já podado, zero
    // `pre-restore` sobrando e o banco já compactado — a segunda passada é
    // um readdir e um VACUUM de banco limpo. O guard aqui seria cerimônia.
    if (now.getDay() === MANUTENCAO_DIA && now.getHours() === MANUTENCAO_HORA
        && now.getMinutes() === MANUTENCAO_MIN) {
      chain = chain
        .then(() => manutencao.rodar(db, log))
        .catch(e => log.error({ err: e }, '[scheduler] erro na manutencao'));
    }
  }, CHECK_INTERVAL_MS);

  log.info(`[scheduler] ativo — sync a cada ${SYNC_INTERVAL_MIN} min, análise de performance às ${ANALISE_HORA}h, treino IA diário às ${TREINO_IA_HORA}h (gera só se a semana estiver descoberta), extras do Garmin às ${EXTRAS_HORA}h, relatório mensal (Telegram) dia 1º às ${RELATORIO_HORA}h, digest de push às ${PUSH_HORA}h, fila do Google Calendar (ida e volta) a cada slot, manutencao/expurgo domingo ${MANUTENCAO_HORA}h${MANUTENCAO_MIN}`);
}

module.exports = { setup, syncAutoLigado, syncGarminExtras, extrasRodouHoje };
