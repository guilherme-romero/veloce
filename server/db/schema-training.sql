-- ═══════════════════════════════════════════════════════════════════════
-- SCHEMA DA APLICACAO — single-user, sem user_id
-- Estrategia: colunas top-level para campos usados em indices/busca;
--             coluna `payload` (JSON TEXT) para o resto, evitando ALTERs
--             toda vez que o schema do frontend mudar.
-- ═══════════════════════════════════════════════════════════════════════

-- ── Perfil do usuario (1 row apenas) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS user_profile (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  payload    TEXT NOT NULL,    -- objeto completo do perfil
  updated_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Estado de auth (singleton) ────────────────────────────────────────
-- last_logout_at: timestamp UNIX (segundos). Tokens JWT com iat <= este
-- valor são rejeitados pelo requireAuth (invalida sessões após logout).
CREATE TABLE IF NOT EXISTS auth_state (
  id              INTEGER PRIMARY KEY CHECK (id = 1),
  last_logout_at  INTEGER DEFAULT 0
);
INSERT OR IGNORE INTO auth_state (id, last_logout_at) VALUES (1, 0);

-- ── Pesagens ──────────────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS weights (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  data       TEXT NOT NULL,   -- YYYY-MM-DD
  peso       REAL NOT NULL,
  tipo       TEXT NOT NULL CHECK (tipo IN ('atual', 'historico')),
  fonte      TEXT DEFAULT 'manual',  -- 'manual' | 'garmin' | etc.
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_weights_data ON weights(data);

-- ── Modos de treino ───────────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS modes (
  id         TEXT PRIMARY KEY,
  nome       TEXT NOT NULL,
  ordem      INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Workouts da semana padrao ─────────────────────────────────────────
-- payload contem: day, type, title, bpm, rpm, time, tag, steps[], tip, etc
CREATE TABLE IF NOT EXISTS workouts (
  id         TEXT PRIMARY KEY,
  mode_id    TEXT NOT NULL,
  payload    TEXT NOT NULL,
  ordem      INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP,
  FOREIGN KEY (mode_id) REFERENCES modes(id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_workouts_mode ON workouts(mode_id);

-- ── Passeios planejados ───────────────────────────────────────────────
CREATE TABLE IF NOT EXISTS rides (
  id          TEXT PRIMARY KEY,
  data        TEXT NOT NULL,   -- YYYY-MM-DD
  destino     TEXT,
  distancia   REAL,
  altitude    REAL,
  duracao     TEXT,                -- legado (substituído por hora_inicio + tempo_estimado)
  hora_inicio TEXT,                -- HH:MM planejado de largada
  tempo_estimado TEXT,             -- estimativa auto (ex.: "2h 39min")
  dificuldade TEXT CHECK (dificuldade IN ('baixa','media','alta')),
  nota        REAL CHECK (nota >= 0 AND nota <= 5),  -- legado (não mais no form)
  notas       TEXT,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP,
  -- Ultima escrita neste passeio, em ISO 8601 UTC. Nasceu na fatia 1 da
  -- #240: sem ela nao ha como decidir conflito quando o mesmo passeio foi
  -- editado no Veloce e no Google antes do pull. Quem escreve em `rides`
  -- carimba; NULL = passeio anterior a esta versao (e aa falta de dado o
  -- empate vai para o Veloce, a decisao registrada).
  updated_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_rides_data ON rides(data);

-- Passeios excluidos por exclusao vinda do Google Calendar (#248, fatia 2 da
-- #240). SOFT DELETE: a linha SAI de `rides` e ENTRA aqui, com retencao de 90
-- dias antes do expurgo definitivo (services/manutencao.js).
--
-- Tabela separada, e nao uma coluna `excluido_em` em `rides`: sao dezenas de
-- queries sobre `rides` no projeto, e cada uma teria de aprender a filtrar.
-- "Esqueci o WHERE num relatorio" e um modo de falha que simplesmente nao
-- existe nesta forma.
--
-- `motivo` existe para o dia em que houver outra origem de exclusao; hoje o
-- unico valor gravado e 'google-cancelled'. As colunas espelham `rides` --
-- quem acrescentar coluna la deve acrescentar aqui tambem, senao o dado se
-- perde no caminho de volta.
CREATE TABLE IF NOT EXISTS rides_excluidos (
  id          TEXT PRIMARY KEY,
  data        TEXT NOT NULL,
  destino     TEXT,
  distancia   REAL,
  altitude    REAL,
  duracao     TEXT,
  hora_inicio TEXT,
  tempo_estimado TEXT,
  dificuldade TEXT,
  nota        REAL,
  notas       TEXT,
  created_at  TEXT,
  updated_at  TEXT,
  excluido_em TEXT NOT NULL,
  motivo      TEXT NOT NULL
);
-- O expurgo varre por data de exclusao, nao por id.
CREATE INDEX IF NOT EXISTS idx_rides_excluidos_em ON rides_excluidos(excluido_em);

-- Fila de saída para o Google Calendar (sincronização unidirecional dos
-- passeios). É um MAPA DE ESTADO DESEJADO por passeio, não um log: `ride_id`
-- é PRIMARY KEY e o enqueue é UPSERT, então o último estado ganha. Criar e
-- excluir antes de drenar colapsam numa linha 'delete' e nenhum evento chega
-- a existir; três edições viram uma escrita. Sem payload de propósito — o
-- drenador lê `rides` na hora, e por isso nunca manda estado velho.
-- `event_id` é derivado do `ride_id` (sha1 hex, o alfabeto que o Google
-- exige), mas fica MATERIALIZADO para poder divergir se um dia precisarmos
-- de um id que o Google tenha gerado.
CREATE TABLE IF NOT EXISTS calendar_outbox (
  ride_id     TEXT PRIMARY KEY,
  op          TEXT NOT NULL,                     -- 'upsert' | 'delete'
  event_id    TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'pendente',  -- 'pendente' | 'morto'
  tentativas  INTEGER NOT NULL DEFAULT 0,
  next_at     TEXT,                              -- backoff: só drena quando vence
  ultimo_erro TEXT,
  updated_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_calendar_outbox_fila ON calendar_outbox(status, next_at);

CREATE TABLE IF NOT EXISTS calendar_sync_meta (
  id         INTEGER PRIMARY KEY CHECK (id = 1),
  last_ok_at TEXT,
  resync_at  TEXT,
  -- ── Leitura (fatia 1 da #240) ────────────────────────────────────────
  -- O cursor do sync incremental do Google. Ausente = o proximo pull e'
  -- FULL (janela limitada). O Google o invalida com HTTP 410 quando passa
  -- tempo demais, e a reacao certa e' full sync, nao erro.
  sync_token       TEXT,
  inbox_at         TEXT,      -- quando o ultimo pull rodou
  inbox_importados INTEGER,   -- passeios criados no ultimo pull
  inbox_atualizados INTEGER,  -- passeios editados no ultimo pull
  inbox_ignorados  INTEGER,   -- eco, fora da janela, cancelado
  inbox_erro       TEXT,      -- ultimo erro do pull (ja sanitizado)
  -- Quando o ultimo FULL sync rodou. ⚠️ Nao e' telemetria: o `syncToken` do
  -- Google carrega congeladas as restricoes do pedido que o originou
  -- (medido: `syncToken` + `timeMin` devolve 400 `syncTokenWithRequestRestrictions`),
  -- entao o `timeMax = hoje + 180d` do primeiro full vale para sempre
  -- enquanto o token viver. Sem um full periodico, o horizonte PARA de
  -- andar e evento novo para data distante nunca chega.
  inbox_full_at    TEXT,
  -- ── A medicao que decide a fatia 2 (#248) ────────────────────────────
  -- Exclusao feita no Google e' contada e ignorada hoje. O ACUMULADO e' o
  -- numero que diz se a fatia 2 tem demanda real; o por-passada sozinho
  -- leria 0 quase sempre, porque uma lapide aparece num pull e nunca mais.
  -- So' contador: nenhuma decisao de codigo depende destas colunas.
  inbox_cancelados       INTEGER,   -- lapides vistas no ultimo pull
  inbox_cancelados_total INTEGER,   -- lapides vistas desde sempre
  -- ── A fatia 2, ja' implementada (#248) ───────────────────────────────
  -- `cancelados` conta LAPIDE VISTA (o full sync semanal reentrega a mesma),
  -- `excluidos` conta EXCLUSAO APLICADA -- os dois nao batem, de proposito.
  -- O total acumula porque e' registro de dado de treino destruido: a
  -- pergunta "quantos passeios o Google ja' apagou aqui?" se faz depois.
  inbox_excluidos        INTEGER,   -- passeios excluidos no ultimo pull
  inbox_excluidos_total  INTEGER,   -- passeios excluidos desde sempre
  -- JSON do ultimo teto estourado, ou NULL. NAO-NULO significa exclusao
  -- PENDENTE: a passada foi recusada inteira e o cursor nao avancou, entao
  -- as lapides voltam no proximo pull. Liberar e'
  -- POST /api/calendar/pull {"confirmarExclusoes": true}.
  inbox_quarentena       TEXT
);

-- Vinculo evento <-> passeio, nos DOIS sentidos (fatia 1 da #240).
--
-- Tabela PROPRIA, e nao uma coluna na fila: `calendar_outbox` esvazia no
-- sucesso (so sucesso remove a linha), entao ela nao serve de registro de
-- "quem e' quem". Sem este vinculo, um evento nascido no Google -- id
-- aleatorio do proprio Google -- nao teria como ser reencontrado no pull
-- seguinte e viraria passeio novo a cada leitura.
--
-- `origem` e' o que permite distinguir, depois, "distancia 0 porque foi
-- importado" de "0 porque o usuario digitou 0".
--
-- `marcador` e' o hash dos 5 campos que a volta pode alterar, como estavam
-- na ultima reconciliacao. E' o detector de mudanca e a supressao de eco ao
-- mesmo tempo: no pull, hash igual = ninguem tocou (ou fomos nos mesmos),
-- hash diferente = edicao de verdade no Google. O hash e' calculado sobre a
-- PROJECAO do evento em campos de passeio, nunca sobre o JSON cru -- o
-- Google normaliza `dateTime` para a forma com offset e o texto cru nunca
-- bateria com o que enviamos.
--
-- ⚠️ A CHAVE E' `ride_id`, e nao `event_id` (#251). UM passeio tem UM evento
-- -- esse e' o invariante que protege a ida, e o que impedia um "Duplicar" na
-- interface do Google (que COPIA o extendedProperties, marca de origem
-- inclusive) de criar um segundo vinculo para o mesmo passeio e fazer
-- `eventIdDe` escrever num evento arbitrario dos dois. Ele continua travado,
-- agora pela propria PK.
--
-- O que DEIXOU de ser unico e' o `event_id`: um evento de dia inteiro que
-- cruza varios dias vira UM PASSEIO POR DIA, e os N compartilham o evento.
-- Dai `dia` e `span_dias`:
--   `dia`       -- qual dia do intervalo este passeio representa. E' MEMORIA,
--                  nao conveniencia: sem ele, apagar o dia 3 no Veloce faria o
--                  pull seguinte ver "dia do intervalo sem passeio" e
--                  RESSUSCITAR o que o usuario apagou.
--   `span_dias` -- quantos dias o evento cobre (1 = evento normal). Acima de 1,
--                  a ida e' SOMENTE LEITURA para esse passeio: um evento tem um
--                  titulo e um intervalo, e escrever um dos dias de volta
--                  colapsaria o evento de 8 dias num dia so'.
CREATE TABLE IF NOT EXISTS calendar_links (
  ride_id    TEXT PRIMARY KEY,
  event_id   TEXT NOT NULL,
  origem     TEXT NOT NULL,       -- 'veloce' | 'google'
  marcador   TEXT,
  dia        TEXT,
  span_dias  INTEGER,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_calendar_links_event ON calendar_links(event_id);

-- Tipos de componente custom do usuário (opção "Outro (novo)"), reutilizáveis
-- entre bikes; editar o nome corrige em todos os componentes que referenciam.
CREATE TABLE IF NOT EXISTS custom_component_types (
  id           TEXT PRIMARY KEY,
  nome         TEXT NOT NULL,
  vida_util_km REAL,
  created_at   TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Training log (registro diario) ────────────────────────────────────
-- payload (opcional, JSON): {
--   manual: bool,                                  -- usuario editou? sync nao sobrescreve
--   sources: ["strava","garmin",...],
--   bike:    { km, tempoMovS, elevM, fcMedia, fcMax, fonte, fonteId },
--   fisico:  { tempoMinutos, fc, fonte, fonteId }
-- }
CREATE TABLE IF NOT EXISTS training_log (
  id         TEXT PRIMARY KEY,
  data       TEXT NOT NULL UNIQUE,   -- YYYY-MM-DD
  tipos      TEXT NOT NULL,          -- JSON array: ["bike","fisico",...]
  notas      TEXT,
  payload    TEXT,                   -- JSON opcional (Fase 4.6a)
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_training_log_data ON training_log(data);

-- ── Exercicios de fortalecimento em casa ──────────────────────────────
-- payload contem: sets, descricao, icon, etc
CREATE TABLE IF NOT EXISTS home_exercises (
  id         TEXT PRIMARY KEY,
  nome       TEXT NOT NULL,
  payload    TEXT NOT NULL,
  ordem      INTEGER DEFAULT 0,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Rotas GPX salvas ──────────────────────────────────────────────────
-- payload contem: stats {distancia, desnivelPos, desnivelNeg, altMax}, waypoints[]
CREATE TABLE IF NOT EXISTS routes (
  id          TEXT PRIMARY KEY,
  nome        TEXT NOT NULL,
  payload     TEXT NOT NULL,
  created_at  TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Atividades importadas do Strava (Fase 4b) ─────────────────────────
-- id_strava: id numerico do Strava (UNIQUE para dedupe)
-- payload: objeto bruto util para detalhe (map polyline, segments, etc)
CREATE TABLE IF NOT EXISTS strava_activities (
  id_strava       INTEGER PRIMARY KEY,
  nome            TEXT,
  tipo            TEXT,            -- "Ride", "VirtualRide", etc.
  data_inicio     TEXT NOT NULL,   -- YYYY-MM-DD (start_date_local truncado)
  inicio_iso      TEXT NOT NULL,   -- ISO completo
  distancia_m     REAL,            -- metros
  tempo_mov_s     INTEGER,         -- segundos (moving_time)
  tempo_total_s   INTEGER,         -- segundos (elapsed_time)
  elevacao_m      REAL,            -- metros
  fc_media        REAL,
  fc_max          REAL,
  watts_avg       REAL,
  cadencia_avg    REAL,
  velocidade_avg  REAL,            -- m/s
  velocidade_max  REAL,            -- m/s
  kudos           INTEGER,
  payload         TEXT,            -- JSON bruto da resposta Strava
  imported_at     TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_strava_data ON strava_activities(data_inicio);
CREATE INDEX IF NOT EXISTS idx_strava_tipo ON strava_activities(tipo);
CREATE INDEX IF NOT EXISTS idx_strava_inicio_iso ON strava_activities(inicio_iso);

-- ── Metadados de sync Strava (1 linha) ────────────────────────────────
CREATE TABLE IF NOT EXISTS strava_sync_meta (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  last_sync   TEXT,
  last_count  INTEGER DEFAULT 0
);

-- ── Atividades importadas do Garmin Connect (Fase 4.5) ────────────────
CREATE TABLE IF NOT EXISTS garmin_activities (
  id_garmin       INTEGER PRIMARY KEY,
  nome            TEXT,
  tipo            TEXT,            -- typeKey: cycling, road_biking, etc.
  data_inicio     TEXT NOT NULL,   -- YYYY-MM-DD
  inicio_local    TEXT NOT NULL,
  inicio_gmt      TEXT,
  distancia_m     REAL,
  tempo_mov_s     INTEGER,
  tempo_total_s   INTEGER,
  elevacao_m      REAL,
  fc_media        REAL,
  fc_max          REAL,
  watts_avg       REAL,
  watts_max       REAL,
  cadencia_avg    REAL,
  velocidade_avg  REAL,            -- m/s
  velocidade_max  REAL,            -- m/s
  calorias        REAL,
  device_id       INTEGER,
  polyline        TEXT,
  payload         TEXT,
  imported_at     TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_garmin_data ON garmin_activities(data_inicio);
CREATE INDEX IF NOT EXISTS idx_garmin_tipo ON garmin_activities(tipo);
CREATE INDEX IF NOT EXISTS idx_garmin_inicio_local ON garmin_activities(inicio_local);

-- ── Metadados de sync Garmin (1 linha) ────────────────────────────────
CREATE TABLE IF NOT EXISTS garmin_sync_meta (
  id          INTEGER PRIMARY KEY CHECK (id = 1),
  last_sync   TEXT,
  last_count  INTEGER DEFAULT 0
);

-- ── Training Readiness diário (Fase 9) ────────────────────────────────
CREATE TABLE IF NOT EXISTS garmin_training_readiness (
  data            TEXT PRIMARY KEY,
  score           INTEGER,
  level           TEXT,
  feedback_short  TEXT,
  feedback_long   TEXT,
  sleep_score     INTEGER,
  sleep_factor_pct INTEGER,
  recovery_time_min INTEGER,   -- Garmin recoveryTime vem em MINUTOS (não horas)
  recovery_factor_pct INTEGER,
  acwr_factor_pct INTEGER,
  hrv_factor_pct  INTEGER,
  hrv_weekly_avg  INTEGER,
  stress_factor_pct INTEGER,
  imported_at     TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Training Status diário (Fase 9) ──────────────────────────────────
CREATE TABLE IF NOT EXISTS garmin_training_status (
  data           TEXT PRIMARY KEY,
  status_code    INTEGER,
  status_label   TEXT,
  status_feedback TEXT,
  load_ratio     REAL,
  load_balance   TEXT,
  fitness_trend  INTEGER,
  fitness_trend_sport TEXT,
  vo2max_cycling REAL,
  vo2max_generic REAL,
  weekly_load    REAL,
  imported_at    TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Personal Records (Fase 9) ────────────────────────────────────────
CREATE TABLE IF NOT EXISTS garmin_personal_records (
  id            INTEGER PRIMARY KEY,
  type_id       INTEGER,
  status        TEXT,
  valor         REAL,
  activity_id   INTEGER,
  activity_name TEXT,
  activity_type TEXT,
  pr_date       TEXT,
  activity_date TEXT,
  imported_at   TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Hill Score + Endurance Score (Fase 9) ────────────────────────────
CREATE TABLE IF NOT EXISTS garmin_fitness_scores (
  data                 TEXT PRIMARY KEY,
  hill_score           INTEGER,
  hill_classification  INTEGER,
  endurance_score      INTEGER,
  endurance_classification INTEGER,
  endurance_gauge_lower INTEGER,
  endurance_gauge_upper INTEGER,
  vo2_max              REAL,
  imported_at          TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Saude diaria Garmin (passos, sono, stress, HRV, body battery) ────
CREATE TABLE IF NOT EXISTS garmin_daily_health (
  data              TEXT PRIMARY KEY,  -- YYYY-MM-DD
  passos            INTEGER,
  kcal_total        REAL,
  kcal_ativa        REAL,
  distancia_m       INTEGER,
  fc_repouso        INTEGER,
  fc_min            INTEGER,
  fc_max            INTEGER,
  sono_total_s      INTEGER,
  sono_deep_s       INTEGER,
  sono_light_s      INTEGER,
  sono_rem_s        INTEGER,
  stress_avg        INTEGER,
  stress_max        INTEGER,
  body_battery_max  INTEGER,
  body_battery_drain INTEGER,
  hrv_semanal_avg   INTEGER,
  hrv_noite_avg     INTEGER,
  hrv_status        TEXT,
  imported_at       TEXT DEFAULT CURRENT_TIMESTAMP
);

-- ── Vinculo Strava ⇄ Garmin (Fase 4.6b) ──────────────────────────────
-- Mesma ride pode aparecer em ambos (Garmin auto-publica no Strava).
-- Matching por data + distancia(+/-100m) + tempo(+/-300s). Ver activity-matcher.js.
CREATE TABLE IF NOT EXISTS activity_links (
  strava_id   INTEGER NOT NULL,
  garmin_id   INTEGER NOT NULL,
  matched_at  TEXT DEFAULT CURRENT_TIMESTAMP,
  score       REAL,             -- diferenca relativa (menor = melhor match)
  PRIMARY KEY (strava_id, garmin_id),
  FOREIGN KEY (strava_id) REFERENCES strava_activities(id_strava) ON DELETE CASCADE,
  FOREIGN KEY (garmin_id) REFERENCES garmin_activities(id_garmin) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_activity_links_strava ON activity_links(strava_id);
CREATE INDEX IF NOT EXISTS idx_activity_links_garmin ON activity_links(garmin_id);

-- Metadados do matching (issue #40) — singleton (1 linha), mesmo padrão de
-- strava_sync_meta/garmin_sync_meta. Guarda quando runMatching() rodou por
-- último, pra reexaminar só o que entrou desde então (ver activity-matcher.js).
CREATE TABLE IF NOT EXISTS activity_match_meta (
  id        INTEGER PRIMARY KEY CHECK (id = 1),
  last_run  TEXT
);

-- ═══════════════════════════════════════════════════════════════════════
-- FASE 11.4 — Bicicletas, componentes e log de manutenção
-- Modelo: "bike ativa" — km de atividades Garmin/Strava com data_inicio
-- >= active_since da bike ativa são contabilizados para ela.
-- ═══════════════════════════════════════════════════════════════════════

CREATE TABLE IF NOT EXISTS bikes (
  id            TEXT PRIMARY KEY,
  nome          TEXT NOT NULL,
  marca         TEXT,
  modelo        TEXT,
  tipo          TEXT,                 -- 'Fixa'|'Gravel'|'MTB'|'Speed'
  peso_kg       REAL,
  ano           INTEGER,
  km_inicial    REAL DEFAULT 0,       -- km já rodados antes de usar o app
  active_since  TEXT,                 -- YYYY-MM-DD; NULL = nunca ativa
  active        INTEGER DEFAULT 0,    -- 1 = bike ativa atualmente
  deactivated_at TEXT,                -- YYYY-MM-DD da última inativação; NULL = ativa
  tempo_base     INTEGER DEFAULT 0,   -- tempo em movimento (s) congelado na inativação
  elev_base      INTEGER DEFAULT 0,   -- elevação (m) congelada na inativação
  atividades_base INTEGER DEFAULT 0,  -- nº de atividades congelado na inativação
  created_at    TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bikes_active ON bikes(active);

CREATE TABLE IF NOT EXISTS bike_components (
  id                   TEXT PRIMARY KEY,
  bike_id              TEXT NOT NULL REFERENCES bikes(id) ON DELETE CASCADE,
  tipo                 TEXT NOT NULL,        -- ex: 'pneu_dianteiro', 'corrente', etc.
  vida_util_km         REAL NOT NULL,
  km_at_install        REAL DEFAULT 0,       -- km total da bike quando instalado
  tem_limpeza          INTEGER DEFAULT 0,
  intervalo_limpeza_km REAL,
  km_at_last_clean     REAL DEFAULT 0,       -- km total da bike na última limpeza
  created_at           TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bike_components_bike ON bike_components(bike_id);

CREATE TABLE IF NOT EXISTS bike_maintenance_log (
  id           TEXT PRIMARY KEY,
  bike_id      TEXT NOT NULL REFERENCES bikes(id) ON DELETE CASCADE,
  component_id TEXT,                       -- NULL para revisão completa
  tipo_evento  TEXT NOT NULL,              -- 'substituicao'|'limpeza'|'revisao_completa'
  data         TEXT NOT NULL,              -- YYYY-MM-DD
  km_bike      REAL,                       -- km total da bike no momento do evento
  notas        TEXT,
  created_at   TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bike_log_bike ON bike_maintenance_log(bike_id);
CREATE INDEX IF NOT EXISTS idx_bike_log_data ON bike_maintenance_log(data DESC);
CREATE INDEX IF NOT EXISTS idx_bike_log_component ON bike_maintenance_log(component_id);

-- Intervalos de serviço recorrentes por componente (Fase 11.5).
-- Cada intervalo é por km OU por dias, com contagem regressiva até o
-- próximo serviço. Ex.: "Calibragem a cada 7 dias", "Trocar pneu a cada 3000 km".
CREATE TABLE IF NOT EXISTS bike_service_intervals (
  id            TEXT PRIMARY KEY,
  component_id  TEXT NOT NULL REFERENCES bike_components(id) ON DELETE CASCADE,
  nome          TEXT NOT NULL,          -- ex.: 'Calibragem', 'Trocar pneu'
  base          TEXT NOT NULL DEFAULT 'km', -- 'km' | 'dias'
  intervalo     REAL NOT NULL,          -- km ou dias entre serviços
  km_at_last    REAL DEFAULT 0,         -- km total da bike no último serviço
  data_last     TEXT,                   -- YYYY-MM-DD do último serviço
  created_at    TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_bike_interval_comp ON bike_service_intervals(component_id);

-- Snapshot de componentes retirados na substituição (Fase 16.2).
-- Cada linha é uma "geração" anterior daquele slot de componente: preserva
-- km rodado real, dias de uso, vida planejada e a avaliação qualitativa
-- (estrelas + review) para apoiar decisões de recompra.
CREATE TABLE IF NOT EXISTS bike_retired_components (
  id                TEXT PRIMARY KEY,
  bike_id           TEXT NOT NULL REFERENCES bikes(id) ON DELETE CASCADE,
  component_id      TEXT,                   -- slot de origem (pode ser deletado depois)
  tipo              TEXT NOT NULL,
  marca             TEXT,
  modelo            TEXT,
  observacao        TEXT,
  vida_util_km      REAL,                   -- vida planejada na época
  km_rodado         REAL,                   -- real = km_bike − km_at_install
  dias_uso          INTEGER,                -- data_substituicao − data_install
  data_install      TEXT,
  data_substituicao TEXT,
  rating            INTEGER,                -- 1..5
  review            TEXT,                   -- avaliação qualitativa
  created_at        TEXT DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_retired_bike ON bike_retired_components(bike_id);
CREATE INDEX IF NOT EXISTS idx_retired_tipo_marca ON bike_retired_components(tipo, marca);
CREATE INDEX IF NOT EXISTS idx_retired_component ON bike_retired_components(component_id);

-- Cache da Análise de Performance (Fase 4 da evolução IDEIA-1+2, seção
-- Desempenho). Singleton (id=1, mesmo padrão de user_profile/strava_sync_meta)
-- porque só existe UMA análise "atual" por vez — sobrevive a restart do
-- processo de propósito: o design manda mostrar a última análise cacheada
-- mesmo vencida se a chamada à IA (Gemini/Groq, ver ADR-0004) falhar, e
-- isso não vale nada se um deploy apagar o cache.
CREATE TABLE IF NOT EXISTS performance_analysis_cache (
  id                      INTEGER PRIMARY KEY CHECK (id = 1),
  atividade_referencia_id TEXT NOT NULL,
  payload                 TEXT NOT NULL,   -- JSON: { observacao, foco, deltas, grupoResumo, provider, model }
  gerado_em               TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Plano de Treino Semanal (Treino IA, IDEIA-7, Issue #1). NÃO singleton
-- (diferente de performance_analysis_cache): cada geração nova insere uma
-- linha e desativa a anterior na mesma transação, preservando histórico.
-- Sem expiração por tempo — o plano vale até o usuário gerar outro manualmente.
CREATE TABLE IF NOT EXISTS weekly_training_plans (
  id        INTEGER PRIMARY KEY AUTOINCREMENT,
  ativo     INTEGER NOT NULL DEFAULT 1,  -- 0|1 — só 1 linha com ativo=1 por vez
  payload   TEXT NOT NULL,               -- JSON: { plano, observacaoGeral, perfil, insumos, provider, model }
  gerado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
  favorito  INTEGER NOT NULL DEFAULT 0   -- #137: protegido de exclusão e do teto de 30
);
CREATE INDEX IF NOT EXISTS idx_weekly_training_plans_ativo ON weekly_training_plans(ativo);
-- #137: o índice de (favorito, id) NÃO mora aqui. Este arquivo roda ANTES das
-- migrações em db/init.js, e num banco que já existia a coluna `favorito` só
-- aparece depois do ALTER TABLE — um CREATE INDEX sobre ela aqui derrubaria o
-- boot com "no such column: favorito". Ele está na lista de migrations.

-- #160: tentativas FALHAS da geração automática do plano (job das 6h, #136).
-- Existe porque até a v2.12.13 a falha vivia SÓ no journal do systemd, que
-- exige senha para ler: em 2026-11-09 o job falhou nos dois ticks e o
-- diagnóstico dependeu de o usuário rodar o journalctl.
--
-- Decisão de produto registrada: isto é para DIAGNÓSTICO, não para a
-- interface — nenhuma tela lê esta tabela. O aviso de "plano vencido" que o
-- app mostra é derivado das DATAS do próprio plano, não daqui.
--
-- Append-only, podada pelo service (TENTATIVAS_LIMITE). Tabela nova sem
-- coluna nova pode morar aqui com segurança: CREATE TABLE IF NOT EXISTS é
-- idempotente e não depende de nada que as migrações criem depois.
CREATE TABLE IF NOT EXISTS weekly_plan_tentativas (
  id      INTEGER PRIMARY KEY AUTOINCREMENT,
  quando  TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,  -- UTC, como todo CURRENT_TIMESTAMP aqui
  erro    TEXT NOT NULL,                            -- e.message
  detalhe TEXT                                      -- JSON: cascata/bruto, quando houver
);

-- Análise de IA do mês para o relatório de fechamento (Telegram, #106/#112).
-- NÃO singleton (diferente de performance_analysis_cache): uma linha por mês
-- fechado, chaveada por 'YYYY-MM' — a análise de cada mês custou uma chamada de
-- IA e é imutável depois de gerada, então vale guardar o histórico. Falha de IA
-- nunca grava (o relatório sai sem a seção de análise).
CREATE TABLE IF NOT EXISTS monthly_report_analysis_cache (
  mes       TEXT PRIMARY KEY,   -- 'YYYY-MM' do mês fechado
  payload   TEXT NOT NULL,      -- JSON: { observacao, foco, provider, model, insumos }
  gerado_em TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Web Push / VAPID (push ativo no celular, #3 Nível B). Uma linha por
-- PushSubscription do navegador (chaveada pelo endpoint, único por device).
-- p256dh/auth são as chaves públicas da subscription que o web-push usa pra
-- cifrar o payload. Auto-limpeza: subscription expirada (410/404 no envio) é
-- removida pelo service.
-- `vapid_key` (#181/#198) e a chave PUBLICA com que esta subscription foi
-- assinada. Uma subscription so vale contra o par VAPID que a emitiu: se o
-- par do servidor muda, ela fica ORFA e o envio e' recusado pelo servico de
-- push. Guardar a chave aqui e o que permite o envio PULAR a orfa e contar,
-- em vez de produzir um 403 sem explicacao. NULL = linha anterior a esta
-- versao: tratada como valida, porque nao ha como saber.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint   TEXT PRIMARY KEY,
  p256dh     TEXT NOT NULL,
  auth       TEXT NOT NULL,
  vapid_key  TEXT,
  created_at TEXT DEFAULT CURRENT_TIMESTAMP
);

-- Dedup do digest da véspera (#3 F2): um registro por passeio+dia já
-- notificado, pro tick das 18h não repetir o mesmo push se rodar mais de uma
-- vez no dia. `dia` é a data LOCAL do disparo (YYYY-MM-DD).
CREATE TABLE IF NOT EXISTS push_sent (
  ride_id TEXT NOT NULL,
  dia     TEXT NOT NULL,
  sent_at TEXT DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (ride_id, dia)
);
