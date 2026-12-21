'use strict';
// Cliente da Garmin Connect Personal API (#186) — troca de chave por token,
// classificação de erro (que é o que decide o fallback) e os mapeadores dos
// payloads aninhados.
//
// Mesma estratégia de tests/ai-providers-cascata.test.js: o módulo é o REAL,
// o que é falseado é o global.fetch. Mockar o módulo inteiro apagaria
// exatamente a área onde o risco mora — foi o ponto cego que deixou a #159
// passar com o Groq sem orçamento de tokens por meses.
const test   = require('node:test');
const assert = require('node:assert');

// Fuso pinado ANTES dos requires: o módulo monta o intervalo de datas em hora
// LOCAL (Utils.dataLocalISO). Em TZ=UTC — default de container e o que a CI
// usa — local e UTC coincidem e o bug que isso evita desaparece.
process.env.TZ = 'America/Sao_Paulo';
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.GARMIN_PERSONAL_API_KEY = 'GCDC_chave-ficticia.de-teste.naoeumachaveboa.1';

const modPath = require.resolve('../server/services/garmin-personal.js');

// O token fica em escopo de módulo. Recarregar é o que torna os casos
// independentes — sem isso o primeiro teste deixaria token válido para os
// seguintes e o caso de renovação nunca rodaria.
function moduloLimpo() {
  delete require.cache[modPath];
  return require(modPath);
}

/** JWT falso, só com o `exp` que o módulo lê. */
function jwtFalso(expEmMs) {
  const payload = Buffer.from(JSON.stringify({ exp: Math.floor(expEmMs / 1000) })).toString('base64url');
  return `cabecalho.${payload}.assinatura`;
}
const TOKEN_24H = () => jwtFalso(Date.now() + 24 * 3600 * 1000);

let chamadas = [];
let handler  = () => { throw new Error('handler não configurado neste teste'); };

global.fetch = async (url, opts = {}) => {
  chamadas.push({ url: String(url), auth: (opts.headers || {}).Authorization, method: opts.method || 'GET' });
  return handler(String(url), opts);
};

const resp = (status, corpo) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => (typeof corpo === 'string' ? corpo : JSON.stringify(corpo)),
});

function comTokenOk(rotas) {
  return (url) => {
    if (url.includes('/personalapitoken-service/')) return resp(200, TOKEN_24H());
    for (const [frag, r] of Object.entries(rotas)) if (url.includes(frag)) return r();
    return resp(404, { error: 'NOT_FOUND', status: 404 });
  };
}

/* ── Token ────────────────────────────────────────────────────────────── */

test('troca a chave por token e usa Bearer nas chamadas de dado', async () => {
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({ '/biometric-service/': () => resp(200, [{ zone1Floor: 99 }]) });

  await gp.get('/biometric-service/heartRateZones/v2');

  assert.equal(chamadas.length, 2);
  assert.equal(chamadas[0].method, 'POST');
  assert.match(chamadas[0].auth, /^ApiKey GCDC_/);     // a chave só troca token
  assert.match(chamadas[1].auth, /^Bearer /);          // o dado vai com o JWT
});

test('reusa o token em cache: a segunda chamada não troca de novo', async () => {
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({ '/biometric-service/': () => resp(200, []) });

  await gp.get('/biometric-service/heartRateZones/v2');
  await gp.get('/biometric-service/heartRateZones/v2');

  assert.equal(chamadas.filter((c) => c.url.includes('/personalapitoken-service/')).length, 1);
  assert.equal(chamadas.length, 3);
});

test('renova o token quando falta menos de 1h para expirar', async () => {
  const gp = moduloLimpo(); chamadas = [];
  // 30 min de vida: dentro da folga de 1h, então toda chamada renova. A folga
  // existe para uma chamada longa não começar válida e terminar expirada.
  handler = (url) => (url.includes('/personalapitoken-service/')
    ? resp(200, jwtFalso(Date.now() + 30 * 60 * 1000))
    : resp(200, []));

  await gp.get('/qualquer');
  await gp.get('/qualquer');

  assert.equal(chamadas.filter((c) => c.url.includes('/personalapitoken-service/')).length, 2);
});

/* ── Classificação de erro: é o que decide o fallback ─────────────────── */

const INDISPONIVEIS = [
  [401, 'auth'], [403, 'auth'], [429, 'rate_limit'],
  [500, 'servidor'], [502, 'servidor'], [503, 'servidor'],
];
for (const [status, causa] of INDISPONIVEIS) {
  test(`HTTP ${status} marca indisponivel (causa ${causa}) → cai para o Python`, async () => {
    const gp = moduloLimpo(); chamadas = [];
    handler = comTokenOk({ '/alvo': () => resp(status, { error: 'x' }) });
    const err = await gp.get('/alvo').then(() => null, (e) => e);
    assert.ok(err, 'deveria ter lançado');
    assert.equal(err.indisponivel, true);
    assert.equal(err.causa, causa);
    assert.equal(err.status, status, 'o status viaja no erro — services/garmin.js decide com ele');
  });
}

test('401 na TROCA do token também é indisponibilidade — é como a chave morre', async () => {
  // A chave expira em 30/90/180/365 dias e não há como saber a data por
  // dentro: o JWT carrega a validade do token de 24h, não a da chave.
  const gp = moduloLimpo(); chamadas = [];
  handler = () => resp(401, { error: 'unauthorized' });
  const err = await gp.get('/alvo').then(() => null, (e) => e);
  assert.equal(err.indisponivel, true);
  assert.equal(err.causa, 'auth');
  assert.match(err.message, /revogada ou expirada/);
});

test('404 NÃO é indisponibilidade: é erro nosso de caminho', async () => {
  // Cair para o Python aqui mascararia um bug de código em vez de denunciá-lo.
  // É também a assinatura dos 5 endpoints que esta API não expõe.
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({});
  const err = await gp.get('/metrics-service/metrics/trainingreadiness/2026-11-25')
    .then(() => null, (e) => e);
  assert.ok(err);
  assert.equal(err.indisponivel, false);
  assert.equal(err.status, 404);
});

test('o status viaja em err.status e NUNCA em err.statusCode', async () => {
  /* O Fastify lê `err.statusCode` de qualquer erro que escape de um handler
     e responde com ele. Batizar o campo assim faria um 404 da Garmin virar
     HTTP 404 da NOSSA rota de polyline, pulando o catch que devolve
     { polyline: null, error: 'fetch_failed' } — a rota passaria a mentir
     "atividade nao encontrada" para uma atividade que existe. */
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({});
  const err = await gp.get('/alvo-que-nao-existe').then(() => null, (e) => e);
  assert.equal(err.status, 404);
  assert.equal(err.statusCode, undefined, 'statusCode faria o Fastify responder 404 na nossa rota');
});

test('timeout e rede caída são indisponibilidade de transporte', async () => {
  const gp = moduloLimpo(); chamadas = [];
  handler = () => { const e = new Error('connect ECONNREFUSED'); throw e; };
  const err = await gp.get('/alvo').then(() => null, (e) => e);
  assert.equal(err.indisponivel, true);
  assert.equal(err.causa, 'transporte');
});

test('200 com corpo vazio é resposta legítima, não erro', async () => {
  // Dia sem registro existe de verdade. Foi o que provou que o VO2 máx está
  // disponível na API (200 + []) enquanto os 5 ausentes dão 404 de rota.
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({ '/maxmet': () => resp(200, []) });
  assert.deepEqual(await gp.get('/metrics-service/metrics/maxmet/daily/a/b'), []);
});

/* ── Mapeadores dos payloads aninhados ───────────────────────────────── */

// Recorte real da resposta de /usersummary-service/v2/dailysummaries: os
// grupos existem de verdade e o shape é ANINHADO (o garminconnect devolvia
// plano). 82 campos em 10 grupos; aqui só os que viram coluna.
const DAILY = {
  data: [{
    calendarDate: '2026-11-25',
    movement:    { steps: { value: 2648, goal: 1000, distanceInMeters: 1894 } },
    calories:    { burnedTotal: 2780, burnedActive: 980, burnedResting: 1800 },
    heartRate:   { minValue: 54, maxValue: 121, restingValue: 56 },
    stress:      { avgLevel: 31, maxLevel: 94 },
    bodyBattery: { minValue: 18, maxValue: 86, chargedValue: 72, drainedValue: 60 },
    pulseOx:     { avgValue: 97, minValue: 90, latestValue: 94 },
  }],
};

test('mapDailySummaries: payload aninhado → as 14 colunas, SpO2 incluído', () => {
  const gp = moduloLimpo();
  const r = gp.mapDailySummaries(DAILY).get('2026-11-25');
  assert.equal(r.passos, 2648);
  // `distancia_m` fica DE FORA: o Python grava a distância do dia inteira
  // (pedal incluído) e este payload só tem distância a pé — medido contra
  // produção, divergia 50x nos dias de pedal. O COALESCE do upsert preserva
  // o valor do Python em vez de apagá-lo.
  assert.equal('distancia_m' in r, false);
  assert.equal(r.kcal_total, 2780);
  assert.equal(r.kcal_ativa, 980);
  assert.equal(r.fc_repouso, 56);
  assert.equal(r.fc_min, 54);
  assert.equal(r.fc_max, 121);
  assert.equal(r.stress_avg, 31);
  assert.equal(r.stress_max, 94);
  assert.equal(r.body_battery_max, 72);    // charged, não maxValue
  assert.equal(r.body_battery_drain, 60);
  // SpO2 vem de graça no MESMO payload — nenhuma chamada extra (#186).
  assert.equal(r.spo2_medio, 97);
  assert.equal(r.spo2_minimo, 90);
});

test('mapDailySummaries: grupo ausente vira null, não quebra', () => {
  const gp = moduloLimpo();
  const r = gp.mapDailySummaries({ data: [{ calendarDate: '2026-11-25' }] }).get('2026-11-25');
  assert.equal(r.passos, null);
  assert.equal(r.spo2_medio, null);
  assert.equal(r.data, '2026-11-25');
});

test('mapSono e mapHrv: as 4 e as 3 colunas', () => {
  const gp = moduloLimpo();
  const s = gp.mapSono([{ calendarDate: '2026-11-28', sleepTimeSeconds: 14940,
    deepSleepSeconds: 3300, lightSleepSeconds: 11640, remSleepSeconds: 0 }]).get('2026-11-28');
  assert.deepEqual(s, { sono_total_s: 14940, sono_deep_s: 3300, sono_light_s: 11640, sono_rem_s: 0 });

  const h = gp.mapHrv({ hrvSummaries: [{ calendarDate: '2026-11-28', weeklyAvg: 47,
    lastNightAvg: 38, status: 'BALANCED' }] }).get('2026-11-28');
  assert.deepEqual(h, { hrv_semanal_avg: 47, hrv_noite_avg: 38, hrv_status: 'BALANCED' });
});

/* ── listDailyHealth: contagem de chamadas e idade fitness ───────────── */

test('listDailyHealth: TRÊS chamadas por intervalo, não seis por dia', async () => {
  // O ganho inteiro da #186 está aqui: o conector Python faz 6 chamadas POR
  // DIA em laço — 30 dias são 180. Contar é o teste; "funcionou" não é sinal
  // de saúde (a lição da #163).
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({
    'dailysummaries': () => resp(200, DAILY),
    'dailySleepSummariesByDate': () => resp(200, []),
    '/hrv-service/hrv/daily/': () => resp(200, { hrvSummaries: [] }),
  });

  const itens = await gp.listDailyHealth(30);

  const dados = chamadas.filter((c) => !c.url.includes('/personalapitoken-service/'));
  assert.equal(dados.length, 3, `esperava 3 chamadas de dado, veio ${dados.length}`);
  assert.equal(itens.length, 30);
  assert.equal(itens[itens.length - 1].data, require('../server/utils/core-modules.js').Utils.dataLocalISO(new Date()));
});

test('listDailyHealth: lista vazia de datas → ZERO chamada de idade fitness', async () => {
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({
    'dailysummaries': () => resp(200, DAILY),
    'dailySleepSummariesByDate': () => resp(200, []),
    '/hrv-service/hrv/daily/': () => resp(200, { hrvSummaries: [] }),
    '/fitnessage-service/': () => resp(200, { fitnessAge: 38.85 }),
  });

  await gp.listDailyHealth(7, { datasIdadeFitness: [] });
  assert.equal(chamadas.filter((c) => c.url.includes('/fitnessage-service/')).length, 0);
});

test('listDailyHealth: busca idade fitness só das datas pedidas', async () => {
  // Sem este filtro seriam 1.440 chamadas/dia: o scheduler pede 30 dias a
  // cada 30 min, e o endpoint de idade fitness é POR DIA.
  const gp = moduloLimpo(); chamadas = [];
  const { Utils } = require('../server/utils/core-modules.js');
  const hoje  = Utils.dataLocalISO(new Date());
  const ontem = Utils.dataLocalISO(new Date(Date.now() - 86400000));
  handler = comTokenOk({
    'dailysummaries': () => resp(200, DAILY),
    'dailySleepSummariesByDate': () => resp(200, []),
    '/hrv-service/hrv/daily/': () => resp(200, { hrvSummaries: [] }),
    '/fitnessage-service/': () => resp(200, { fitnessAge: 38.85 }),
  });

  const itens = await gp.listDailyHealth(7, { datasIdadeFitness: [hoje, ontem] });

  assert.equal(chamadas.filter((c) => c.url.includes('/fitnessage-service/')).length, 2);
  assert.equal(itens.find((i) => i.data === hoje).idade_fitness, 38.9);     // 1 decimal
  assert.equal(itens.find((i) => i.data === ontem).idade_fitness, 38.9);
  // Dia não pedido não ganha a chave — o COALESCE do upsert preserva o que já
  // estava gravado em vez de apagar com NULL.
  const outro = itens.find((i) => i.data !== hoje && i.data !== ontem);
  assert.equal('idade_fitness' in outro, false);
});

test('idade fitness sem dado grava a sentinela -1, para não ser rebuscada', async () => {
  const gp = moduloLimpo(); chamadas = [];
  const hoje = require('../server/utils/core-modules.js').Utils.dataLocalISO(new Date());
  handler = comTokenOk({
    'dailysummaries': () => resp(200, DAILY),
    'dailySleepSummariesByDate': () => resp(200, []),
    '/hrv-service/hrv/daily/': () => resp(200, { hrvSummaries: [] }),
    '/fitnessage-service/': () => resp(200, {}),   // recurso real, sem dado
  });

  const itens = await gp.listDailyHealth(3, { datasIdadeFitness: [hoje] });
  assert.equal(itens.find((i) => i.data === hoje).idade_fitness, -1);
});

test('indisponibilidade na idade fitness propaga: deixa o fallback agir', async () => {
  const gp = moduloLimpo(); chamadas = [];
  const hoje = require('../server/utils/core-modules.js').Utils.dataLocalISO(new Date());
  handler = comTokenOk({
    'dailysummaries': () => resp(200, DAILY),
    'dailySleepSummariesByDate': () => resp(200, []),
    '/hrv-service/hrv/daily/': () => resp(200, { hrvSummaries: [] }),
    '/fitnessage-service/': () => resp(503, { error: 'indisponivel' }),
  });

  const err = await gp.listDailyHealth(3, { datasIdadeFitness: [hoje] }).then(() => null, (e) => e);
  assert.equal(err.indisponivel, true);
});

test('dia ausente no meio do intervalo não desloca as outras datas', async () => {
  const gp = moduloLimpo(); chamadas = [];
  const { Utils } = require('../server/utils/core-modules.js');
  const hoje = Utils.dataLocalISO(new Date());
  handler = comTokenOk({
    'dailysummaries': () => resp(200, { data: [{ calendarDate: hoje, movement: { steps: { value: 99 } } }] }),
    'dailySleepSummariesByDate': () => resp(200, []),
    '/hrv-service/hrv/daily/': () => resp(200, { hrvSummaries: [] }),
  });

  const itens = await gp.listDailyHealth(5);
  assert.equal(itens.length, 5);
  assert.equal(itens[4].data, hoje);
  assert.equal(itens[4].passos, 99);
  assert.equal(itens[0].passos ?? null, null);   // dia sem dado, mas presente
  assert.ok(itens.every((i) => /^\d{4}-\d{2}-\d{2}$/.test(i.data)));
});

/* ── Polyline ─────────────────────────────────────────────────────────── */

test('getActivityPolyline: geoPolylineDTO.polyline (lista) → encoded', async () => {
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({
    '/activity-service/activity/': () => resp(200, {
      geoPolylineDTO: { polyline: [
        { lat: -23.539853, lon: -46.646325 },
        { lat: -23.540100, lon: -46.646900 },
      ] },
    }),
  });

  const enc = await gp.getActivityPolyline(123);
  assert.equal(typeof enc, 'string');
  assert.ok(enc.length > 0);
  // Mesmo algoritmo do encode_polyline do garmin_cli.py: os dois provedores
  // têm de produzir a MESMA string, senão o fallback trocaria o formato
  // guardado no banco.
  assert.equal(enc, gp.encodePolyline([
    { lat: -23.539853, lon: -46.646325 },
    { lat: -23.540100, lon: -46.646900 },
  ]));
});

test('getActivityPolyline: atividade sem geo devolve null', async () => {
  const gp = moduloLimpo(); chamadas = [];
  handler = comTokenOk({ '/activity-service/activity/': () => resp(200, { geoPolylineDTO: {} }) });
  assert.equal(await gp.getActivityPolyline(123), null);
});

test('encodePolyline: caso canônico do Google bate', () => {
  const gp = moduloLimpo();
  // Exemplo da própria especificação do Google Encoded Polyline Algorithm.
  const enc = gp.encodePolyline([
    { lat: 38.5, lon: -120.2 }, { lat: 40.7, lon: -120.95 }, { lat: 43.252, lon: -126.453 },
  ]);
  assert.equal(enc, '_p~iF~ps|U_ulLnnqC_mqNvxq`@');
});

/* ── isConfigured ─────────────────────────────────────────────────────── */

test('sem GARMIN_PERSONAL_API_KEY o módulo se declara não configurado', async () => {
  const anterior = process.env.GARMIN_PERSONAL_API_KEY;
  delete process.env.GARMIN_PERSONAL_API_KEY;
  try {
    const gp = moduloLimpo();
    assert.equal(gp.isConfigured(), false);
    const err = await gp.obterToken().then(() => null, (e) => e);
    assert.equal(err.causa, 'nao_configurado');
  } finally {
    process.env.GARMIN_PERSONAL_API_KEY = anterior;
  }
});
