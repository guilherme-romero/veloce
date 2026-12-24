'use strict';
/* Teto DURO por contagem no cache do clima (#363).
 *
 * O defeito: `_cache.set(url, …)` sempre insere, e a poda só rodava quando
 * `size > 200` E só removia entradas com ≥ STALE_MAX_MS (24h). Basta a entrada
 * mais nova chegar antes de a mais velha envelhecer para a varredura não apagar
 * NADA — o Map cresce sem limite num processo de vida longa (o scheduler roda no
 * mesmo). O comentário prometia "nunca deixa acumular além de ~1 ciclo de TTL";
 * o código usava 24h, não o TTL de 1h.
 *
 * Números medidos em 23/12/2026: o payload de `/point` com `hourly` tem 23,1 KB
 * de JSON e custa 51,8 KB de heap V8 parseado. No teto de 300 são ~15 MB. Sem
 * teto, e DENTRO do próprio rate limit (20/min × 24h, células de 1 km
 * distintas), 28.800 entradas = ~1,42 GB — OOM antes de a primeira ficar podável.
 *
 * ⚠️ Como o teste passa de 20 requisições sem bater no rate limit: o
 * `keyGenerator` de `server/index.js:107` usa `cf-connecting-ip` quando é um IP
 * válido, então cada requisição vai num bucket próprio. Não é truque de teste —
 * é o cenário que torna o crescimento rápido possível na vida real.
 *
 * O cache é privado ao módulo de propósito; o teste o observa pelo ÚNICO sinal
 * externo que existe: se a URL volta ao upstream, ela não estava mais lá.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

const TETO = 300;   // CACHE_MAX_ENTRADAS em server/routes/weather.js

let h, cookie;
const fetchOriginal = global.fetch;

const corpo = () => ({
  daily: { time: ['2026-12-01'], weathercode: [1], temperature_2m_max: [28] },
  hourly: { time: ['2026-12-01T06:00'], temperature_2m: [19] },
});

/** URLs que chegaram ao upstream, na ordem. */
let idas = [];
function stubFetch() {
  idas = [];
  global.fetch = async (url) => {
    idas.push(String(url));
    return new Response(JSON.stringify(corpo()), {
      status: 200, headers: { 'content-type': 'application/json' },
    });
  };
}

test.before(() => { h = buildTestApp(); cookie = h.authCookie(); stubFetch(); });
test.after(() => { global.fetch = fetchOriginal; cleanup(h); });

/* Cada chamada com um IP próprio (bucket de rate limit próprio) e uma latitude
   própria (chave de cache própria). A latitude é derivada do índice e fica
   dentro de [-90, 90], que a rota valida antes de tudo. */
let seq = 0;
function pedir(lat) {
  seq++;
  return h.app.inject({
    method: 'GET',
    url: `/api/weather/point?lat=${lat}&lon=-46.63`,
    headers: { cookie, 'cf-connecting-ip': `10.${(seq >> 16) & 255}.${(seq >> 8) & 255}.${seq & 255}` },
  });
}
/* Latitudes distintas e SEMPRE dentro de [-90, 90], que a rota valida antes de
   tudo: com passo de 0,01 cabem ~17.800 chaves, de sobra para os lotes abaixo.
   (A primeira versão usava passo de 0,5 e estourava o intervalo no índice 340 —
   a rota respondia 400 e o teste media outra coisa.) */
const latDe = (i) => (-89 + i * 0.01).toFixed(2);
/* Compara NÚMERO, não string: a rota arredonda a 2 casas e a URL sai com
   `latitude=-79.5`, sem o zero final do `toFixed(2)`. */
const foiAoUpstream = (lat) => idas.some((u) => {
  const m = String(u).match(/latitude=(-?[\d.]+)/);
  return m && Number(m[1]) === Number(lat);
});

test('a rota responde 200 e a latitude de cada ponto chega ao upstream', async () => {
  const r = await pedir(latDe(1));
  assert.strictEqual(r.statusCode, 200, r.body);
  assert.ok(foiAoUpstream(latDe(1)), `nenhuma ida com essa latitude: ${idas.slice(0, 3)}`);
});

test('passado o teto, a entrada MENOS usada é descartada — e a mais recente fica', async () => {
  stubFetch();
  // Enche além do teto. O ponto 2 é o mais antigo desta leva.
  for (let i = 2; i <= TETO + 20; i++) {
    const r = await pedir(latDe(i));
    assert.strictEqual(r.statusCode, 200, `ponto ${i}: ${r.body}`);
  }
  const idasDoEnchimento = idas.length;

  // O mais recente continua cacheado: pedir de novo não vai ao upstream.
  stubFetch();
  await pedir(latDe(TETO + 20));
  assert.deepStrictEqual(idas, [], 'a entrada recém-inserida não pode ter sido descartada');

  // O mais antigo foi despejado: pedir de novo volta ao upstream.
  stubFetch();
  await pedir(latDe(2));
  assert.ok(foiAoUpstream(latDe(2)),
    'sem teto por contagem, esta entrada ainda estaria no Map — era o defeito da #363');

  assert.ok(idasDoEnchimento > TETO, `o enchimento precisa ter passado do teto: ${idasDoEnchimento}`);
});

test('ler promove: a entrada usada sobrevive à poda, a vizinha não', async () => {
  /* O LRU é o que distingue "descarta o mais antigo por INSERÇÃO" de "descarta o
     menos USADO". Sem a promoção na leitura, um ponto consultado toda hora seria
     despejado por uma rajada de coordenadas novas.

     ⚠️ O lote de reposição precisa ser MENOR que o teto, senão ele expulsa tudo
     e o teste não distingue as duas políticas — foi assim que a primeira versão
     deste caso falhou, com um lote de 300 num teto de 300. Já o lote que ENCHE
     tem de ter o teto inteiro, para que o estado deixado pelos testes anteriores
     (cache compartilhado, módulo singleton) seja integralmente descartado e a
     ordem da fila passe a ser conhecida. */
  const base = 5000;
  const promovido = latDe(base);
  const vizinho = latDe(base + 1);

  // Lote que enche: depois dele o cache contém exatamente estas 300 chaves.
  for (let i = 0; i < TETO; i++) await pedir(latDe(base + i));

  // Lê o primeiro (hit) — vai para o fim da fila, à frente do vizinho.
  stubFetch();
  await pedir(promovido);
  assert.deepStrictEqual(idas, [], 'a leitura tinha de ser servida do cache');

  // Reposição pequena: a poda remove só as mais antigas, e o promovido não está
  // mais entre elas.
  stubFetch();
  for (let i = 0; i < 10; i++) await pedir(latDe(base + TETO + i));

  stubFetch();
  await pedir(promovido);
  assert.deepStrictEqual(idas, [], 'a entrada promovida pela leitura não podia ter sido descartada');

  stubFetch();
  await pedir(vizinho);
  assert.ok(foiAoUpstream(vizinho),
    'a entrada NÃO promovida tinha de ter saído — sem isso a poda é FIFO, não LRU');
});

test('a promoção não rejuvenesce o dado: `_fetchedAt` continua o da busca', async () => {
  /* `ts` é a idade do DADO — dele dependem o TTL de 1h e o teto do
     stale-if-error. Se a promoção tocasse `ts`, previsão velha passaria por
     fresca e o teto de 24h viraria letra morta. */
  const lat = latDe(1500);
  const primeira = await pedir(lat);
  const fetchedAt = primeira.json()._fetchedAt;
  assert.ok(Date.parse(fetchedAt), '`_fetchedAt` vai em toda resposta');

  stubFetch();
  const segunda = await pedir(lat);
  assert.deepStrictEqual(idas, [], 'a segunda tem de vir do cache');
  assert.strictEqual(segunda.json()._fetchedAt, fetchedAt,
    'a promoção mexeu na idade do dado — o stale-if-error passaria a mentir');
});
