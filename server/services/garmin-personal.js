/* ═══════════════════════════════════════════════════════════════════════
   GARMIN-PERSONAL — cliente da Garmin Connect Personal API (#186).

   API OFICIAL, read-only, por chave pessoal — ao contrário do conector
   Python (services/garmin.js → garmin_cli.py), que faz login não-oficial
   com e-mail e senha. Esta é o provedor PRIMÁRIO de `listDailyHealth` e
   `getActivityPolyline`; o Python é o fallback e segue dono de tudo o
   mais. `fetch` nativo, sem dependência nova (mesmo padrão do
   services/telegram.js).

   ── POR QUE SÓ DUAS CHAMADAS MIGRARAM ──────────────────────────────────
   Medido endpoint por endpoint contra a API real. Das 17 chamadas do
   garmin_cli.py, 12 respondem 200 e CINCO não existem nesta API:
   Training Readiness, Training Status, Endurance Score, Hill Score e
   Recordes pessoais — mais o hrTimeInZones. Testadas 10 variantes de
   caminho; todas devolvem rota não exposta. Por isso o Python fica.

   Das 12 que funcionam, só duas têm ganho mensurável: `daily-health`
   (o Python faz 6 chamadas POR DIA em laço — 30 dias são 180 chamadas;
   aqui são 3, por intervalo) e `activity-polyline` (um spawn de
   subprocess por atividade). Atividades e pesagens já são uma chamada
   por intervalo no Python: a API empata, e migrar sem ganho só dobraria
   superfície de teste.

   ── O TRUQUE DE DIAGNÓSTICO QUE VALE GUARDAR ───────────────────────────
   Esta API distingue, e a diferença é a base de toda a decisão de
   fallback deste módulo:

     rota NÃO exposta  →  {"error":"NOT_FOUND","status":404}
     recurso real, sem dado  →  {} ou [] com HTTP 200

   Foi um recurso inexistente de propósito (atividade 99999999999, que
   devolveu `{}` com 200) que provou que os cinco 404 acima são rota
   ausente e não falta de dado. E foi isso que mostrou que o VO2 máx
   (`maxmet`, 200 com `[]`) ESTÁ disponível — a conta é que não tem
   registro no período.

   ── TOKEN ──────────────────────────────────────────────────────────────
   A chave não autentica chamada de dado: ela troca por um JWT de 24h.
   Não há refresh token. O cache é EM MEMÓRIA de propósito — um restart
   custa uma troca a mais, e o cliente oficial da Garmin grava o token em
   texto plano no disco, risco que o README dele mesmo registra.
═══════════════════════════════════════════════════════════════════════ */
'use strict';

// Utils.dataLocalISO é a fonte única de "YYYY-MM-DD no fuso local" desde a
// #151. `toISOString().slice(0,10)` formata em UTC e, num fuso -03:00, das
// 21h à meia-noite devolve o dia seguinte — era o BUG-#88.
const { Utils } = require('../utils/core-modules.js');

const BASE       = 'https://personal.connectapi.garmin.com';
const TOKEN_PATH = '/personalapitoken-service/personal-api/personal-api-key/token';
const TIMEOUT_MS = 20_000;
// Renova com 1h de folga — é a regra do cliente oficial da Garmin, e evita
// que uma chamada longa comece com token válido e termine com ele expirado.
const FOLGA_MS   = 60 * 60 * 1000;

let _token = null;   // { jwt, exp }  — exp em ms

function isConfigured() {
  return !!process.env.GARMIN_PERSONAL_API_KEY;
}

/* ── Erros ──────────────────────────────────────────────────────────────
   `indisponivel: true` é o ÚNICO sinal que faz services/garmin.js cair
   para o Python. Vale para falha de transporte, auth, rate limit e 5xx —
   nunca para 404 nem para corpo vazio. */
function erroIndisponivel(msg, causa) {
  const err = new Error(msg);
  err.indisponivel = true;
  if (causa) err.causa = causa;
  return err;
}

function classificar(status, corpo) {
  /* O status viaja no erro, e o campo se chama `status` DE PROPÓSITO. O
     Fastify lê `err.statusCode` de qualquer erro que escape de um handler e
     responde com ele: batizar isto de `statusCode` faria um 404 da Garmin
     virar HTTP 404 da NOSSA rota, pulando o catch que devolve
     `{ polyline: null, error: 'fetch_failed' }`. */
  const com = (err) => { err.status = status; return err; };

  // 401/403: chave revogada ou EXPIRADA. É o caminho pelo qual a morte da
  // chave se manifesta — não há como saber a validade dela por dentro, já
  // que o JWT carrega a validade do token de 24h, não a da chave.
  if (status === 401 || status === 403) {
    return com(erroIndisponivel(`Personal API recusou a credencial (HTTP ${status}) — chave revogada ou expirada`, 'auth'));
  }
  if (status === 429) return com(erroIndisponivel('Personal API aplicou rate limit (HTTP 429)', 'rate_limit'));
  if (status >= 500)  return com(erroIndisponivel(`Personal API indisponível (HTTP ${status})`, 'servidor'));
  // 404 e outros 4xx: erro NOSSO (caminho errado, parâmetro inválido). Cair
  // para o Python aqui mascararia um bug de código em vez de denunciá-lo —
  // com UMA exceção medida, a da polyline, decidida em services/garmin.js.
  const err = new Error(`Personal API respondeu HTTP ${status}: ${String(corpo).slice(0, 200)}`);
  err.indisponivel = false;
  return com(err);
}

/* Devolve `{ ok, status, texto }` — o CORPO é lido aqui dentro, de propósito (#350).
   Antes isto devolvia o `Response` e cada chamador fazia `await resp.text()` por
   fora. Duas consequências, e a segunda é a grave:
     1. o `clearTimeout` do `finally` já tinha rodado quando os headers
        chegaram, então o corpo ficava SEM prazo: um servidor que entrega header
        e trava no corpo segurava a chamada pelo `bodyTimeout` do undici (~300 s),
        atrasando análise, Treino IA, outbox e inbox do mesmo tick;
     2. conexão caindo no meio do corpo virava `TypeError: terminated` CRU, sem
        `.indisponivel` — e `_comFallback` trata erro sem essa marca como "bug
        nosso", então NÃO caía para o Python, mesmo sendo falha de transporte.
   É a armadilha do `AbortSignal.timeout` que o CLAUDE.md já registra no caso do
   air-quality, reaparecida com controller manual. */
async function _fetchComTimeout(url, opts) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), TIMEOUT_MS);
  try {
    const resp = await fetch(url, { ...opts, signal: ctrl.signal });
    const texto = await resp.text();
    return { ok: resp.ok, status: resp.status, texto };
  } catch (e) {
    // AbortError, ECONNREFUSED, DNS, TLS, corpo interrompido — tudo transporte.
    throw erroIndisponivel(`Personal API inalcançável: ${e.name === 'AbortError' ? 'timeout' : e.message}`, 'transporte');
  } finally {
    clearTimeout(t);
  }
}

/** Validade do próprio JWT, lida do payload. */
function _expDoJwt(jwt) {
  try {
    const p = JSON.parse(Buffer.from(jwt.split('.')[1], 'base64url').toString('utf8'));
    return p.exp ? p.exp * 1000 : 0;
  } catch (_) {
    return 0;
  }
}

async function obterToken() {
  if (!isConfigured()) throw erroIndisponivel('GARMIN_PERSONAL_API_KEY ausente', 'nao_configurado');
  if (_token && _token.exp - Date.now() > FOLGA_MS) return _token.jwt;

  const resp = await _fetchComTimeout(BASE + TOKEN_PATH, {
    method: 'POST',
    headers: { Authorization: `ApiKey ${process.env.GARMIN_PERSONAL_API_KEY}` },
  });
  const corpo = resp.texto.trim();
  if (!resp.ok) throw classificar(resp.status, corpo);
  if (!corpo || corpo.split('.').length !== 3) {
    throw erroIndisponivel('Personal API devolveu token em formato inesperado', 'token');
  }
  _token = { jwt: corpo, exp: _expDoJwt(corpo) };
  return _token.jwt;
}

/** Só para teste: limpa o token em cache. */
function _resetToken() { _token = null; }

async function get(caminho) {
  const jwt  = await obterToken();
  const resp = await _fetchComTimeout(BASE + caminho, {
    headers: { Authorization: `Bearer ${jwt}` },
  });
  const texto = resp.texto;
  if (!resp.ok) throw classificar(resp.status, texto);
  if (!texto) return null;
  try { return JSON.parse(texto); } catch (_) { return texto; }
}

/* ══ Mapeadores ═══════════════════════════════════════════════════════
   Os payloads desta API são ANINHADOS; o garminconnect devolvia shape
   plano. Converter aqui é o que mantém `listDailyHealth` com o mesmo
   contrato para os dois provedores, sem o chamador saber quem respondeu. */

const num = (v) => (v == null || Number.isNaN(Number(v)) ? null : Number(v));
const int = (v) => (v == null ? null : Math.round(Number(v)));

/** /usersummary-service/v2/dailysummaries → 13 das 21 colunas. */
function mapDailySummaries(payload) {
  const linhas = (payload && payload.data) || [];
  const out = new Map();
  for (const d of linhas) {
    const data = d.calendarDate || (d.wellnessChronology || {}).startTimestampLocal?.slice(0, 10);
    if (!data) continue;
    const mov = d.movement || {}, cal = d.calories || {}, hr = d.heartRate || {};
    const st  = d.stress   || {}, bb  = d.bodyBattery || {}, ox = d.pulseOx || {};
    out.set(data, {
      data,
      passos:             int((mov.steps || {}).value),
      // ⚠️ `distancia_m` NÃO é preenchida aqui, de propósito. O get_stats do
      // Python devolve `totalDistanceMeters` — a distância do dia INTEIRA,
      // pedal incluído. Este payload não tem equivalente: o grupo `movement`
      // só traz `steps.distanceInMeters` (distância a pé) e os andares.
      // Mapear uma na outra parecia funcionar e divergia 50x nos dias de
      // pedal — medido contra as linhas que o Python gravou em produção:
      // 2026-11-19 tinha 49.295 m e a distância de passos era 841 m.
      // O upsert usa COALESCE nesta coluna, então o que o Python já gravou é
      // preservado em vez de ser apagado com NULL.
      kcal_total:         num(cal.burnedTotal),
      kcal_ativa:         num(cal.burnedActive),
      fc_repouso:         int(hr.restingValue),
      fc_min:             int(hr.minValue),
      fc_max:             int(hr.maxValue),
      stress_avg:         int(st.avgLevel),
      stress_max:         int(st.maxLevel),
      body_battery_max:   int(bb.chargedValue),
      body_battery_drain: int(bb.drainedValue),
      // SpO2 vem de graça no mesmo payload (#186) — nenhuma chamada extra.
      spo2_medio:         int(ox.avgValue),
      spo2_minimo:        int(ox.minValue),
    });
  }
  return out;
}

/** /sleep-service/sleep/dailySleepSummariesByDate → as 4 colunas de sono. */
function mapSono(payload) {
  const out = new Map();
  for (const s of Array.isArray(payload) ? payload : []) {
    if (!s.calendarDate) continue;
    out.set(s.calendarDate, {
      sono_total_s: int(s.sleepTimeSeconds),
      sono_deep_s:  int(s.deepSleepSeconds),
      sono_light_s: int(s.lightSleepSeconds),
      sono_rem_s:   int(s.remSleepSeconds),
    });
  }
  return out;
}

/** /hrv-service/hrv/daily/{ini}/{fim} → as 3 colunas de HRV. */
function mapHrv(payload) {
  const out = new Map();
  for (const h of (payload && payload.hrvSummaries) || []) {
    if (!h.calendarDate) continue;
    out.set(h.calendarDate, {
      hrv_semanal_avg: int(h.weeklyAvg),
      hrv_noite_avg:   int(h.lastNightAvg),
      hrv_status:      h.status ?? null,
    });
  }
  return out;
}

function diasDoIntervalo(days) {
  const hoje = new Date();
  const datas = [];
  for (let i = Math.max(1, Math.min(days, 365)) - 1; i >= 0; i--) {
    const d = new Date(hoje);
    d.setDate(d.getDate() - i);
    datas.push(Utils.dataLocalISO(d));
  }
  return datas;
}

/**
 * Mesmo contrato de services/garmin.js → listDailyHealth: array de linhas
 * prontas para o upsert de garmin_daily_health, uma por dia do período.
 *
 * TRÊS chamadas por intervalo, contra 6 por DIA do conector Python.
 *
 * @param {number} days
 * @param {string[]} [datasIdadeFitness] — datas que ainda não têm idade
 *   fitness no banco. O endpoint é POR DIA (não há versão por intervalo),
 *   então buscar o período inteiro a cada sync seriam 1.440 chamadas/dia,
 *   já que o scheduler pede 30 dias a cada 30 min. Quem chama consulta o
 *   que falta; aqui só se busca isso. Dia sem dado grava a sentinela -1
 *   para não ser re-tentado para sempre.
 */
async function listDailyHealth(days = 30, { datasIdadeFitness = [] } = {}) {
  const datas = diasDoIntervalo(days);
  const ini = datas[0], fim = datas[datas.length - 1];

  const [resumo, sono, hrv] = await Promise.all([
    get(`/usersummary-service/v2/dailysummaries?startDate=${ini}&endDate=${fim}`),
    get(`/sleep-service/sleep/dailySleepSummariesByDate?startDate=${ini}&endDate=${fim}`),
    get(`/hrv-service/hrv/daily/${ini}/${fim}`),
  ]);

  const mResumo = mapDailySummaries(resumo);
  const mSono   = mapSono(sono);
  const mHrv    = mapHrv(hrv);

  const pedidas = new Set(datasIdadeFitness.filter((d) => datas.includes(d)));
  const mIdade  = new Map();
  for (const d of pedidas) {
    try {
      const r = await get(`/fitnessage-service/fitnessage/v2/${d}`);
      const v = num(r && r.fitnessAge);
      // -1 = "tentado, sem dado". Sem a sentinela, um dia que a Garmin
      // genuinamente não tem voltaria a ser buscado em todo sync.
      mIdade.set(d, v == null ? -1 : Math.round(v * 10) / 10);
    } catch (e) {
      if (e.indisponivel) throw e;   // provedor caiu: deixa o fallback agir
      mIdade.set(d, -1);
    }
  }

  return datas.map((data) => ({
    data,
    ...(mResumo.get(data) || { data }),
    ...(mSono.get(data) || {}),
    ...(mHrv.get(data) || {}),
    ...(mIdade.has(data) ? { idade_fitness: mIdade.get(data) } : {}),
  }));
}

/**
 * Polyline encoded de uma atividade, mesmo contrato do CLI.
 * `geoPolylineDTO.polyline` vem como LISTA de pontos {lat,lon} — a mesma
 * forma que o branch de lista do cmd_activity_polyline já tratava.
 */
async function getActivityPolyline(activityId) {
  const det = await get(`/activity-service/activity/${encodeURIComponent(activityId)}/details`);
  const pts = ((det || {}).geoPolylineDTO || {}).polyline;
  if (!Array.isArray(pts) || !pts.length) return null;
  return encodePolyline(pts.filter((p) => p && p.lat != null && p.lon != null));
}

/* Google Encoded Polyline, algoritmo 1 — porte do encode_polyline do
   garmin_cli.py, para que os dois provedores produzam a MESMA string e o
   fallback não troque o formato guardado no banco. */
function encodePolyline(pontos) {
  let saida = '', latAnt = 0, lonAnt = 0;
  for (const p of pontos) {
    const lat = Math.round(p.lat * 1e5), lon = Math.round(p.lon * 1e5);
    saida += _trecho(lat - latAnt) + _trecho(lon - lonAnt);
    latAnt = lat; lonAnt = lon;
  }
  return saida;
}
function _trecho(valor) {
  let v = valor < 0 ? ~(valor << 1) : valor << 1;
  let s = '';
  while (v >= 0x20) {
    s += String.fromCharCode((0x20 | (v & 0x1f)) + 63);
    v >>= 5;
  }
  return s + String.fromCharCode(v + 63);
}

module.exports = {
  isConfigured, obterToken, get,
  listDailyHealth, getActivityPolyline,
  mapDailySummaries, mapSono, mapHrv, encodePolyline,
  _resetToken,
};
