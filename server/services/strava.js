/* ═══════════════════════════════════════════════════════════════════════
   STRAVA — cliente single-user.
   Mantem access_token em memoria e refresca via POST /oauth/token quando
   expirado. O refresh_token vem do .env (visivel no painel Strava do
   proprio dono do app — nao precisa de OAuth porque so existe 1 usuario).
═══════════════════════════════════════════════════════════════════════ */
const config = require('../config');
const path = require('path');
const fs = require('fs');

const STRAVA_OAUTH_URL = 'https://www.strava.com/oauth/token';
const STRAVA_API_BASE  = 'https://www.strava.com/api/v3';
// #161 — timeout explícito, no mesmo formato do CALL_TIMEOUT_MS de
// services/ai-providers.js e dos timeouts por chamada do garmin.js. Sem ele
// estas duas chamadas ficavam no default do undici (~300s), e o sync da
// Strava roda DENTRO de runFullSync (scheduler.js), que encadeia a Análise de
// Performance, o Treino IA, o relatório mensal e o digest de push depois
// dele — uma Strava lenta atrasava toda essa fila.
const CALL_TIMEOUT_MS  = 20_000;

// Persistência do refresh_token rotacionado (BUG-012). O Strava
// eventualmente devolve um novo refresh_token e invalida o antigo —
// salvamos aqui para que o próximo refresh já use o novo, sem exigir
// edição manual do .env.
// DATA_DIR vem do config, nao de path.resolve(__dirname, ...): o comentario em
// config.js:27-29 promete que DATA_DIR permite uma 2a instancia (demo) isolada,
// mas ate 2026-12-08 SO o banco (db/init.js) respeitava a variavel -- avatares,
// snapshots e o token do Strava iam para o data/ de producao de qualquer jeito.
// Em producao o valor e' identico (o default do config aponta para o mesmo
// diretorio), entao isto nao muda nada la; muda o isolamento de testes e da
// demo, e permite testar o fail-closed do avatar (#243 A1).
const TOKEN_FILE = path.join(config.DATA_DIR, 'strava_token.json');

function readPersistedRefresh() {
  try {
    const raw = fs.readFileSync(TOKEN_FILE, 'utf8');
    const obj = JSON.parse(raw);
    return obj?.refresh_token || null;
  } catch { return null; }
}
function writePersistedRefresh(token) {
  try {
    fs.writeFileSync(TOKEN_FILE, JSON.stringify({
      refresh_token: token,
      rotatedAt: new Date().toISOString(),
    }, null, 2), { mode: 0o600 });
  } catch (e) {
    console.warn('[strava] falha persistindo refresh_token:', e.message);
  }
}

// Cache em memoria
let _accessToken  = null;
let _expiresAt    = 0;        // unix seconds
let _athlete      = null;     // populado no primeiro refresh
let _lastSync     = null;     // ISO string da ultima chamada bem-sucedida
let _refreshToken = readPersistedRefresh() || config.STRAVA_REFRESH_TOKEN;

function isConfigured() {
  return !!(config.STRAVA_CLIENT_ID && config.STRAVA_CLIENT_SECRET && _refreshToken);
}

// O sync automático do Strava está desligado por ambiente desde 2026-08-30 (a
// API passou a responder 403 Application Inactive). Fonte única: o scheduler
// gateia por aqui e a rota /status devolve isto para a UI, para o toggle da
// #135 não prometer um sync periódico que o servidor não vai executar.
function autoSyncHabilitado() {
  return process.env.STRAVA_AUTO_SYNC === 'on';
}

async function refreshAccessToken() {
  if (!isConfigured()) throw new Error('Strava nao configurado no .env');

  const body = new URLSearchParams({
    client_id:     config.STRAVA_CLIENT_ID,
    client_secret: config.STRAVA_CLIENT_SECRET,
    grant_type:    'refresh_token',
    refresh_token: _refreshToken,
  });

  const resp = await fetch(STRAVA_OAUTH_URL, {
    method:  'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body,
    signal:  AbortSignal.timeout(CALL_TIMEOUT_MS),
  });

  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Strava oauth/token ${resp.status}: ${txt}`);
  }

  const data = await resp.json();
  _accessToken = data.access_token;
  _expiresAt   = data.expires_at; // unix seconds
  // Rotação: persiste o novo refresh_token e passa a usá-lo na próxima chamada
  // (BUG-012). Log apenas os últimos 4 caracteres mascarados (BUG-017).
  if (data.refresh_token && data.refresh_token !== _refreshToken) {
    _refreshToken = data.refresh_token;
    writePersistedRefresh(_refreshToken);
    console.warn('[strava] refresh_token rotacionado e persistido (****' + _refreshToken.slice(-4) + ')');
  }
  return _accessToken;
}

async function getAccessToken() {
  const now = Math.floor(Date.now() / 1000);
  // refresh com 60s de folga
  if (!_accessToken || _expiresAt - now < 60) {
    await refreshAccessToken();
  }
  return _accessToken;
}

async function apiGet(path, query = {}) {
  const token = await getAccessToken();
  const url = new URL(STRAVA_API_BASE + path);
  Object.entries(query).forEach(([k, v]) => url.searchParams.set(k, String(v)));
  const resp = await fetch(url, {
    headers: { Authorization: `Bearer ${token}` },
    signal:  AbortSignal.timeout(CALL_TIMEOUT_MS),
  });
  if (!resp.ok) {
    const txt = await resp.text();
    throw new Error(`Strava GET ${path} ${resp.status}: ${txt}`);
  }
  _lastSync = new Date().toISOString();
  return resp.json();
}

async function fetchAthlete() {
  const data = await apiGet('/athlete');
  _athlete = {
    id:        data.id,
    firstname: data.firstname,
    lastname:  data.lastname,
    username:  data.username,
    profile:   data.profile_medium || data.profile || null,
    city:      data.city,
    country:   data.country,
  };
  return _athlete;
}

async function getStatus() {
  if (!isConfigured()) {
    return { configured: false, connected: false, autoSyncServidor: autoSyncHabilitado() };
  }
  try {
    if (!_athlete) await fetchAthlete();
    return {
      configured: true,
      connected:  true,
      autoSyncServidor: autoSyncHabilitado(),
      athlete:    _athlete,
      lastSync:   _lastSync,
      tokenExpiresAt: _expiresAt ? new Date(_expiresAt * 1000).toISOString() : null,
    };
  } catch (err) {
    return { configured: true, connected: false, autoSyncServidor: autoSyncHabilitado(), error: err.message };
  }
}

const BIKE_TYPES = new Set(['Ride', 'VirtualRide', 'EBikeRide', 'GravelRide', 'MountainBikeRide']);

// Lista atividades paginadas a partir de "after" (epoch seconds)
async function listActivities({ after, perPage = 100, maxPages = 5 } = {}) {
  const all = [];
  for (let page = 1; page <= maxPages; page++) {
    const batch = await apiGet('/athlete/activities', { after, per_page: perPage, page });
    if (!Array.isArray(batch) || batch.length === 0) break;
    all.push(...batch);
    if (batch.length < perPage) break;
  }
  return all;
}

function isBikeActivity(a) {
  return BIKE_TYPES.has(a.type) || BIKE_TYPES.has(a.sport_type);
}

// ── Hora de parede local da atividade (#355) ───────────────────────────
// `strava_activities.inicio_iso` guarda hora LOCAL com um "Z" FALSO — é o que o
// Strava devolve em `start_date_local`, e é assim que o resto do sistema lê a
// coluna (`services/activities.js:toComparableTime` e
// `utils/activity-matcher.js:parseLocal` descartam o "Z").
//
// `start_date` é outra coisa: o instante em UTC, com "Z" legítimo. Gravado na
// mesma coluna fica INDISTINGUÍVEL do primeiro, e a atividade passa a estar
// deslocada por exatamente um offset: para pedalada depois das 21h, `data_inicio`
// cai no dia seguinte — bucket errado no volume mensal, no heatmap e no
// training_log (mesma família do BUG-#88). Por isso a escolha tem de acontecer
// aqui, uma vez, e não em cada chamador.
//
// Sem `start_date_local`, converte explicitamente com `utc_offset` (segundos, do
// mesmo payload — presente nas 107 atividades do banco de dev). Sem o offset
// devolve null e o chamador pula o registro: ausente é melhor que três horas
// errado, que nada denuncia depois.
function inicioLocalIso(a) {
  if (!a) return null;
  if (a.start_date_local) return a.start_date_local;
  const t = Date.parse(a.start_date || '');
  // `Number(null)` e `Number('')` são 0 — sem este descarte, offset AUSENTE
  // viraria "UTC de verdade" e o instante UTC entraria como hora local, que é
  // exatamente o bug. Offset zero explícito continua válido.
  const bruto = a.utc_offset;
  const off = (bruto == null || bruto === '') ? NaN : Number(bruto);
  if (!isFinite(t) || !Number.isFinite(off)) return null;
  return new Date(t + off * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

module.exports = {
  isConfigured,
  autoSyncHabilitado,
  getAccessToken,
  apiGet,
  fetchAthlete,
  getStatus,
  listActivities,
  isBikeActivity,
  inicioLocalIso,
};
