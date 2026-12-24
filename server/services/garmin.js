/* ═══════════════════════════════════════════════════════════════════════
   GARMIN — wrapper sobre garmin_cli.py (Python + garminconnect).
   Spawn do script com env vars do .env, parse JSON do stdout.
   Codigos de saida do CLI:
     0 → sucesso (stdout = JSON)
     1 → erro generico (stderr = mensagem)
     2 → MFA_REQUIRED (relogin precisa de --mfa)
     3 → NO_SESSION / SESSION_EXPIRED
═══════════════════════════════════════════════════════════════════════ */
const path  = require('path');
const { spawn } = require('child_process');
const config = require('../config');
const personal = require('./garmin-personal');

const GARMIN_DIR  = path.resolve(__dirname, '..', 'garmin');
const PYTHON_BIN  = path.join(GARMIN_DIR, 'venv', 'bin', 'python');
const CLI_SCRIPT  = path.join(GARMIN_DIR, 'garmin_cli.py');
const DEFAULT_TIMEOUT_MS = 60_000;
// Teto de saída acumulada do subprocess (stdout+stderr). Uma resposta Garmin
// normal fica muito abaixo disso; passar do teto indica loop/output descontrolado
// e o processo é abortado antes de exaurir memória.
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

function isConfigured() {
  return !!(process.env.GARMIN_EMAIL && process.env.GARMIN_PASSWORD);
}

/* ── Dois provedores (#186) ─────────────────────────────────────────────
   A Personal API oficial é primária em `listDailyHealth` e
   `getActivityPolyline`; o CLI Python é o fallback e segue dono de tudo o
   mais (Training Readiness/Status, Hill/Endurance, Recordes e hrTimeInZones
   simplesmente não existem na API — medido, com 10 variantes de caminho).

   ⚠️ A chave da Personal API EXPIRA (30/90/180/365 dias) e não há como
   saber a data por dentro: o JWT carrega a validade do token de 24h, não a
   da chave. A morte dela aparece como 401, o fallback assume, e o app
   continua funcionando — CALADO. É a mesma armadilha da cascata de IA
   ("a cascata é resiliente e isso esconde provedor morto", #163), e a
   razão de `_ultimoProvedor` existir e de /api/garmin/status expor isso.
   Não troque este registro por um log: log sem tela ninguém lê.

   ⚠️ A falha é POR ROTA, não por provedor (#298). Em 21/12/2026 a Personal
   API passou a responder 404 em `/activity-service/activity/{id}/details`
   — toda atividade, não uma — enquanto as rotas de saúde seguiam em 200.
   Um slot único de falha não aguenta isso: o `daily-health` bem-sucedido do
   sync de 30 em 30 min apagaria a falha da polyline e a tela voltaria a
   dizer que está tudo bem. Daí o Map por rótulo abaixo. */
let _ultimoProvedor = null;   // 'personal-api' | 'python'
let _falhasPersonal = new Map();   // rotulo -> { desde: ISO, erro, causa }

/* A tela e o banco têm UM lugar para a falha (garmin_sync_meta), então a
   mais ANTIGA entre as rotas é a que representa o estado — é ela que diz
   "desde quando". O rótulo entra no texto do erro para a investigação não
   ter de adivinhar qual rota caiu. */
function _falhaRepresentativa() {
  let escolhida = null;
  for (const [rotulo, f] of _falhasPersonal) {
    if (!escolhida || f.desde < escolhida.desde) escolhida = { ...f, rotulo };
  }
  if (!escolhida) return null;
  return { desde: escolhida.desde, erro: `[${escolhida.rotulo}] ${escolhida.erro}`, causa: escolhida.causa };
}

function providerInfo() {
  return {
    personalApiConfigured: personal.isConfigured(),
    ultimoProvedor:        _ultimoProvedor,
    personalApiFalha:      _falhaRepresentativa(),
  };
}

/* Rótulos que tiveram SUCESSO neste processo. Sem isto não dá para distinguir
   "nenhuma rota falhou" de "nenhuma rota foi tentada" — e as duas coisas deixam
   `_falhasPersonal` vazio (#349). */
let _sucessosPersonal = new Set();

/** Só para teste: zera o estado de provedor. */
function _resetProvider() {
  _ultimoProvedor = null;
  _falhasPersonal = new Map();
  _sucessosPersonal = new Set();
}

/* Hidrata a falha gravada no banco para dentro do Map (#349).
 *
 * O comentário em `routes/garmin.js:84` promete que o "desde quando" vem do
 * BANCO e não da memória, justamente porque "um restart zeraria" — e o código
 * fazia o oposto: todo deploy zerava `_falhasPersonal`, e o primeiro sync de
 * saúde (≤30 min) gravava NULL por cima, porque `_falhaRepresentativa()` devolve
 * null com o Map recém-criado. Com 20 releases em dois dias, isso apagava o
 * registro quase toda vez — o cenário da #298 de volta: dias sem mapa novo com o
 * status verde.
 *
 * O rótulo é recuperado do próprio texto gravado (`[rotulo] mensagem`, formato de
 * `_falhaRepresentativa`), e é isso que faz a falha voltar para a rota CERTA: um
 * `daily-health` bem-sucedido não diz nada sobre `activity-polyline`, e só a
 * entrada da rota que teve sucesso sai do Map. */
function hidratarFalhasPersonal(db) {
  try {
    const row = db.prepare(`SELECT personal_api_falha_desde AS desde,
                                   personal_api_ultimo_erro AS erro,
                                   personal_api_causa AS causa
                            FROM garmin_sync_meta WHERE id = 1`).get();
    if (!row || !row.desde) return null;
    const m = /^\[([^\]]+)\]\s*([\s\S]*)$/.exec(row.erro || '');
    const rotulo = m ? m[1] : 'desconhecido';
    const erro = m ? m[2] : (row.erro || '');
    _falhasPersonal.set(rotulo, { desde: row.desde, erro, causa: row.causa || null });
    return { rotulo, desde: row.desde };
  } catch (_) {
    // Banco sem a tabela/colunas (schema antigo) não é falha de boot.
    return null;
  }
}

/**
 * Tenta a Personal API e cai para o CLI só em INDISPONIBILIDADE — timeout,
 * rede, 401/403, 429 e 5xx. Resposta 200 com corpo vazio é verdade (dia sem
 * registro existe), e 404 é erro nosso de caminho: nos dois casos o
 * resultado da API é usado, senão o fallback mascararia um bug.
 *
 * `caiNo404` é a ÚNICA exceção a essa regra, e existe por medição, não por
 * conveniência (#298, 21/12/2026): `/activity-service/activity/{id}/details`
 * passou a responder `{"error":"NOT_FOUND","status":404}` para TODA
 * atividade — inclusive as que já tinham polyline em cache —, enquanto o
 * resumo `/activity-service/activity/{id}` seguia em 200. Não é caminho
 * errado nosso: é rota que a Garmin deixou de expor. Foram testados
 * `/detail`, `/splits`, `/geopolyline`, `/gpx`,
 * `/download-service/export/gpx/activity/{id}` e `/typedsplits` — todos 404.
 * O conector Python continua trazendo a polyline (medido: ~1s por atividade).
 *
 * Quem liga isso é o CHAMADOR, um por um. Generalizar para todos reabriria o
 * buraco que a #186 fechou: erro nosso de caminho voltaria a ser mascarado
 * por um fallback que funciona. E cair no 404 nunca é silencioso — a queda
 * fica registrada com causa `rota_ausente` e chega à tela de Conexões.
 */
async function _comFallback(rotulo, viaApi, viaCli, log = console, { caiNo404 = false } = {}) {
  if (personal.isConfigured()) {
    try {
      const r = await viaApi();
      _ultimoProvedor = 'personal-api';
      // Limpa só a falha DESTA rota: outra pode seguir fora (ver o bloco de
      // estado acima). Limpar tudo era o que fazia o sync de saúde apagar a
      // falha da polyline.
      _sucessosPersonal.add(rotulo);   // #349 — prova de que esta rota FOI exercitada
      if (_falhasPersonal.delete(rotulo)) {
        log.warn?.(`[garmin] Personal API voltou em ${rotulo} — fallback encerrado`);
      }
      return r;
    } catch (err) {
      const rotaSumiu = caiNo404 && err.status === 404;
      if (!err.indisponivel && !rotaSumiu) throw err;   // bug nosso: estoura, não disfarça
      const causa = rotaSumiu ? 'rota_ausente' : (err.causa || 'desconhecida');
      _falhasPersonal.set(rotulo, {
        desde: _falhasPersonal.get(rotulo)?.desde || new Date().toISOString(),
        erro:  err.message,
        causa,
      });
      log.warn?.(`[garmin] Personal API indisponível em ${rotulo} (${causa}) — caindo para o conector Python: ${err.message}`);
    }
  }
  const r = await viaCli();
  _ultimoProvedor = 'python';
  return r;
}

// Serializa chamadas PESADAS ao garmin_cli.py: sync automático (scheduler) e
// manual não competem pelo rate-limit da Garmin (dois subprocess ao mesmo
// tempo era só desperdício — upserts são idempotentes). Fila simples em
// memória; status/login/logout NÃO usam exclusive e ficam sempre responsivos.
let _cliChain = Promise.resolve();
let _naFila = 0;   // quantos ESPERAM a vez (não conta quem já está rodando)

/* Teto de espera para quem está na frente de um usuário (#362).
 *
 * A fila é global e compartilhada com o scheduler, e até aqui não havia limite
 * de profundidade NEM prazo para quem espera — só para quem executa. A
 * aritmética dos timeouts do próprio código: o ciclo de 30 min enfileira
 * activities (120 s) + daily-health (120 s) + readiness (60 s) + weighins (60 s)
 * = 360 s, e o job diário de extras soma outros 180 s. Pior caso: 540 s, nove
 * minutos.
 *
 * `activity-polyline` e `hr-zones` — o mapa e o gráfico de zonas — esperavam
 * atrás disso sem teto. O nginx desiste antes, o cliente vê erro sem explicação,
 * e o pedido CONTINUA ocupando a fila depois de o cliente ter ido embora.
 *
 * Duas defesas, e nenhuma delas paraleliza nada (a Garmin aplica rate limit, e
 * paralelizar seria trocar um problema por uma suspensão):
 *   • teto de ESPERA: passou do prazo, desiste e devolve 503 — tela que avisa é
 *     melhor que tela pendurada;
 *   • teto de PROFUNDIDADE: fila cheia recusa de imediato, em vez de aceitar um
 *     pedido que vai esperar nove minutos para ser atendido.
 *
 * ⚠️ Quem desiste marca `cancelado`, e a task NÃO roda quando a vez chega: sem
 * isso, o spawn aconteceria para ninguém — gastando o recurso escasso (a janela
 * de rate limit da Garmin) com um cliente que já foi embora. */
const ESPERA_MAX_USUARIO_MS = 8000;
const FILA_MAX_ESPERANDO = 4;

function _erroFilaOcupada(detalhe) {
  const err = new Error(`conector Garmin ocupado: ${detalhe}`);
  err.filaOcupada = true;
  // `indisponivel` para o `_comFallback` tratar como degradação de provedor, e
  // não como bug nosso — é exatamente o que é: recurso ocupado.
  err.indisponivel = true;
  err.causa = 'fila';
  return err;
}

function _runExclusive(task, { esperaMaxMs = 0, maxEsperando = 0 } = {}) {
  if (maxEsperando && _naFila >= maxEsperando) {
    return Promise.reject(_erroFilaOcupada(`${_naFila} na fila`));
  }
  let cancelado = false;
  const executar = () => (cancelado
    ? Promise.reject(_erroFilaOcupada('desistiu antes da vez'))
    : task());

  _naFila++;
  const run = _cliChain.then(executar, executar)   // roda mesmo se a anterior falhou
    .finally(() => { _naFila--; });
  _cliChain = run.then(() => {}, () => {});
  if (!esperaMaxMs) return run;

  // Corrida entre a vez na fila e o prazo. Só o ESPERAR tem prazo; quem já está
  // executando segue até o seu próprio timeout de spawn.
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      cancelado = true;
      reject(_erroFilaOcupada(`espera passou de ${esperaMaxMs}ms`));
    }, esperaMaxMs);
    run.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); },
    );
  });
}

/** Quantos esperam a vez — só para teste e diagnóstico. */
function _profundidadeDaFila() { return _naFila; }

function runCli(args, opts = {}) {
  if (!opts.exclusive) return _spawnCli(args, opts);
  /* `deUsuario` é o que separa "tem alguém olhando a tela" de "é job de
     background" (#362). Job espera o tempo que for — ele tem a noite inteira; a
     tela, não. */
  const limites = opts.deUsuario
    ? { esperaMaxMs: ESPERA_MAX_USUARIO_MS, maxEsperando: FILA_MAX_ESPERANDO }
    : {};
  return _runExclusive(() => _spawnCli(args, opts), limites);
}

function _spawnCli(args, { timeoutMs = DEFAULT_TIMEOUT_MS, noCache = false } = {}) {
  return new Promise((resolve, reject) => {
    // Ambiente MINIMO e explicito. Antes espalhava `...process.env`, o que
    // entregava JWT_SECRET, ADMIN_PASS_HASH e os segredos do Strava ao script
    // Python e a toda a arvore de dependencias (BUG-061). O garmin_cli.py so
    // le GARMIN_EMAIL/GARMIN_PASSWORD; a sessao SSO vem do caminho do script
    // (SESSION_DIR), nao de HOME.
    const env = {
      PATH:            process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
      HOME:            process.env.HOME || '/tmp',
      LANG:            process.env.LANG || 'C.UTF-8',
      LC_ALL:          process.env.LC_ALL || 'C.UTF-8',
      PYTHONIOENCODING: 'utf-8',
      GARMIN_EMAIL:    process.env.GARMIN_EMAIL    || '',
      GARMIN_PASSWORD: process.env.GARMIN_PASSWORD || '',
    };
    // --no-cache eh flag global (antes do subcomando): fura o DiskCache do
    // garminconnect e busca dados frescos da Garmin. Usado no sync manual.
    const cliArgs = noCache ? ['--no-cache', ...args] : args;
    const child = spawn(PYTHON_BIN, [CLI_SCRIPT, ...cliArgs], { env });
    let stdout = '', stderr = '', outBytes = 0, aborted = false;
    const killer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(Object.assign(new Error('garmin_cli timeout'), { code: 'TIMEOUT' }));
    }, timeoutMs);

    // Aborta se a saída acumulada estourar o teto (protege memória do backend).
    const guardSize = (len) => {
      outBytes += len;
      if (outBytes > MAX_OUTPUT_BYTES && !aborted) {
        aborted = true;
        clearTimeout(killer);
        child.kill('SIGKILL');
        reject(Object.assign(new Error('garmin_cli output excedeu o limite'), { code: 'OUTPUT_LIMIT' }));
      }
    };

    child.stdout.on('data', (d) => { if (aborted) return; guardSize(d.length); if (!aborted) stdout += d.toString(); });
    child.stderr.on('data', (d) => { if (aborted) return; guardSize(d.length); if (!aborted) stderr += d.toString(); });
    child.on('error',  (err) => { clearTimeout(killer); reject(err); });
    child.on('close', (exitCode) => {
      if (aborted) return;
      clearTimeout(killer);
      if (exitCode === 0) {
        try { resolve(JSON.parse(stdout)); }
        catch (e) { reject(Object.assign(new Error('JSON invalido: ' + stdout.slice(0, 200)), { code: 'PARSE' })); }
        return;
      }
      const tag = (stderr.split('\n').find(Boolean) || '').trim();
      const err = new Error(stderr.trim() || `exit ${exitCode}`);
      err.exitCode = exitCode;
      err.tag = tag;
      if (exitCode === 2) err.code = 'MFA_REQUIRED';
      else if (exitCode === 3) err.code = 'NO_SESSION';
      else err.code = 'CLI_ERROR';
      reject(err);
    });
  });
}

async function status() {
  if (!isConfigured()) return { configured: false, connected: false };
  try {
    return await runCli(['status']);
  } catch (err) {
    return {
      configured: true,
      connected: false,
      reason: err.code === 'NO_SESSION' ? 'no_session' : err.message,
    };
  }
}

async function login(mfaCode) {
  const args = ['login'];
  if (mfaCode) args.push('--mfa', String(mfaCode));
  return runCli(args, { timeoutMs: 120_000 });
}

async function logout() { return runCli(['logout']); }

async function listActivities(days = 90, { noCache = false } = {}) {
  const res = await runCli(['activities', '--days', String(days)], { timeoutMs: 120_000, noCache, exclusive: true });
  return res.items || [];
}

async function listWeighIns(days = 365, { noCache = false } = {}) {
  const res = await runCli(['weighins', '--days', String(days)], { timeoutMs: 60_000, noCache, exclusive: true });
  return res.items || [];
}

const BIKE_TYPES = new Set([
  'cycling', 'road_biking', 'mountain_biking', 'gravel_cycling',
  'virtual_ride', 'indoor_cycling', 'cyclocross', 'bmx', 'e_bike',
]);
function isBikeActivity(a) {
  return BIKE_TYPES.has(String(a.activityType || '').toLowerCase());
}

/**
 * Dados diários de saúde. Primário: Personal API — 3 chamadas por intervalo,
 * contra 6 por DIA do CLI (30 dias = 180 chamadas num subprocess).
 * @param {string[]} [opts.datasIdadeFitness] — datas sem idade fitness no
 *   banco. O endpoint é por dia, então quem chama diz o que falta; sem isso
 *   o scheduler (30 dias a cada 30 min) faria 1.440 chamadas/dia. Ignorado
 *   pelo CLI, que não busca idade fitness.
 * @param {string[]} [opts.datas] — datas que o CLI deve buscar (#359), de
 *   `DATAS_DAILY_HEALTH_PENDENTES_SQL`. Cada data custa SEIS requisições no
 *   conector Python, então pedir a janela inteira refaz dezenas de dias
 *   imutáveis. Lista vazia ou ausente mantém o contrato antigo (`--days`), que é
 *   o que faz esta mudança ser compatível com chamador que não migrou.
 *   ⚠️ Não vale para a Personal API: lá são 3 chamadas por INTERVALO, não por
 *   dia, então a janela cheia é barata e continua sendo pedida inteira.
 */
async function listDailyHealth(days = 30, { noCache = false, datasIdadeFitness = [], datas = [], log } = {}) {
  return _comFallback(
    'daily-health',
    () => personal.listDailyHealth(days, { datasIdadeFitness }),
    async () => {
      const args = Array.isArray(datas) && datas.length
        ? ['daily-health', '--datas', datas.join(',')]
        : ['daily-health', '--days', String(days)];
      const res = await runCli(args, { timeoutMs: 120_000, noCache, exclusive: true });
      return res.items || [];
    },
    log,
  );
}

async function listTrainingReadiness(days = 7, { noCache = false } = {}) {
  const res = await runCli(['training-readiness', '--days', String(days)], { timeoutMs: 60_000, noCache, exclusive: true });
  return res.items || [];
}

async function listTrainingStatus(days = 1, { noCache = false } = {}) {
  const res = await runCli(['training-status', '--days', String(days)], { timeoutMs: 60_000, noCache, exclusive: true });
  return res.items || [];
}

async function listPersonalRecords({ noCache = false } = {}) {
  const res = await runCli(['personal-records'], { timeoutMs: 60_000, noCache, exclusive: true });
  return res.items || [];
}

/**
 * Hill + Endurance + VO2max por dia. TRÊS requisições por data (#361).
 * @param {string[]} [opts.datas] — datas a buscar, de
 *   `DATAS_FITNESS_SCORES_PENDENTES_SQL`. Sem a lista, mantém o contrato antigo
 *   de `--days` — chamador não migrado continua funcionando.
 */
async function listFitnessScores(days = 7, { noCache = false, datas = [] } = {}) {
  const args = Array.isArray(datas) && datas.length
    ? ['hill-score', '--datas', datas.join(',')]
    : ['hill-score', '--days', String(days)];
  const res = await runCli(args, { timeoutMs: 60_000, noCache, exclusive: true });
  return res.items || [];
}

// Primário: Personal API. O ganho aqui não é número de chamadas (é uma dos
// dois lados) — é não pagar um spawn de subprocess por atividade num
// backfill. Os dois caminhos produzem a MESMA string encoded: o encoder JS
// é porte do encode_polyline do garmin_cli.py.
async function getActivityPolyline(activityId, { log } = {}) {
  return _comFallback(
    'activity-polyline',
    () => personal.getActivityPolyline(activityId),
    async () => {
      /* `deUsuario`: é o caminho do MAPA, com alguém olhando a tela (#362).
         Ganha teto de espera de 8 s e recusa quando a fila está cheia, em vez de
         ficar atrás de até nove minutos de sync. */
      const res = await runCli(['activity-polyline', String(activityId)],
        { timeoutMs: 60_000, exclusive: true, deUsuario: true });
      return res.polyline || null;
    },
    log,
    // O ÚNICO chamador com a exceção do 404 — a rota de detalhe da atividade
    // sumiu da Personal API em 21/12/2026 (#298). Ver _comFallback.
    { caiNo404: true },
  );
}

async function getActivityHrZones(activityId) {
  // Caminho do gráfico de zonas — mesma razão da polyline acima (#362).
  const res = await runCli(['hr-zones', String(activityId)],
    { timeoutMs: 60_000, exclusive: true, deUsuario: true });
  return Array.isArray(res.zones) ? res.zones : [];
}

// SQL de upsert de garmin_activities — fonte única para o sync automático
// (scheduler.js) e o manual (routes/garmin.js), que preparam o statement no seu
// próprio db. Bind por parâmetros nomeados (@campo).
//
// ⚠️ `calorias_ignorada = 1` protege a caloria da linha do sync (#192). É o
// princípio "manual wins" que o projeto já aplica às pesagens (a coluna
// `fonte` em `weights`), trazido para as atividades — que até aqui eram espelho
// puro da Garmin, sobrescrito a cada sync.
//
// Existe porque a Garmin devolve, de vez em quando, caloria impossível: duas
// rides de fev/2026 vieram com 2.364 e 2.098 kcal/h, contra uma base de
// 540–571. Zerar no banco sem esta guarda seria conserto temporário — o sync
// automático pega 90 dias e não alcançaria fevereiro, mas o manual aceita
// **1095**, e um `POST /api/garmin/sync {days:365}` traria os valores de volta
// em silêncio.
//
// `distancia_ignorada = 1` faz o mesmo pela DISTÂNCIA e pela `velocidade_avg`
// (BUG-102, atividade 21591570301): a Garmin devolve `distance: 15300` sobre
// 317 s, 170,7 km/h, contra `maxSpeed` 7,399 m/s na MESMA resposta. Os dois
// endpoints de resumo dela repetem o valor; só o fluxo de amostras
// (`sumDistance` final = 1303,67 m) e a polyline (~1,33 km) contam a verdade, e
// a Garmin não expõe edição de distância. As duas vêm juntas porque a Garmin
// deriva a média da distância — proteger uma e deixar a outra espelhando
// devolveria o par incoerente que originou o bug.
//
// As colunas de marca NÃO entram no INSERT nem no SET: linha nova nasce com o
// DEFAULT 0, e linha marcada preserva a marca entre syncs. Só o resto dos
// campos é atualizado — a atividade segue espelhando a Garmin em tempo, FC e
// elevação, que nesses registros estão corretos.
const ACTIVITY_UPSERT_SQL = `
  INSERT INTO garmin_activities (
    id_garmin, nome, tipo, data_inicio, inicio_local, inicio_gmt, distancia_m,
    tempo_mov_s, tempo_total_s, elevacao_m, fc_media, fc_max,
    watts_avg, watts_max, cadencia_avg, velocidade_avg, velocidade_max,
    calorias, device_id, payload
  ) VALUES (
    @id_garmin, @nome, @tipo, @data_inicio, @inicio_local, @inicio_gmt, @distancia_m,
    @tempo_mov_s, @tempo_total_s, @elevacao_m, @fc_media, @fc_max,
    @watts_avg, @watts_max, @cadencia_avg, @velocidade_avg, @velocidade_max,
    @calorias, @device_id, @payload
  )
  ON CONFLICT(id_garmin) DO UPDATE SET
    nome=excluded.nome, tipo=excluded.tipo,
    distancia_m=CASE WHEN garmin_activities.distancia_ignorada = 1
                     THEN garmin_activities.distancia_m
                     ELSE excluded.distancia_m END,
    tempo_mov_s=excluded.tempo_mov_s, tempo_total_s=excluded.tempo_total_s,
    elevacao_m=excluded.elevacao_m, fc_media=excluded.fc_media, fc_max=excluded.fc_max,
    watts_avg=excluded.watts_avg, watts_max=excluded.watts_max,
    cadencia_avg=excluded.cadencia_avg,
    velocidade_avg=CASE WHEN garmin_activities.distancia_ignorada = 1
                        THEN garmin_activities.velocidade_avg
                        ELSE excluded.velocidade_avg END,
    velocidade_max=excluded.velocidade_max,
    calorias=CASE WHEN garmin_activities.calorias_ignorada = 1
                  THEN garmin_activities.calorias
                  ELSE excluded.calorias END,
    device_id=excluded.device_id, payload=excluded.payload
`;

/* SQL de upsert de garmin_daily_health — fonte única para o sync automático
   (scheduler.js) e o manual (routes/garmin.js). Até a #186 eram duas cópias
   literais, e acrescentar coluna significava editar as duas em sincronia:
   exatamente o modo de falha da #134/#142. As três colunas novas (spo2_medio,
   spo2_minimo, idade_fitness) entraram aqui uma vez só.

   ⚠️ TODAS as colunas usam COALESCE no UPDATE (#343). A premissa já valia
   para duas e a generalização é o conserto de uma PERDA SILENCIOSA de
   histórico:

   · `idade_fitness` — só as datas ausentes são buscadas (endpoint por dia).
   · `distancia_m`   — a Personal API NÃO tem equivalente ao
     `totalDistanceMeters` do Python, que é a distância do dia inteira, pedal
     incluído; o payload só traz distância a pé. Medido contra produção, usar
     uma pela outra divergia 50x nos dias de pedal. Então a API não escreve
     esta coluna e o valor do Python sobrevive.

   A frase que estava aqui — "as outras vêm sempre e sobrescrevem" — era
   FALSA. `cmd_daily_health` (garmin/garmin_cli.py) tem SEIS blocos
   `except Exception: pass`, um por família de dado: com a sessão válida e as
   leituras falhando, ele emite linhas só com `{"data"}` e **sai com código
   0**. Com `col=excluded.col` cru, um sync degradado zerava sono, HRV,
   stress, FC e passos em até 30 dias — e reportava sucesso.

   A janela de 30 dias e os 48 syncs/dia faziam a degradação PASSAGEIRA se
   auto-reparar, o que escondia o defeito. O caso que não se repara é um
   endpoint morrer de vez: aí aquela coluna era zerada nos 30 dias a cada
   passada, para sempre. Foi o que a rota `/details` fez em 21/12 (#298).

   ⚠️ O preço do COALESCE: se a Garmin um dia REMOVER um valor legitimamente,
   o antigo sobrevive. É a troca certa — dado de saúde não é "des-registrado"
   na prática, e perder histórico irrecuperável é pior que manter um valor
   velho. */
const DAILY_HEALTH_UPSERT_SQL = `
  INSERT INTO garmin_daily_health (
    data, passos, kcal_total, kcal_ativa, distancia_m, fc_repouso, fc_min, fc_max,
    sono_total_s, sono_deep_s, sono_light_s, sono_rem_s, stress_avg, stress_max,
    body_battery_max, body_battery_drain, hrv_semanal_avg, hrv_noite_avg, hrv_status,
    spo2_medio, spo2_minimo, idade_fitness
  ) VALUES (
    @data, @passos, @kcal_total, @kcal_ativa, @distancia_m, @fc_repouso, @fc_min, @fc_max,
    @sono_total_s, @sono_deep_s, @sono_light_s, @sono_rem_s, @stress_avg, @stress_max,
    @body_battery_max, @body_battery_drain, @hrv_semanal_avg, @hrv_noite_avg, @hrv_status,
    @spo2_medio, @spo2_minimo, @idade_fitness
  ) ON CONFLICT(data) DO UPDATE SET
    passos=COALESCE(excluded.passos, garmin_daily_health.passos),
    kcal_total=COALESCE(excluded.kcal_total, garmin_daily_health.kcal_total),
    kcal_ativa=COALESCE(excluded.kcal_ativa, garmin_daily_health.kcal_ativa),
    distancia_m=COALESCE(excluded.distancia_m, garmin_daily_health.distancia_m),
    fc_repouso=COALESCE(excluded.fc_repouso, garmin_daily_health.fc_repouso),
    fc_min=COALESCE(excluded.fc_min, garmin_daily_health.fc_min),
    fc_max=COALESCE(excluded.fc_max, garmin_daily_health.fc_max),
    sono_total_s=COALESCE(excluded.sono_total_s, garmin_daily_health.sono_total_s),
    sono_deep_s=COALESCE(excluded.sono_deep_s, garmin_daily_health.sono_deep_s),
    sono_light_s=COALESCE(excluded.sono_light_s, garmin_daily_health.sono_light_s),
    sono_rem_s=COALESCE(excluded.sono_rem_s, garmin_daily_health.sono_rem_s),
    stress_avg=COALESCE(excluded.stress_avg, garmin_daily_health.stress_avg),
    stress_max=COALESCE(excluded.stress_max, garmin_daily_health.stress_max),
    body_battery_max=COALESCE(excluded.body_battery_max, garmin_daily_health.body_battery_max),
    body_battery_drain=COALESCE(excluded.body_battery_drain, garmin_daily_health.body_battery_drain),
    hrv_semanal_avg=COALESCE(excluded.hrv_semanal_avg, garmin_daily_health.hrv_semanal_avg),
    hrv_noite_avg=COALESCE(excluded.hrv_noite_avg, garmin_daily_health.hrv_noite_avg),
    hrv_status=COALESCE(excluded.hrv_status, garmin_daily_health.hrv_status),
    spo2_medio=COALESCE(excluded.spo2_medio, garmin_daily_health.spo2_medio),
    spo2_minimo=COALESCE(excluded.spo2_minimo, garmin_daily_health.spo2_minimo),
    idade_fitness=COALESCE(excluded.idade_fitness, garmin_daily_health.idade_fitness)
`;

/* Datas do período que ainda não têm idade fitness. A sentinela -1 ("tentado,
   sem dado na Garmin") conta como preenchida de propósito, senão um dia que a
   Garmin genuinamente não tem seria rebuscado em todo sync — e o scheduler
   roda a cada 30 min. Os chamadores rodam isto e passam o resultado em
   `datasIdadeFitness`. */
const DATAS_SEM_IDADE_FITNESS_SQL = `
  WITH RECURSIVE dias(data) AS (
    SELECT date('now','localtime', '-' || (@days - 1) || ' days')
    UNION ALL SELECT date(data, '+1 day') FROM dias
    WHERE data < date('now','localtime')
  )
  SELECT dias.data FROM dias
  LEFT JOIN garmin_daily_health g ON g.data = dias.data
  WHERE g.idade_fitness IS NULL
`;

/* #359 — quais datas o CLI precisa buscar de fato.

   Cada data custa SEIS requisições HTTP sequenciais no conector Python (stats,
   FC, sono, stress, body battery, HRV). Com a janela de 30 dias são 180 por
   invocação, refazendo 29 datas que já estão gravadas e não mudam mais. O padrão
   de "pedir só o que falta" já existia no projeto — `DATAS_SEM_IDADE_FITNESS_SQL`
   acima — e estava aplicado a 1 dos 7 endpoints.

   "Falta" aqui tem TRÊS formas, e as três importam:

   1. `g.data IS NULL` — não há linha nenhuma para o dia.
   2. A janela de refetch (@refetch dias, contando hoje). Dado recente AINDA MUDA:
      o sono da noite é consolidado de madrugada, body battery e passos correm o
      dia inteiro. Sem isto, o primeiro sync do dia gravaria uma linha pela metade
      e ela nunca mais seria revisitada — trocaríamos custo por dado errado.
   3. Linha que existe mas está VAZIA nos seis campos que o CLI preenche. É a
      marca do sync degradado da #343: o `cmd_daily_health` tem seis
      `except Exception: pass` e emite linha só com `{"data"}` saindo com código
      0; depois do COALESCE da v2.12.95 isso vira uma linha de NULLs que, sem esta
      cláusula, contaria como preenchida para sempre.

   Ordem crescente porque o CLI itera na ordem recebida e o log fica legível. */
const DATAS_DAILY_HEALTH_PENDENTES_SQL = `
  WITH RECURSIVE dias(data) AS (
    SELECT date('now','localtime', '-' || (@days - 1) || ' days')
    UNION ALL SELECT date(data, '+1 day') FROM dias
    WHERE data < date('now','localtime')
  )
  SELECT dias.data FROM dias
  LEFT JOIN garmin_daily_health g ON g.data = dias.data
  WHERE g.data IS NULL
     OR dias.data >= date('now','localtime', '-' || (@refetch - 1) || ' days')
     OR (g.passos IS NULL AND g.fc_repouso IS NULL AND g.sono_total_s IS NULL
         AND g.stress_avg IS NULL AND g.body_battery_max IS NULL
         AND g.hrv_noite_avg IS NULL)
  ORDER BY dias.data
`;

/* Dias que são sempre rebuscados, contando hoje. Três porque é o que cobre o
   consolidado do sono: a Garmin fecha a noite de madrugada e corrige até o fim
   do dia seguinte. Dois deixaria a borda apertada num sync que rode 23h59. */
const DAILY_HEALTH_REFETCH_DIAS = 3;

/* #361 — quais datas o `hill-score` precisa buscar.

   `listFitnessScores` "parece uma chamada" e faz TRÊS por data
   (`get_hill_score`, `get_endurance_score`, `get_max_metrics`). Com
   `EXTRAS_DIAS = 7` são 21 requisições por execução, e 42 no dia em que o job
   falha e o tick de :30 repete.

   ⚠️ Aqui NÃO serve o filtro por "data ausente" que o daily-health usa. Medido no
   banco de produção em 23/12/2026: `garmin_fitness_scores` tem 1.099 BURACOS em
   1.636 dias — 67% das datas do intervalo não têm linha, porque a Garmin só
   calcula score em dia com atividade suficiente e o `cmd_hill_score` pula a data
   quando os três vêm vazios. Buscar "o que falta" rebuscaria essas datas para
   sempre, 3 chamadas cada.

   O piso certo já existe: `extras_last_sync`, que desde a #194 é carimbado
   SOMENTE quando o job teve sucesso — ele significa "até aqui eu busquei e os
   dados chegaram", que é precisamente a informação que falta na tabela.

   O resultado preserva o auto-conserto que a janela de 7 dias existe para dar
   (ver o comentário de `syncGarminExtras`): job que rodou ontem pede 2 datas (6
   chamadas); job parado há 4 dias pede as 5; banco sem carimbo pede a janela
   inteira, que é o backfill. E, ao contrário do filtro por ausência, período de
   inatividade do usuário NÃO infla o custo: o carimbo avança todo dia, mesmo sem
   score novo.

   A data do próprio carimbo entra de novo porque o score daquele dia ainda podia
   mudar depois da execução. `MIN(..., hoje)` protege contra carimbo no futuro
   (relógio adiantado geraria datas à frente). */
const DATAS_FITNESS_SCORES_PENDENTES_SQL = `
  WITH RECURSIVE
    piso(data) AS (
      SELECT MIN(
        MAX(
          COALESCE(date((SELECT extras_last_sync FROM garmin_sync_meta WHERE id = 1)),
                   date('now','localtime', '-' || (@days - 1) || ' days')),
          date('now','localtime', '-' || (@days - 1) || ' days')
        ),
        date('now','localtime')
      )
    ),
    dias(data) AS (
      SELECT data FROM piso
      UNION ALL SELECT date(data, '+1 day') FROM dias WHERE data < date('now','localtime')
    )
  SELECT data FROM dias ORDER BY data
`;

/** Normaliza uma linha de daily-health para o bind do upsert acima. */
function bindDailyHealth(r) {
  return {
    data: r.data, passos: r.passos ?? null, kcal_total: r.kcal_total ?? null,
    kcal_ativa: r.kcal_ativa ?? null, distancia_m: r.distancia_m ?? null,
    fc_repouso: r.fc_repouso ?? null, fc_min: r.fc_min ?? null, fc_max: r.fc_max ?? null,
    sono_total_s: r.sono_total_s ?? null, sono_deep_s: r.sono_deep_s ?? null,
    sono_light_s: r.sono_light_s ?? null, sono_rem_s: r.sono_rem_s ?? null,
    stress_avg: r.stress_avg ?? null, stress_max: r.stress_max ?? null,
    body_battery_max: r.body_battery_max ?? null, body_battery_drain: r.body_battery_drain ?? null,
    hrv_semanal_avg: r.hrv_semanal_avg ?? null, hrv_noite_avg: r.hrv_noite_avg ?? null,
    hrv_status: r.hrv_status ?? null,
    spo2_medio: r.spo2_medio ?? null, spo2_minimo: r.spo2_minimo ?? null,
    idade_fitness: r.idade_fitness ?? null,
  };
}

/* ─── Extras (readiness, estado de treino, PRs, Hill+Endurance) ──────────
   SQL + bind dos quatro extras, fonte única para o sync manual
   (routes/garmin.js, POST /api/garmin/sync-extras) e o automático
   (scheduler.js, job diário da #194).

   Até a #194 o readiness tinha DUAS cópias literais do upsert — uma na rota,
   outra no scheduler — e os outros três só existiam na rota. Levar os três
   para o ciclo sem extrair daqui criaria mais três pares para manter em
   sincronia: o modo de falha da #134/#142. */

const READINESS_UPSERT_SQL = `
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
`;

const TRAINING_STATUS_UPSERT_SQL = `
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
`;

const PERSONAL_RECORD_UPSERT_SQL = `
  INSERT INTO garmin_personal_records
    (id, type_id, status, valor, activity_id, activity_name, activity_type, pr_date, activity_date)
  VALUES (@id, @type_id, @status, @valor, @activity_id, @activity_name, @activity_type, @pr_date, @activity_date)
  ON CONFLICT(id) DO UPDATE SET
    type_id=excluded.type_id, status=excluded.status, valor=excluded.valor,
    activity_id=excluded.activity_id, activity_name=excluded.activity_name,
    activity_type=excluded.activity_type, pr_date=excluded.pr_date,
    activity_date=excluded.activity_date
`;

const FITNESS_SCORE_UPSERT_SQL = `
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
`;

// Mapa numérico do trainingStatus (a Garmin devolve código, não rótulo).
const TS_LABELS = {
  0: 'NO_STATUS', 1: 'DETRAINING', 2: 'RECOVERY', 3: 'MAINTAINING',
  4: 'PRODUCTIVE', 5: 'RECOVERY', 6: 'PEAKING', 7: 'OVERREACHING',
  8: 'UNPRODUCTIVE', 9: 'STRAINED',
};

/** Normaliza um item de training-readiness para o bind do upsert. */
function bindReadiness(r) {
  return {
    data: r.data, score: r.score ?? null, level: r.level ?? null,
    feedback_short: r.feedbackShort ?? null, feedback_long: r.feedbackLong ?? null,
    sleep_score: r.sleepScore ?? null, sleep_factor_pct: r.sleepScoreFactorPercent ?? null,
    recovery_time_min: r.recoveryTime ?? null, recovery_factor_pct: r.recoveryTimeFactorPercent ?? null,
    acwr_factor_pct: r.acwrFactorPercent ?? null, hrv_factor_pct: r.hrvFactorPercent ?? null,
    hrv_weekly_avg: r.hrvWeeklyAverage ?? null, stress_factor_pct: r.stressHistoryFactorPercent ?? null,
  };
}

/** Normaliza um item de training-status. `status` numérico vira rótulo por
 *  TS_LABELS; string passa direto (o CLI já pode devolver o rótulo). */
function bindTrainingStatus(s) {
  return {
    data: s.data,
    status_code: typeof s.status === 'number' ? s.status : null,
    status_label: typeof s.status === 'number' ? (TS_LABELS[s.status] || null) : (s.status ?? null),
    status_feedback: s.statusFeedback ?? null,
    load_ratio: s.loadRatio ?? null, load_balance: s.loadBalance ?? null,
    fitness_trend: typeof s.fitnessTrend === 'number' ? s.fitnessTrend : null,
    fitness_trend_sport: s.fitnessTrendSport ?? null,
    vo2max_cycling: s.vo2MaxCycling ?? null, vo2max_generic: s.vo2MaxGeneric ?? null,
    weekly_load: s.weeklyTrainingLoad ?? null,
  };
}

/** Normaliza um personal record. */
function bindPersonalRecord(p) {
  return {
    id: p.id, type_id: p.typeId ?? null, status: p.status ?? null,
    valor: p.value ?? null, activity_id: p.activityId ?? null,
    activity_name: p.activityName ?? null, activity_type: p.activityType ?? null,
    pr_date: p.prDate ?? null, activity_date: p.activityDate ?? null,
  };
}

/** Normaliza um item de hill/endurance score. */
function bindFitnessScore(s) {
  return {
    data: s.data, hill_score: s.hillScore ?? null,
    hill_classification: s.hillClassification ?? null,
    endurance_score: s.enduranceScore ?? null,
    endurance_classification: s.enduranceClassification ?? null,
    endurance_gauge_lower: s.enduranceGaugeLower ?? null,
    endurance_gauge_upper: s.enduranceGaugeUpper ?? null,
    vo2_max: s.vo2Max ?? null,
  };
}

/** Marca o instante do último sync de extras (#194). Também serve de guard
 *  de dedup do job diário: por isso é gravado pelos DOIS caminhos, o manual
 *  (rota) e o automático (scheduler) — um backfill manual legitimamente
 *  dispensa o job do dia. */
function marcarExtrasSync(db, quando = new Date().toISOString()) {
  try {
    // Upsert, não UPDATE: a linha 1 pode não existir num banco que nunca
    // sincronizou atividades (as outras colunas da tabela são nullable).
    db.prepare(`INSERT INTO garmin_sync_meta (id, extras_last_sync) VALUES (1, ?)
                ON CONFLICT(id) DO UPDATE SET extras_last_sync=excluded.extras_last_sync`).run(quando);
  } catch (_) { /* meta é diagnóstico: nunca derruba o sync */ }
}

/* Coleta as chamadas de extras em paralelo distinguindo FALHA de VAZIO.
 *
 * ⚠️ O defeito que isto corrige (visto em produção em 02–05/12/2026): tanto o
 * job quanto a rota tinham `.catch(() => [])` por chamada e chamavam
 * `marcarExtrasSync` INCONDICIONALMENTE depois. Com o venv do conector Python
 * quebrado, as três chamadas falharam, voltaram `[]`, e o carimbo foi gravado
 * como se tivesse dado certo — `extras_last_sync` apareceu "de hoje às 7h"
 * durante os três dias em que nada chegou. O carimbo dizia "o job rodou"
 * quando a única leitura honesta seria "os dados chegaram".
 *
 * O `[]` por chamada CONTINUA certo: uma falha de PR não pode custar o score
 * do dia. O que estava errado era perder a informação de que falhou. Aqui ela
 * volta em `falhas`, e quem chama decide se carimba.
 *
 * Vazio ≠ falha: `listPersonalRecords` devolvendo `[]` legitimamente (sem
 * recordes novos) não entra em `falhas`.
 *
 * `falhas` é uma lista de OBJETOS desde a #358: antes era
 * `` `${nome}: ${e.message}` ``, e a rota devolvia esse array CRU ao cliente —
 * com `e.message` sendo o stderr do conector Python, ou seja, traceback com
 * caminhos absolutos de `/home/prod/...`, URLs e eventual corpo da Garmin. Só
 * aparecia em falha, mas o cenário é real: houve venv quebrado por três dias em
 * dezembro. O BUG-062 consertou exatamente isto no `login`
 * (`garminLoginMessage`, com o comentário "sem vazar stderr") e não propagou
 * para cá.
 * `mensagem` continua no objeto para o LOG; quem responde ao cliente envia
 * `{ nome, causa }` e deixa a mensagem no journal.
 *
 * @param {Record<string, () => Promise<any[]>>} chamadas
 * @returns {Promise<{ dados: Record<string, any[]>, falhas: Array<{nome:string,causa:string,mensagem:string}> }>}
 */
async function coletarExtras(chamadas) {
  const nomes  = Object.keys(chamadas);
  const falhas = [];
  const vals = await Promise.all(nomes.map(async (nome) => {
    try { return await chamadas[nome](); }
    catch (e) {
      falhas.push({
        nome,
        // A causa já vem classificada quando o erro passou pelo fallback
        // (`transporte`, `auth`, `servidor`…); senão é falha do CLI.
        causa: e.causa || (e.indisponivel ? 'indisponivel' : 'conector'),
        mensagem: String(e.message || e),
      });
      return [];
    }
  }));
  const dados = {};
  nomes.forEach((n, i) => { dados[n] = vals[i]; });
  return { dados, falhas };
}

/** Instante do último sync de extras, ou null. */
function lerExtrasSync(db) {
  try {
    return db.prepare('SELECT extras_last_sync FROM garmin_sync_meta WHERE id = 1').get()?.extras_last_sync || null;
  } catch (_) { return null; }
}

/** Grava em garmin_sync_meta quem atendeu e desde quando a API está fora. */
function persistirProvedor(db) {
  const info = providerInfo();
  /* Não apaga falha que este processo não tem como contradizer (#349).
     Map vazio + nenhum sucesso = "ainda não tentei", e gravar NULL aí apaga o
     diagnóstico de um problema que pode continuar de pé. A hidratação no boot
     cobre o caso comum; isto é a segunda barreira, para quando ela não rodar
     (teste, script, chamador que esqueceu). O `ultimo_provedor` continua sendo
     gravado: esse é sobre o processo, não sobre a saúde da API. */
  if (!info.personalApiFalha && _sucessosPersonal.size === 0) {
    try {
      db.prepare(`INSERT INTO garmin_sync_meta (id, ultimo_provedor) VALUES (1, ?)
                  ON CONFLICT(id) DO UPDATE SET ultimo_provedor = excluded.ultimo_provedor`)
        .run(info.ultimoProvedor);
    } catch (_) { /* meta é diagnóstico: nunca derruba o sync */ }
    return;
  }
  try {
    /* Upsert, não UPDATE — a mesma correção que o `marcarExtrasSync` logo
       acima já tinha (#194), e que faltava aqui. A linha 1 nasce no primeiro
       sync BEM-SUCEDIDO (routes/garmin.js, scheduler.js); num banco novo cuja
       PRIMEIRA tentativa já encontra a Personal API fora, o UPDATE não
       encontrava linha e o aviso de provedor degradado nunca aparecia — que é
       exatamente o cenário para o qual a #186 existe. */
    db.prepare(`
      INSERT INTO garmin_sync_meta
        (id, ultimo_provedor, personal_api_falha_desde, personal_api_ultimo_erro, personal_api_causa)
      VALUES (1, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        ultimo_provedor          = excluded.ultimo_provedor,
        personal_api_falha_desde = excluded.personal_api_falha_desde,
        personal_api_ultimo_erro = excluded.personal_api_ultimo_erro,
        personal_api_causa       = excluded.personal_api_causa
    `).run(
      info.ultimoProvedor,
      info.personalApiFalha?.desde || null,
      info.personalApiFalha?.erro  || null,
      // A causa já vinha classificada e morria aqui. É ela que diz se a AÇÃO
      // é "gere outra chave" (auth) ou "não há o que fazer" (servidor).
      info.personalApiFalha?.causa || null,
    );
  } catch (_) { /* meta é diagnóstico: nunca derruba o sync */ }
}

/**
 * Poda o DiskCache do garminconnect e devolve o espaço ao disco.
 *
 * O cache persiste entre spawns (cada chamada do CLI é um processo novo) e
 * nunca era podado: a lib tem `prune()` e `clear()`, e ninguém chamava. Em
 * produção chegou a 46 MB com 99,9% das 4.708 entradas expiradas — 27× o
 * `training.db`. Ver `cmd_cache_prune` em garmin/garmin_cli.py.
 *
 * NÃO é `exclusive`: não fala com a Garmin, então não disputa rate-limit. Mas
 * roda no mesmo arquivo que um sync concorrente leria — o DiskCache usa WAL e
 * a poda só remove o que já estava expirado, então o pior caso é um sync
 * perder um acerto de cache e buscar fresco.
 */
async function podarCache() {
  return runCli(['cache-prune'], { timeoutMs: 120 * 1000 });
}

module.exports = {
  isConfigured, status, login, logout, podarCache,
  providerInfo, persistirProvedor, _resetProvider,
  marcarExtrasSync, lerExtrasSync, coletarExtras,
  DAILY_HEALTH_UPSERT_SQL, DATAS_SEM_IDADE_FITNESS_SQL, bindDailyHealth,
  DATAS_DAILY_HEALTH_PENDENTES_SQL, DAILY_HEALTH_REFETCH_DIAS,
  DATAS_FITNESS_SCORES_PENDENTES_SQL,
  READINESS_UPSERT_SQL, bindReadiness,
  TRAINING_STATUS_UPSERT_SQL, bindTrainingStatus, TS_LABELS,
  PERSONAL_RECORD_UPSERT_SQL, bindPersonalRecord,
  FITNESS_SCORE_UPSERT_SQL, bindFitnessScore,
  hidratarFalhasPersonal,
  // #362 — só para teste e diagnóstico.
  _profundidadeDaFila, ESPERA_MAX_USUARIO_MS, FILA_MAX_ESPERANDO,
  listActivities, isBikeActivity, listWeighIns, listDailyHealth,
  listTrainingReadiness, listTrainingStatus, listPersonalRecords, listFitnessScores,
  getActivityPolyline, getActivityHrZones,
  ACTIVITY_UPSERT_SQL,
};
