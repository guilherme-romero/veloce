'use strict';
// #clima — resiliência do proxy do Open-Meteo (stale-if-error + TTL de 1h).
//
// Por que este arquivo existe: a rota de clima nunca teve teste, e em
// 01/12/2026 o `/v1/forecast` do Open-Meteo passou horas em
// `503 {"reason":"The service is overloaded"}` (medido como deles, não nosso:
// air-quality, geocoding e archive respondiam 200 do mesmo IP no mesmo
// instante). O proxy tinha no `_cache` uma previsão de 31 minutos e devolvia
// 502 assim mesmo — trocava dado levemente velho por nada, numa previsão de
// 16 DIAS.
//
// O invariante que mais importa aqui é o do TETO: servir previsão velha é
// certo por horas e errado por dias, e sem um teste que fixe as duas bordas
// (dentro de 24h → stale; além → 502) nada impede alguém de "simplificar" o
// fallback e servir dado de uma semana como se fosse de agora.
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

const HORA = 60 * 60 * 1000;

let h, cookie;
const fetchOriginal = global.fetch;
const nowOriginal = Date.now;

// Payload mínimo no formato do Open-Meteo: o que a rota devolve é `json.daily`.
const corpo = (t = '2026-12-01') => ({
  daily: { time: [t], weathercode: [1], temperature_2m_max: [28] },
  hourly: { time: [`${t}T06:00`], temperature_2m: [19] },
});

let chamadas = 0;
function stubFetch(modo) {
  global.fetch = async () => {
    chamadas++;
    if (modo === 'rede') throw new Error('getaddrinfo ENOTFOUND');
    if (modo === '503') {
      return { ok: false, status: 503, json: async () => ({ error: true }) };
    }
    return { ok: true, status: 200, json: async () => corpo() };
  };
}
const avancar = (ms) => { const base = nowOriginal(); Date.now = () => base + ms; };

test.before(() => { h = buildTestApp(); cookie = h.authCookie(); });
test.after(() => { global.fetch = fetchOriginal; Date.now = nowOriginal; cleanup(h); });
test.afterEach(() => { Date.now = nowOriginal; });

const get = (url) => h.app.inject({ method: 'GET', url, headers: { cookie } });

// Cada teste usa um ponto PRÓPRIO: a chave do `_cache` é a URL, e o módulo é
// singleton no processo — sem isso um teste herdaria o cache do anterior.
const ponto = (lat, extra = '') => `/api/weather/point?lat=${lat}&lon=-46.63${extra}`;

test('401 sem autenticação nas duas rotas (webroot é público — BUG-072)', async () => {
  for (const url of ['/api/weather/forecast', '/api/weather/point?lat=-23.5&lon=-46.6']) {
    const r = await h.app.inject({ method: 'GET', url });
    assert.equal(r.statusCode, 401, url);
  }
});

test('/point valida lat/lon e date ANTES de bater no upstream (BUG-018)', async () => {
  stubFetch('200'); chamadas = 0;
  assert.equal((await get('/api/weather/point?lon=-46.6')).statusCode, 400, 'lat ausente');
  assert.equal((await get('/api/weather/point?lat=99&lon=-46.6')).statusCode, 400, 'lat fora do intervalo');
  assert.equal((await get(ponto(-1.11, '&date=01-12-2026'))).statusCode, 400, 'date em formato errado');
  assert.equal(chamadas, 0, 'nenhuma das validações pode custar uma chamada ao upstream');
});

test('200 do upstream responde e fica cacheado', async () => {
  stubFetch('200'); chamadas = 0;
  const r = await get(ponto(-2.22));
  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.json().time, ['2026-12-01']);
  assert.equal(r.json()._stale, undefined, 'dado fresco não é marcado como velho');
  assert.ok(Date.parse(r.json()._fetchedAt), '`_fetchedAt` vai em TODA resposta, fresca inclusive');
  assert.equal(chamadas, 1);
});

test('TTL de 1h: dentro da janela não toca no upstream', async () => {
  stubFetch('200'); chamadas = 0;
  await get(ponto(-3.33));
  assert.equal(chamadas, 1);

  avancar(59 * 60 * 1000);          // 59 min — ainda dentro
  stubFetch('503');                  // se bater no upstream, falha
  const r = await get(ponto(-3.33));
  assert.equal(r.statusCode, 200, 'serviu do cache');
  assert.equal(r.json()._stale, undefined, 'dentro do TTL não é stale');
  assert.equal(chamadas, 1, 'o upstream NÃO foi chamado de novo em 59 min');
});

// O CORAÇÃO da correção: num acerto de cache, `_fetchedAt` tem de ser o da
// BUSCA, não o de agora. Enquanto a faixa de Passeios usava a hora em que o
// CLIENTE buscou, um F5 aos 59 min dizia "atualizado agora" sobre uma previsão
// de quase uma hora. Se alguém trocar isto por `new Date()` no caminho de
// cache, o bug volta inteiro e só este teste percebe.
test('acerto de cache devolve o `_fetchedAt` ORIGINAL, não o relógio de agora', async () => {
  stubFetch('200'); chamadas = 0;
  const primeira = (await get(ponto(-3.34))).json()._fetchedAt;
  assert.ok(Date.parse(primeira));

  avancar(45 * 60 * 1000);
  const segunda = (await get(ponto(-3.34))).json()._fetchedAt;
  assert.equal(chamadas, 1, 'veio do cache, como o teste anterior garante');
  assert.equal(segunda, primeira, 'a hora é do DADO, não da request');
  assert.ok(Date.now() - Date.parse(segunda) >= 45 * 60 * 1000,
    'e ela deixa o cliente calcular uma idade de 45 min');
});

test('503 com cache velho → 200 marcado como stale, com idade coerente', async () => {
  stubFetch('200');
  await get(ponto(-4.44));

  avancar(3 * HORA);                 // passou do TTL, dentro do teto de 24h
  stubFetch('503');
  const r = await get(ponto(-4.44));
  assert.equal(r.statusCode, 200, 'previsão de 3h atrás vale muito mais que um 502');
  const b = r.json();
  assert.deepEqual(b.time, ['2026-12-01'], 'o dado veio inteiro');
  assert.equal(b._stale, true);
  const idade = Date.now() - Date.parse(b._fetchedAt);
  assert.ok(Math.abs(idade - 3 * HORA) < 60_000, `idade coerente, deu ${idade}ms`);
});

test('falha de TRANSPORTE cai no mesmo fallback do 5xx', async () => {
  // DNS/TCP/timeout não produzem `resp`, então antes escapavam do tratamento
  // de upstream e viravam 502 mesmo havendo cache.
  stubFetch('200');
  await get(ponto(-5.55));
  avancar(2 * HORA);
  stubFetch('rede');
  const r = await get(ponto(-5.55));
  assert.equal(r.statusCode, 200);
  assert.equal(r.json()._stale, true);
});

test('TETO: além de 24h volta o 502 — velho demais não é melhor que nada', async () => {
  stubFetch('200');
  await get(ponto(-6.66));
  avancar(25 * HORA);
  stubFetch('503');
  const r = await get(ponto(-6.66));
  assert.equal(r.statusCode, 502);
  assert.equal(r.json().error, 'Previsão indisponível');
});

test('503 SEM cache nenhum → 502 (comportamento de sempre, preservado)', async () => {
  stubFetch('503');
  const r = await get(ponto(-7.77));
  assert.equal(r.statusCode, 502);
});

test('/point?date= com stale: o dia vem inteiro e sem chave undefined', async () => {
  // A armadilha: o dia é montado com `Object.keys(daily)` indexando arrays.
  // Se as marcas (`_stale`, `_fetchedAt`) entrassem em `daily` ANTES desse
  // laço, viraria `_stale = undefined[idx]` e quebraria. Com o `_fetchedAt`
  // indo em toda resposta — não só nas velhas — essa borda passou a ser
  // exercitada em TODA chamada de /point?date=, não só nas de upstream fora.
  stubFetch('200');
  await get(ponto(-8.88, '&date=2026-12-01'));
  avancar(2 * HORA);
  stubFetch('503');
  const r = await get(ponto(-8.88, '&date=2026-12-01'));
  assert.equal(r.statusCode, 200);
  const day = r.json();
  assert.equal(day.time, '2026-12-01', 'escalar, não array — é um dia só');
  assert.equal(day.weathercode, 1);
  assert.equal(day._stale, true);
  assert.ok(Date.parse(day._fetchedAt), 'a marca de hora chegou no dia achatado');
  assert.ok(day.hourly && Array.isArray(day.hourly.time), 'o bloco horário sobreviveu');
  for (const [k, v] of Object.entries(day)) {
    assert.notEqual(v, undefined, `a chave ${k} não pode vir undefined`);
  }
});
