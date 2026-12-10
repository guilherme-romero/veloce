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

/* Payload do air-quality: outro host, outro formato — só `hourly`, porque a
   API NÃO tem bloco `daily` para ar. Duas horas dentro da janela de luz e uma
   fora, para o teste provar que a agregação é o pico das horas de luz. */
const corpoAr = (dia = '2026-12-01') => ({
  hourly: {
    time: [`${dia}T03:00`, `${dia}T12:00`, `${dia}T15:00`],
    european_aqi: [90, 33, 45],
    ozone: [300, 80, 110],
  },
});

let chamadas = 0;

/* ⚠️ O dublê devolve `Response` DE VERDADE, não `{ ok, status, json() }`.
   Desde o teto de corpo da #236 a rota não chama `resp.json()`: ela LÊ
   `resp.body` contando bytes. Um dublê sem `body` passaria por cima justamente
   do código novo — e os dois hosts do Open-Meteo respondem `chunked`, então o
   stream é o que a rota encontra na vida real. */
const resposta = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

function stubFetch(modo) {
  // O stub olha a URL porque desde a #203 há DOIS hosts upstream com formatos
  // de resposta diferentes — devolver o `daily` do forecast para o air-quality
  // faria a agregação receber undefined e passar por acidente.
  global.fetch = async (url) => {
    chamadas++;
    if (modo === 'rede') throw new Error('getaddrinfo ENOTFOUND');
    if (modo === '503') return resposta({ error: true }, 503);
    const ar = String(url).includes('air-quality');
    return resposta(ar ? corpoAr() : corpo());
  };
}

/* Corpo sem fim, em pedaços de 64 KB, contando quantos foram PEDIDOS: é assim
   que o teste do teto prova que a rota desiste em vez de baixar tudo. */
const PEDACO = 64 * 1024;
let pedacosPedidos = 0;
function stubFetchCorpoGigante() {
  pedacosPedidos = 0;
  global.fetch = async () => {
    chamadas++;
    const stream = new ReadableStream({
      pull(controller) {
        pedacosPedidos++;
        controller.enqueue(new Uint8Array(PEDACO));
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/json' } });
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

test('401 sem autenticação nas três rotas (webroot é público — BUG-072)', async () => {
  for (const url of ['/api/weather/forecast', '/api/weather/point?lat=-23.5&lon=-46.6',
                     '/api/weather/air-quality']) {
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

/* ── #236 — teto do CORPO ─────────────────────────────────────────────
   O `AbortSignal.timeout` limita o tempo; nada limitava o tamanho. Um corpo
   absurdo seria parseado inteiro, em memória, no event loop.

   ⚠️ `content-length` NÃO serve de checagem: medido em 10/12/2026, os dois
   hosts do Open-Meteo respondem `Transfer-Encoding: chunked` e não mandam o
   header. Daí o teto ser aplicado ao LER. */

test('corpo acima do teto é recusado, e sem cache nenhum isso é 502', async () => {
  stubFetchCorpoGigante();
  const r = await get(ponto(-9.11));
  assert.equal(r.statusCode, 502, 'corpo absurdo não vira 200');
  assert.equal(r.json().error, 'Previsão indisponível');
  // 2 MB / 64 KB = 32 pedaços + o que estoura o teto. O número exato é do
  // enfileiramento interno do stream; o que importa é a ORDEM DE GRANDEZA:
  // desistimos em dezenas de pedaços em vez de baixar o corpo sem fim.
  assert.ok(pedacosPedidos < 100, `desistiu cedo (pediu ${pedacosPedidos} pedaços)`);
});

test('corpo acima do teto cai no stale-if-error, como um 5xx', async () => {
  // O ponto da #236 que mais importa: a exceção do teto tem de nascer DENTRO
  // do try que chama `_staleOuLanca`. Fora dele, um upstream com defeito
  // apagaria uma previsão boa de 2h — a mesma troca de "dado levemente velho
  // por nada" que o teto de 24h existe para impedir.
  stubFetch('200');
  await get(ponto(-9.22));
  avancar(2 * HORA);
  stubFetchCorpoGigante();
  const r = await get(ponto(-9.22));
  assert.equal(r.statusCode, 200, 'a previsão de 2h atrás sobrevive ao upstream com defeito');
  assert.equal(r.json()._stale, true);
  assert.deepEqual(r.json().time, ['2026-12-01']);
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

/* ── #203 — /api/weather/air-quality ──────────────────────────────────
   ⚠️ Estes casos dividem UMA chave de cache. O `/point` dá a cada teste uma
   lat própria (ver o comentário lá em cima), mas a rota do ar não tem
   parâmetro nenhum — São Paulo é fixo —, então a URL é sempre a mesma e o
   `_cache` é singleton no processo. Cada caso aqui avança o relógio para além
   do TTL de 1h antes de medir, e por isso a ORDEM importa: eles leem o estado
   que o anterior deixou, de propósito. */

test('/air-quality agrega o hourly no PICO das horas de luz, em arrays paralelos', async () => {
  stubFetch('200'); chamadas = 0;
  const r = await get('/api/weather/air-quality');
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.deepEqual(b.time, ['2026-12-01'], 'um valor por DIA, não as 3 horas cruas');
  assert.deepEqual(b.eaqi, [45], 'o 90 das 03h está fora da janela de luz');
  assert.deepEqual(b.ozone, [110]);
  assert.deepEqual(b.ozoneHora, ['15:00'], 'a hora do pico vem junto');
  assert.equal(b._stale, undefined);
  assert.ok(Date.parse(b._fetchedAt), '`_fetchedAt` é obrigatório: a resposta vai pro DATA_CACHE do SW');
  assert.equal(chamadas, 1);
});

test('/air-quality pede o OUTRO host do Open-Meteo, com o fuso de SP', async () => {
  let visto = null;
  global.fetch = async (url) => { visto = String(url); return { ok: true, status: 200, json: async () => corpoAr() }; };
  avancar(2 * HORA);                 // fura o TTL para forçar ida ao upstream
  await get('/api/weather/air-quality');
  assert.match(visto, /^https:\/\/air-quality-api\.open-meteo\.com\/v1\/air-quality\?/);
  assert.match(visto, /hourly=european_aqi%2Cozone|hourly=european_aqi,ozone/);
  assert.match(visto, /timezone=America%2FSao_Paulo/);
  assert.match(visto, /forecast_days=5/, 'o horizonte do ar são ~5 dias; pedir mais só traz null');
});

test('/air-quality respeita o TTL de 1h do proxy', async () => {
  stubFetch('200');
  avancar(4 * HORA);                 // fura o TTL
  await get('/api/weather/air-quality');
  const antes = chamadas;

  avancar(4 * HORA + 59 * 60 * 1000);  // +59 min do fetch acima
  stubFetch('503');                     // se bater no upstream, o 503 denuncia
  const r = await get('/api/weather/air-quality');
  assert.equal(r.statusCode, 200, 'serviu do cache');
  assert.equal(chamadas, antes, 'o upstream NÃO foi chamado de novo em 59 min');
});

test('503 com cache de 3h → 200 stale: dentro do teto de 6h do ar', async () => {
  stubFetch('200');
  avancar(10 * HORA);
  await get('/api/weather/air-quality');

  avancar(13 * HORA);                // 3h depois do fetch acima
  stubFetch('503');
  const r = await get('/api/weather/air-quality');
  assert.equal(r.statusCode, 200);
  const b = r.json();
  assert.equal(b._stale, true);
  assert.deepEqual(b.eaqi, [45], 'o dado agregado veio inteiro do cache');
});

/* A ÚNICA borda que distingue o ar da previsão, e a razão de o teto ser
   parametrizável: 7h de atraso ainda serviria uma previsão de 16 dias (teto de
   24h) e NÃO serve uma série horária cujo recorte é o pico de uma janela de
   12h. Se alguém "simplificar" o `staleMaxMs` de volta para a constante única,
   é este teste que cai. */
test('TETO do ar: além de 6h volta o 502, mesmo com a previsão ainda valendo', async () => {
  stubFetch('200');
  avancar(30 * HORA);
  await get('/api/weather/air-quality');

  avancar(37 * HORA);                // 7h depois: passou de 6h, longe das 24h
  stubFetch('503');
  const r = await get('/api/weather/air-quality');
  assert.equal(r.statusCode, 502);
  assert.equal(r.json().error, 'Qualidade do ar indisponível');
});

test('dia inteiro sem dado não entra na resposta — é o "sem previsão" da UI', async () => {
  global.fetch = async () => resposta({ hourly: {
    time: ['2026-12-05T12:00', '2026-12-06T12:00'],
    european_aqi: [40, null],
    ozone: [90, null],
  } });
  avancar(50 * HORA);                // fura o TTL
  const b = (await get('/api/weather/air-quality')).json();
  assert.deepEqual(b.time, ['2026-12-05'], 'o dia de null fica FORA do mapa');
  assert.equal(b.eaqi.length, 1);
});

test('timeout de fetch cai no mesmo fallback do 5xx, não vira 502 com cache bom', async () => {
  // AbortSignal.timeout rejeita com AbortError, que é falha de TRANSPORTE —
  // tem de passar pelo stale-if-error como um ENOTFOUND, senão o teto de 10s
  // trocaria dado de 2h por nada.
  stubFetch('200');
  avancar(60 * HORA);
  await get('/api/weather/air-quality');

  avancar(62 * HORA);                // 2h depois, dentro do teto do ar
  global.fetch = async () => { const e = new Error('The operation was aborted'); e.name = 'AbortError'; throw e; };
  const r = await get('/api/weather/air-quality');
  assert.equal(r.statusCode, 200);
  assert.equal(r.json()._stale, true);
});

/* Achado da revisão de segurança do #203, e regressão que o teto de fetch
   introduziu: o `AbortSignal.timeout` aborta a operação INTEIRA, leitura do
   corpo inclusive. Headers em 3 s + corpo pendurado = `resp.json()` rejeitando
   aos 10 s. Enquanto o `json()` estava fora do `try`, essa exceção passava por
   cima do `_staleOuLanca` e virava 502 com cache bom na mão. Vale para as duas
   rotas, então mede no /point, que tem chave própria por lat. */
test('corpo que rejeita (abort no meio do stream) cai no stale, não no 502', async () => {
  stubFetch('200');
  await get(ponto(-9.99));

  avancar(2 * HORA);                 // dentro do teto de 24h do /forecast
  // Com o leitor da #236 o abort acontece ONDE acontece na vida real: no meio
  // do stream, depois de um pedaco ja' lido.
  global.fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      const e = new Error('The operation was aborted'); e.name = 'AbortError';
      controller.error(e);
    },
  }), { status: 200 });
  const r = await get(ponto(-9.99));
  assert.equal(r.statusCode, 200, 'previsão de 2h vale mais que um 502');
  assert.equal(r.json()._stale, true);
});

test('corpo não-JSON de upstream degradado também cai no stale', async () => {
  // 200 com HTML de erro de um proxy no caminho: `json()` lança SyntaxError.
  stubFetch('200');
  await get(ponto(-10.1));
  avancar(70 * HORA);                // relógio já está adiantado; +2h do fetch
  stubFetch('200');
  await get(ponto(-10.1));

  avancar(72 * HORA);
  global.fetch = async () => new Response('<html>502 Bad Gateway</html>', { status: 200 });
  const r = await get(ponto(-10.1));
  assert.equal(r.statusCode, 200);
  assert.equal(r.json()._stale, true);
});

/* ── #237 — as três rotas de clima têm teto de requisições ────────────
   O rate-limit do app é `global: false` (ver `server/index.js`): rota que não
   declara `config.rateLimit` fica SEM teto nenhum — não herda um limite
   global, como a #237 supunha. Era o caso das três rotas de clima.

   ⚠️ Este caso vai no FIM do arquivo de propósito: ele enche o balde da
   `/forecast`, e o balde é por processo. O laço não crava quantas chamadas
   faltam para estourar (os casos acima já gastaram algumas), só que o teto
   EXISTE e que chamada honesta passa antes dele. */
test('as rotas de clima declaram rate limit — chega a 429 em vez de atender sem teto', async () => {
  stubFetch('200');
  let ok = 0, limitado = 0;
  for (let i = 0; i < 40 && !limitado; i++) {
    const r = await get('/api/weather/forecast');
    if (r.statusCode === 429) limitado++;
    else if (r.statusCode === 200) ok++;
  }
  assert.equal(limitado, 1, 'o teto existe');
  assert.ok(ok > 0, 'e as chamadas honestas passaram antes dele');
});
