/* ═══════════════════════════════════════════════════════════════════════
   DB INIT — abre/cria training.db e roda schema
═══════════════════════════════════════════════════════════════════════ */
const path = require('path');
const fs = require('fs');
const Database = require('better-sqlite3');

// DATA_DIR/DB_PATH parametrizaveis por env (default = comportamento atual).
// Uma 2a instancia (ex.: demo) define DB_PATH para apontar a outro banco.
const DATA_DIR = process.env.DATA_DIR || path.resolve(__dirname, '..', '..', 'data');
const DB_PATH  = process.env.DB_PATH  || path.join(DATA_DIR, 'training.db');
const SCHEMA   = path.join(__dirname, 'schema-training.sql');

if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

// Aplica o schema (todas as instrucoes sao idempotentes via IF NOT EXISTS)
const schemaSQL = fs.readFileSync(SCHEMA, 'utf8');
db.exec(schemaSQL);

// Migrações idempotentes para bancos existentes (ALTER TABLE não pode usar
// IF NOT EXISTS em SQLite, então capturamos o erro de coluna duplicada).
const migrations = [
  'ALTER TABLE garmin_activities ADD COLUMN polyline TEXT',
  // BUG-016: separa contagem total vs bike no meta de sync
  'ALTER TABLE garmin_sync_meta ADD COLUMN last_total_count INTEGER',
  // Fase 11.5: pressão recomendada (psi) por componente (ex.: pneu)
  'ALTER TABLE bike_components ADD COLUMN pressao TEXT',
  // Fase 16.1: campos descritivos + data de instalação por componente
  'ALTER TABLE bike_components ADD COLUMN marca TEXT',
  'ALTER TABLE bike_components ADD COLUMN modelo TEXT',
  'ALTER TABLE bike_components ADD COLUMN observacao TEXT',
  'ALTER TABLE bike_components ADD COLUMN data_install TEXT',
  // Item 5: cache da distribuição de tempo por zona de FC por atividade
  'ALTER TABLE garmin_activities ADD COLUMN hr_zones TEXT',
  // Data em que a bike foi inativada (YYYY-MM-DD); NULL = ativa ou nunca inativada
  'ALTER TABLE bikes ADD COLUMN deactivated_at TEXT',
  // Bases congeladas na inativação (mesma ideia de km_inicial): preservam
  // tempo em movimento, elevação e nº de atividades acumulados.
  'ALTER TABLE bikes ADD COLUMN tempo_base INTEGER DEFAULT 0',
  'ALTER TABLE bikes ADD COLUMN elev_base INTEGER DEFAULT 0',
  'ALTER TABLE bikes ADD COLUMN atividades_base INTEGER DEFAULT 0',
  // v2.6.0: passeio ganha hora de início e tempo estimado (substituem "tempo de
  // pedal" livre no form; a coluna legada `duracao` permanece sem uso).
  'ALTER TABLE rides ADD COLUMN hora_inicio TEXT',
  'ALTER TABLE rides ADD COLUMN tempo_estimado TEXT',
  // v2.6.2: vida útil por tempo (opcional, complementa a vida por km). Conta a
  // partir de data_install; unidade ∈ {dia,mes,ano}.
  'ALTER TABLE bike_components ADD COLUMN vida_tempo_valor INTEGER',
  'ALTER TABLE bike_components ADD COLUMN vida_tempo_unidade TEXT',
  // #137: plano favoritado nao e' excluivel nem entra no teto de 30. Primeira
  // migracao desta tabela — ate aqui ela so tinha as 4 colunas do CREATE.
  'ALTER TABLE weekly_training_plans ADD COLUMN favorito INTEGER NOT NULL DEFAULT 0',
  // O índice vem DEPOIS do ALTER acima, e por isso não pode morar no
  // schema-training.sql: lá ele rodaria antes da coluna existir e o boot de
  // qualquer banco já existente morreria com "no such column: favorito".
  'CREATE INDEX IF NOT EXISTS idx_weekly_training_plans_favorito ON weekly_training_plans(favorito, id)',
  // #186: a Personal API traz SpO2 de graça, no mesmo payload de
  // dailysummaries que já preenche passos/FC/estresse/body battery.
  'ALTER TABLE garmin_daily_health ADD COLUMN spo2_medio INTEGER',
  'ALTER TABLE garmin_daily_health ADD COLUMN spo2_minimo INTEGER',
  // Idade fitness: endpoint é POR DIA, então só as datas ausentes são
  // buscadas. -1 é sentinela de "tentado, sem dado na Garmin" — sem ela, um
  // dia genuinamente vazio voltaria a ser buscado em todo sync. Quem lê
  // trata negativo como ausente.
  'ALTER TABLE garmin_daily_health ADD COLUMN idade_fitness REAL',
  // Qual provedor atendeu o último sync, e desde quando a Personal API está
  // fora. Vive no BANCO, não em memória: a chave expira sem aviso e um
  // restart zeraria justamente o "desde quando" (a lição da #163 — provedor
  // morto escondido por fallback que funciona).
  // #192: marca a caloria desta atividade como "não sobrescrever no sync".
  // A Garmin devolve caloria impossível de vez em quando (duas rides de
  // fev/2026 vieram com 2.364 e 2.098 kcal/h contra uma base de 540–571), e
  // sem a marca o conserto some no primeiro sync de janela longa. É o
  // "manual wins" que as pesagens já têm, trazido para as atividades.
  'ALTER TABLE garmin_activities ADD COLUMN calorias_ignorada INTEGER NOT NULL DEFAULT 0',
  /* BUG-102: mesma ideia para a DISTÂNCIA. A atividade 21591570301 (18/01/2026)
     veio da Garmin com `distance: 15300` sobre 317 s de movimento — 170,7 km/h —
     enquanto o `maxSpeed` da MESMA resposta diz 7,399 m/s (26,6 km/h). Não é
     bug de leitura nossa: os dois endpoints de resumo da Garmin repetem 15300,
     e só o fluxo de amostras dela (`sumDistance` final = 1303,67 m) e a
     polyline (~1,33 km) contam a verdade. A Garmin não expõe edição de
     distância (a lib tem set_activity_name/type/description e mais nada), então
     corrigir lá em cima não é possível — o conserto vive aqui, e esta marca é o
     que o faz sobreviver ao próximo sync de janela longa. Protege também
     `velocidade_avg`, que a Garmin deriva da distância e por isso veio errada
     pelo mesmo fator. */
  'ALTER TABLE garmin_activities ADD COLUMN distancia_ignorada INTEGER NOT NULL DEFAULT 0',
  "ALTER TABLE garmin_sync_meta ADD COLUMN ultimo_provedor TEXT",
  'ALTER TABLE garmin_sync_meta ADD COLUMN personal_api_falha_desde TEXT',
  'ALTER TABLE garmin_sync_meta ADD COLUMN personal_api_ultimo_erro TEXT',
  /* A CAUSA da falha, já classificada em services/garmin-personal.js ('auth',
     'servidor', 'rate_limit', 'transporte', 'token') e até agora DESCARTADA no
     caminho do banco. Sem ela o card de Conexões dizia a mesma frase para
     tudo e sugeria a ação errada: em 02/12/2026 a Personal API caiu com HTTP
     504 (provedor fora, nada a fazer) e a tela mandava "gere outra chave".
     Mesma família da superfície que mentia o relógio do clima (#204). */
  'ALTER TABLE garmin_sync_meta ADD COLUMN personal_api_causa TEXT',
  // #194: quando os EXTRAS (estado de treino, PRs, Hill+Endurance) foram
  // sincronizados pela última vez. Três trabalhos numa coluna: é o guard de
  // dedup do job diário (persistente, sobrevive a restart entre os ticks de
  // :00 e :30), é telemetria, e é o que o card de Conexões mostra — a lacuna
  // de cinco semanas da #194 passou em branco porque nada falhava alto.
  'ALTER TABLE garmin_sync_meta ADD COLUMN extras_last_sync TEXT',
  /* #240 fatia 1 — a leitura do Google Calendar.
     `rides.updated_at` e' o que permite decidir conflito: o mesmo passeio
     editado nos dois lados antes do pull. NULL em passeio antigo, e aa falta
     de dado o empate vai para o Veloce (decisao registrada no refino).
     As colunas de `calendar_sync_meta` guardam o cursor do sync incremental
     e o diagnostico do ultimo pull — sem eles a fatia 1 falha CALADA, que e'
     exatamente o erro do #194. A tabela `calendar_links` nasce no
     schema-training.sql (CREATE TABLE IF NOT EXISTS basta). */
  'ALTER TABLE rides ADD COLUMN updated_at TEXT',
  'ALTER TABLE calendar_sync_meta ADD COLUMN sync_token TEXT',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_at TEXT',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_importados INTEGER',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_atualizados INTEGER',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_ignorados INTEGER',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_erro TEXT',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_full_at TEXT',
  /* #248 — a medicao que decide a fatia 2 (exclusao vinda do Google).
     A issue dizia que o contador `cancelados` ja' vinha no
     GET /api/calendar/status; nao vinha: era contado por passada e jogado
     fora no fim dela. Sem o acumulado, a fatia 2 seria decidida por palpite. */
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_cancelados INTEGER',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_cancelados_total INTEGER',
  /* #181/#198 — a chave publica com que cada subscription foi assinada.
     Sem ela, trocar o par VAPID deixava a subscription orfa e o envio
     falhava com 403 do servico de push, sem nada que dissesse por que.
     NULL nas linhas antigas e deliberado: valem como validas. */
  'ALTER TABLE push_subscriptions ADD COLUMN vapid_key TEXT',
  /* #248 fatia 2 — contadores da exclusao vinda do Google. `excluidos` e a
     ultima passada; `excluidos_total` acumula e e' o que permite auditar
     depois ("quantos passeios o Google ja' apagou aqui?"). */
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_excluidos INTEGER',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_excluidos_total INTEGER',
  'ALTER TABLE calendar_sync_meta ADD COLUMN inbox_quarentena TEXT',
  /* #379 — a única das 20 queries quentes medidas que não encostava em índice:
     `SELECT peso FROM weights WHERE fonte='garmin' ORDER BY data DESC LIMIT 1`
     (`routes/garmin.js:246` e `scheduler.js:257`, roda em todo sync de pesagem).
     `idx_weights_data` cobre só `(data)`, então o plano era `SCAN weights` +
     `USE TEMP B-TREE FOR ORDER BY`.
     Igualdade (`fonte`) antes da ordenação (`data DESC`): assim o LIMIT 1 vira a
     primeira entrada do índice e o temp B-tree some.
     ⚠️ Medido em 23/12/2026, e o ganho de HOJE é pequeno em absoluto: com as 75
     linhas de produção (todas `fonte='garmin'`) são 0,0058 ms → 0,0011 ms, 5×
     sobre microssegundos. O que justifica o índice é a ESCALA: num banco inflado
     para 10 anos de pesagem diária (3.721 linhas) o mesmo SELECT vai a 0,1086 ms
     e o ganho é 101×, porque o SCAN cresce linear e a busca por índice não.
     Com 100% das linhas em `fonte='garmin'`, note que quem paga o ganho de hoje é
     a ORDENAÇÃO evitada, não a seletividade do predicado. */
  'CREATE INDEX IF NOT EXISTS idx_weights_fonte_data ON weights(fonte, data DESC)',
  /* #382 — `idx_activity_links_strava` é PREFIXO EXATO da PK
     `(strava_id, garmin_id)`, então o `sqlite_autoindex` já atende e ele só
     custava em todo INSERT do sync. Medido com EXPLAIN QUERY PLAN: o plano de
     `WHERE strava_id = ?` é idêntico com e sem ele
     (`SEARCH … USING COVERING INDEX sqlite_autoindex_activity_links_1`).
     ⚠️ A issue pedia o DROP de TRÊS índices. Os outros dois ficam: medindo,
     `idx_garmin_tipo` e `idx_strava_tipo` SÃO usados — o `NOT IN` vira
     `SCAN … USING COVERING INDEX`, que lê só o índice em vez da tabela, e
     cronometrado deu 1,5× mais rápido (0,0066 ms contra 0,0097 ms em 134 linhas).
     Derrubá-los seria regressão, não limpeza. */
  'DROP INDEX IF EXISTS idx_activity_links_strava',
  /* #351/#353 — estado durável de JOB, por nome. Nasce aqui e não no schema
     porque é tabela nova em banco que já existe.
     `ultimo_ok` é carimbado SÓ em sucesso (lição da #228 e da v2.12.95): carimbo
     otimista transforma "tentei" em "consegui", e foi assim que o relatório
     mensal podia ficar um mês inteiro sem sair deixando só um log.error.
     `erro_desde` guarda a PRIMEIRA falha da sequência — é o "desde quando" que a
     tela precisa para distinguir tropeço de problema instalado. */
  `CREATE TABLE IF NOT EXISTS job_meta (
     job         TEXT PRIMARY KEY,
     ultimo_ok   TEXT,
     ultimo_erro TEXT,
     erro_em     TEXT,
     erro_desde  TEXT
   )`,
];
for (const sql of migrations) {
  try { db.exec(sql); }
  catch (e) { if (!/duplicate column/i.test(e.message)) throw e; }
}

// Renomeia recovery_time_h → recovery_time_min (unidade real da Garmin é
// MINUTOS; o nome antigo enganava). RENAME COLUMN não é idempotente com o
// catch acima (erro seria "no such column", não "duplicate"), então guardamos
// por PRAGMA table_info: só renomeia se a coluna antiga existir e a nova não.
try {
  const cols = db.prepare("PRAGMA table_info(garmin_training_readiness)").all().map(c => c.name);
  if (cols.includes('recovery_time_h') && !cols.includes('recovery_time_min')) {
    db.exec('ALTER TABLE garmin_training_readiness RENAME COLUMN recovery_time_h TO recovery_time_min');
  }
} catch (e) { /* tabela ainda não existe em banco novo — o schema já cria com o nome novo */ }

/* #251 — `calendar_links` troca a PK de `event_id` para `ride_id`.
   Um evento de dia inteiro que cruza vários dias passa a virar um passeio por
   dia, e os N passeios compartilham o `event_id`: com ele como PK, o segundo
   dia era rejeitado. O invariante que importa (UM passeio tem UM evento)
   continua travado, agora pela própria PK em vez do índice UNIQUE.

   SQLite não troca PK com ALTER, então é reconstrução — e por isso NÃO vive no
   array acima, que só tolera "duplicate column". O guard é a própria PK: se
   `ride_id` já é a chave, não há o que fazer. Idempotente e seguro de rodar a
   cada boot. */
try {
  const cols = db.prepare('PRAGMA table_info(calendar_links)').all();
  const jaMigrado = cols.some((c) => c.name === 'ride_id' && c.pk === 1);
  if (cols.length && !jaMigrado) {
    /* `dia` nasce com a data do passeio, e não NULL: o vínculo antigo era de
       evento de um dia só, e é o dia dele que o span de 1 representa.

       ⚠️ A transação é de `db.transaction`, NÃO de `BEGIN/COMMIT` textual —
       e a diferença é a razão de existir da #342. Com o BEGIN textual dentro
       de um `db.exec`, uma falha em qualquer statement **para no erro e não
       desfaz o BEGIN**: a conexão fica em transação aberta e, como é ela que
       o módulo exporta, a aplicação INTEIRA passa a escrever numa transação
       que nunca comita — perdida no primeiro restart. Reproduzido em
       better-sqlite3 11.10.0.

       `db.transaction` faz o rollback no erro e devolve `inTransaction` a
       false. É o padrão que o resto do projeto já usa em 24 lugares. */
    db.transaction(() => {
      db.exec(`
      CREATE TABLE calendar_links_novo (
        ride_id    TEXT PRIMARY KEY,
        event_id   TEXT NOT NULL,
        origem     TEXT NOT NULL,
        marcador   TEXT,
        dia        TEXT,
        span_dias  INTEGER,
        updated_at TEXT
      );
      INSERT OR IGNORE INTO calendar_links_novo
        (ride_id, event_id, origem, marcador, dia, span_dias, updated_at)
        SELECT l.ride_id, l.event_id, l.origem, l.marcador,
               (SELECT r.data FROM rides r WHERE r.id = l.ride_id), 1, l.updated_at
          FROM calendar_links l;
      DROP TABLE calendar_links;
      ALTER TABLE calendar_links_novo RENAME TO calendar_links;
      CREATE INDEX IF NOT EXISTS idx_calendar_links_event ON calendar_links(event_id);
    `);
    })();
    console.log('[db] calendar_links migrada para PK por ride_id (#251)');
  }
} catch (e) {
  /* ⚠️ Este catch NÃO é o caso "banco novo" — era o que o comentário antigo
     afirmava, e é impossível: num banco novo o schema já cria `calendar_links`
     com `ride_id` como PK, então `jaMigrado` é true e o bloco nem roda. O
     catch só alcança erro de VERDADE (#342).

     Por isso: falar alto e abortar. Banco sem a tabela de vínculos faz todo
     evento do Google voltar como passeio novo no pull seguinte — subir assim
     é pior que não subir, e é o mesmo critério do `integrity_check` abaixo. */
  console.error('[db] FALHA na migração de calendar_links (#251/#342):', e && e.message);
  if (db.inTransaction) { try { db.exec('ROLLBACK'); } catch (_) {} }
  process.exit(1);
}

// PRAGMA integrity_check — aborta o boot se o banco estiver corrompido.
// simple:false retorna array de linhas; banco íntegro = 1 linha "ok".
const integrityRows = db.pragma('integrity_check', { simple: false });
const integrityOk = Array.isArray(integrityRows)
  && integrityRows.length === 1
  && integrityRows[0]?.integrity_check === 'ok';
if (!integrityOk) {
  console.error('[db] FATAL: integrity_check falhou — resposta:', integrityRows);
  process.exit(1);
}

// WAL checkpoint(TRUNCATE) no boot — força flush do WAL para o .db principal
// e zera o arquivo .db-wal. Evita acúmulo do WAL entre reinícios.
try {
  db.pragma('wal_checkpoint(TRUNCATE)');
} catch (e) {
  console.warn('[db] wal_checkpoint falhou (não-fatal):', e.message);
}

console.log(`[db] ${path.basename(DB_PATH)} pronto em ${DB_PATH} (integrity=ok, wal flushed)`);

module.exports = db;
