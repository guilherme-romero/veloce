/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/weather (proxy server-side para Open-Meteo)
   Evita problemas de CORS/CSP no cliente ao fazer o fetch pelo servidor.
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');
// A agregação do ar por dia é a MESMA regra que as duas UIs usam para pintar,
// então vive em js/core e chega aqui pelo shim — o mesmo caminho pelo qual o
// digest de push usa o WeatherRating (#203).
const { AirQuality } = require('../utils/core-modules');

const SP_LAT = -23.5505;
const SP_LON = -46.6333;

// Campos diários expandidos para ciclismo (Fase 12.3.2)
const DAILY_FIELDS = [
  'weathercode',
  'temperature_2m_max',
  'temperature_2m_min',
  'apparent_temperature_max',
  'apparent_temperature_min',
  'precipitation_probability_max',
  'precipitation_sum',
  'wind_speed_10m_max',
  'windgusts_10m_max',
  'uv_index_max',
  'sunrise',
  'sunset',
].join(',');

// Campos horários para modal de rota (4 h após saída)
const HOURLY_FIELDS = [
  'temperature_2m',
  'apparent_temperature',
  'precipitation_probability',
  'precipitation',
  'weathercode',
  'wind_speed_10m',
  'windgusts_10m',
  'uv_index',
].join(',');

function buildUrl({ lat, lon, days = 16, includeHourly = false }) {
  let url = `https://api.open-meteo.com/v1/forecast` +
    `?latitude=${lat}&longitude=${lon}` +
    `&daily=${DAILY_FIELDS}` +
    `&timezone=America%2FSao_Paulo&forecast_days=${days}`;
  if (includeHourly) url += `&hourly=${HOURLY_FIELDS}`;
  return url;
}

/* Qualidade do ar (#203) — OUTRO host do Open-Meteo, e de propósito: em
   01/12/2026 o `/v1/forecast` passou horas em 503 enquanto o air-quality
   respondia 200 do mesmo IP. São serviços separados, não caem junto.

   `days = 5` porque é o que o upstream ENTREGA: pedindo 7 a partir de
   07/12/2026, a última hora com dado foi `2026-12-11T21:00` e os dois dias
   seguintes vieram 48 horas de `null`. Pedir mais só traria null.

   Não há bloco `daily` para ar (`daily=european_aqi_max` é rejeitado com
   `Cannot initialize ForecastVariableDaily`), então pedimos `hourly` e
   agregamos em AirQuality.agregarPorDia. */
const AIR_HOURLY_FIELDS = ['european_aqi', 'ozone'].join(',');

function buildAirUrl({ lat, lon, days = 5 }) {
  return `https://air-quality-api.open-meteo.com/v1/air-quality` +
    `?latitude=${lat}&longitude=${lon}` +
    `&hourly=${AIR_HOURLY_FIELDS}` +
    `&timezone=America%2FSao_Paulo&forecast_days=${days}`;
}

// Cache em módulo por URL (lat/lon já arredondados por quem chama), TTL
// 1 HORA — sem isso cada F5/aba nova/reabertura do PWA bate de novo no
// upstream pros MESMOS pontos (São Paulo fixo em /forecast; rotas
// revisitadas em /point).
//
// Era 30 min, metade do útil: o Open-Meteo publica DE HORA EM HORA, então a
// segunda busca da hora trazia exatamente o mesmo payload. Os dois clientes
// já usavam 1h (`js/rides.js:658`, `js/mobile/rides-mobile.js:31`) — o
// servidor era o único fora de passo. Alinhar corta metade das requisições
// ao upstream sem perder nada de frescor.
const CACHE_TTL_MS = 60 * 60 * 1000;
const _cache = new Map();   // url -> { data, ts } — ordem de inserção = ordem de USO (ver poda)

/* Teto DURO por contagem (#363). A poda por idade sozinha não limita nada: ela
   só remove entradas com ≥ STALE_MAX_MS, então basta a mais nova chegar antes de
   a mais velha completar 24h para a varredura não apagar NADA e o Map crescer.
   O comentário antigo prometia "nunca deixa acumular além de ~1 ciclo de TTL" —
   o código usava 24h, não o TTL de 1h.

   Medido em 23/12/2026: o payload de `/point` com `hourly` tem 23,1 KB de JSON e
   custa 51,8 KB de heap V8 já parseado (média sobre 2.000 entradas, com
   --expose-gc). Daí os números que importam:
     - 300 entradas ...... ~15 MB  (este teto)
     - uso normal ........ dezenas de chaves, porque lat/lon vêm arredondados a
                           2 casas (~1 km) — o teto nunca é tocado no uso real
     - pior caso SEM teto, e dentro do próprio rate limit (LIMITE_CLIMA, 20/min),
       com células de 1 km distintas por 24h: 20 × 60 × 24 = 28.800 entradas,
       ~1,42 GB — OOM muito antes de a primeira entrada ficar podável por idade.
   `/point` é a mais abusável das três rotas justamente porque lat/lon vêm do
   cliente: cada par novo é uma chave nova. */
const CACHE_MAX_ENTRADAS = 300;

/* Teto do `stale-if-error`: até 24h devolvemos previsão velha quando o
   upstream cai; além disso, o 502. O número vem do que o dado É — uma
   previsão de 16 DIAS. Algumas horas de idade mudam pouco nela, e muito menos
   do que não mostrar nada; um dia inteiro já é outra conversa.

   Em 01/12/2026 o `/v1/forecast` do Open-Meteo passou horas em
   `503 {"reason":"The service is overloaded"}` — medido como deles e não
   nosso: três outros hosts da plataforma (air-quality, geocoding, archive)
   respondiam 200 do mesmo IP, no mesmo instante. Até ali o proxy jogava fora
   uma previsão de 31 minutos e devolvia 502, trocando dado levemente velho
   por nada. */
const STALE_MAX_MS = 24 * 60 * 60 * 1000;

/* Teto PRÓPRIO do ar (#203). O de 24h acima se justifica pelo que o dado É,
   "uma previsão de 16 DIAS" — algumas horas mudam pouco nela. O ar não tem
   essa defesa: é série HORÁRIA, o que mostramos é o pico de uma janela de 12h,
   e o horizonte todo são ~5 dias. Seis horas ainda descrevem a forma do mesmo
   dia; um dia inteiro de atraso descreve outro dia. */
const STALE_MAX_AR_MS = 6 * 60 * 60 * 1000;

/* Teto do fetch. Antes era um `await fetch(url)` nu, à mercê do default do
   Undici (~300 s de headers timeout): um upstream pendurado travava a faixa de
   clima até o navegador desistir. Com dois hosts upstream desde a #203 a chance
   dobrou, e desistir cedo é seguro justamente porque o `stale-if-error` abaixo
   trata o timeout igual a um 503. */
const FETCH_TIMEOUT_MS = 10 * 1000;

/* Teto do CORPO (#236). O `AbortSignal.timeout` acima limita o TEMPO, não o
   tamanho: um upstream com defeito (ou comprometido) poderia devolver um corpo
   enorme e o `JSON.parse` aconteceria inteiro, em memória, no event loop,
   antes de qualquer validação nossa.

   ⚠️ O caminho que a #236 propunha — conferir `content-length` — NÃO
   funcionaria aqui: medido em 10/12/2026, os dois hosts do Open-Meteo
   respondem `Transfer-Encoding: chunked` e **não mandam `content-length`**.
   A única checagem que de fato dispara é contar os bytes ao LER.

   2 MB com ~85× de folga sobre o pior caso real, medido no mesmo dia:
   23 KB o `/forecast` de 16 dias com o bloco `hourly` (o maior que pedimos) e
   3,6 KB o `air-quality` de 5 dias. Folga larga de propósito — isto é teto de
   sanidade contra corpo absurdo, não controle de tamanho esperado. */
const BODY_MAX_BYTES = 2 * 1024 * 1024;

/* Lê o corpo contando bytes e desiste acima do teto, em vez de `resp.json()`.
   Cancelar o reader fecha o socket: o resto do corpo nem chega. */
async function _jsonComTeto(resp) {
  if (!resp.body) throw new Error('open-meteo respondeu sem corpo');
  const reader = resp.body.getReader();
  const pedacos = [];
  let bytes = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    bytes += value.byteLength;
    if (bytes > BODY_MAX_BYTES) {
      await reader.cancel();
      throw new Error(`corpo do open-meteo passou de ${BODY_MAX_BYTES} bytes`);
    }
    pedacos.push(value);
  }
  return JSON.parse(Buffer.concat(pedacos).toString('utf8'));
}

/* Rate limit das TRÊS rotas de clima (#237). Não é o limite global por
   esquecimento: é opt-in explícito, igual ao das vizinhas caras, e o número é
   o mesmo de `push.js` porque o perfil é o mesmo — uma chamada por ação do
   usuário (abrir Passeios, abrir o modal de uma rota), nunca em rajada.

   O cache em módulo de 1 h faz o upstream ser tocado no máximo uma vez por
   hora por ponto, então o custo de abuso recai sobre NÓS, não sobre o
   Open-Meteo: CPU de servir JSON e, na `/air-quality`, a agregação por dia,
   que roda a cada request. `/point` é a mais abusável das três, porque
   lat/lon vêm do cliente e cada par novo é uma entrada de cache e uma ida ao
   upstream. */
const LIMITE_CLIMA = { config: { rateLimit: { max: 20, timeWindow: '1 minute' } } };

/* Lança só quando NÃO há nada utilizável — o caller decide o status. Evita o
   antipadrão de escrever no reply dentro de um helper (BUG-011).
   @param {number} [opts.staleMaxMs] — teto do stale-if-error desta chamada.
   @returns {{data: Object, fetchedAt: string, stale: boolean}} */
async function fetchOpenMeteo(url, { staleMaxMs = STALE_MAX_MS } = {}) {
  const hit = _cache.get(url);
  if (hit && (Date.now() - hit.ts) < CACHE_TTL_MS) {
    /* Promove a entrada para o fim do Map: é o que faz a poda por contagem
       descartar o MENOS USADO em vez do mais antigo por inserção. Sem isto, um
       ponto consultado toda hora seria despejado por uma rajada de coordenadas
       novas. `ts` NÃO é tocado — ele é a idade do DADO, de que dependem o TTL e
       o teto do stale-if-error; mexer nele daria previsão velha como fresca. */
    _cache.delete(url);
    _cache.set(url, hit);
    return { data: hit.data, fetchedAt: new Date(hit.ts).toISOString(), stale: false };
  }
  /* UM try para as TRÊS formas de o upstream falhar — transporte, status e
     corpo —, porque as três têm o mesmo tratamento: o `stale-if-error`.

     ⚠️ O `resp.json()` tem de estar AQUI DENTRO. O `AbortSignal.timeout`
     aborta a operação inteira, leitura do corpo inclusive: com headers em 3 s
     e o corpo pendurado, o sinal dispara aos 10 s e o `json()` rejeita. Com
     ele fora do try a exceção passava POR CIMA do `_staleOuLanca` e virava
     502 mesmo havendo cache de 30 min — exatamente a troca de "dado levemente
     velho por nada" que o teto de 24h existe para impedir. De quebra, cobre o
     corpo não-JSON de um upstream degradado atrás de proxy. */
  let data;
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
    if (!resp.ok) {
      const err = new Error(`open-meteo respondeu ${resp.status}`);
      err.upstreamStatus = resp.status;
      throw err;
    }
    data = await _jsonComTeto(resp);
  } catch (e) {
    // Falha de transporte (DNS, TCP, timeout) é tão "upstream fora" quanto um
    // 5xx, e antes desta mudança escapava sem passar pelo fallback.
    return _staleOuLanca(url, e, staleMaxMs);
  }
  const ts = Date.now();
  _cache.set(url, { data, ts });
  // TTL só bloqueia leitura stale, não remove — sem isto o Map só cresce
  // (processo de vida longa, o scheduler roda no mesmo processo). Poda
  // oportunista no escrever, não a cada leitura: é barato e o teto de contagem
  // abaixo é quem garante o limite.
  // ⚠️ Esta frase terminava em "nunca deixa acumular além de ~1 ciclo de TTL de
  // entradas mortas" — falsa, e era o enunciado da #363: a poda por idade usa
  // 24h (STALE_MAX_MS), não o TTL de 1h, então num crescimento rápido ela não
  // remove NADA. A v2.12.102 consertou o código e documentou a mentira no topo
  // do arquivo, mas deixou a frase original aqui, 137 linhas depois — duas
  // afirmações contraditórias no mesmo arquivo, e a falsa era a que estava no
  // ponto do código. Corrigida na v2.12.108.
  if (_cache.size > CACHE_MAX_ENTRADAS) {
    for (const [k, v] of _cache) {
      // A poda por IDADE respeita o TETO do stale, não o TTL: apagar aos 30 min
      // destruiria justamente o que o `stale-if-error` serve numa queda. Usa o
      // teto MAIOR dos dois: podar pelo do ar (6h) jogaria fora previsão que
      // ainda serviria por 18h.
      if (Date.now() - v.ts >= STALE_MAX_MS) _cache.delete(k);
    }
    /* E então o teto DURO: idade não basta como critério (#363), porque num
       crescimento rápido nenhuma entrada chega aos 24h. Aqui a remoção é
       incondicional, do menos usado para o mais usado — a ordem do iterador do
       Map, que o `delete`+`set` da leitura mantém como ordem de uso.
       ⚠️ Isto PODE descartar uma entrada que ainda serviria de stale numa queda
       do upstream. É a troca aceita: perder o fallback de um ponto pouco usado
       custa um 502 naquele ponto; não ter teto custa o processo inteiro. */
    for (const k of _cache.keys()) {
      if (_cache.size <= CACHE_MAX_ENTRADAS) break;
      _cache.delete(k);
    }
  }
  return { data, fetchedAt: new Date(ts).toISOString(), stale: false };
}

/* Fallback do upstream fora: devolve o cache velho se ele existir e ainda
   estiver dentro do teto; senão relança, e aí o caller responde 502. */
function _staleOuLanca(url, err, staleMaxMs = STALE_MAX_MS) {
  const hit = _cache.get(url);
  if (hit) {
    if ((Date.now() - hit.ts) < staleMaxMs) {
      return { data: hit.data, fetchedAt: new Date(hit.ts).toISOString(), stale: true };
    }
  }
  throw err;
}

/* Anexa ao payload QUANDO o dado foi buscado no Open-Meteo. As chaves levam `_`
   porque convivem com as colunas do Open-Meteo dentro do mesmo objeto.

   `_fetchedAt` é um instante ABSOLUTO e vai em toda resposta, inclusive na
   fresca — e as duas coisas são de propósito:

   - Sem ele, o cliente só tinha a hora em que ELE buscou, que é a hora do F5 e
     não a do dado: com o cache de 1h aqui, a faixa de Passeios dizia
     "atualizado agora" sobre uma previsão de até 59 min.
   - Absoluto, e não um `_ageMs` relativo, porque esta resposta pode ficar
     guardada no DATA_CACHE do service worker. Uma idade congelada no corpo
     mentiria para sempre ("há 2h" três dias depois); um ISO continua certo,
     porque quem pinta calcula `Date.now() - _fetchedAt` na hora.

   `_stale` segue entrando só quando o upstream está fora — silêncio = saudável. */
function comIdade(payload, { fetchedAt, stale }) {
  return stale
    ? { ...payload, _fetchedAt: fetchedAt, _stale: true }
    : { ...payload, _fetchedAt: fetchedAt };
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  // ── GET /api/weather/forecast — São Paulo (Passeios) ──────────────────
  fastify.get('/api/weather/forecast', LIMITE_CLIMA, async (req, reply) => {
    try {
      const { data, ...meta } = await fetchOpenMeteo(buildUrl({ lat: SP_LAT, lon: SP_LON }));
      return comIdade(data.daily, meta);
    } catch (err) {
      req.log.warn({ err }, 'weather proxy falhou');
      return reply.code(502).send({ error: 'Previsão indisponível' });
    }
  });

  /* ── GET /api/weather/air-quality — qualidade do ar de SP (#203) ──────
     Devolve NÚMEROS, não julgamento: arrays paralelos no mesmo formato do
     `daily` do /forecast, e quem classifica é js/core/air-quality.js no
     cliente — a mesma divisão que o clima já tem com o WeatherRating.

     O path PRECISA começar com `/api/weather/`: é o prefixo ao qual
     service-worker.js restringe o fallback ao DATA_CACHE em 5xx, e assim o ar
     herda a terceira camada de resiliência de graça. */
  fastify.get('/api/weather/air-quality', LIMITE_CLIMA, async (req, reply) => {
    try {
      const { data, ...meta } = await fetchOpenMeteo(
        buildAirUrl({ lat: SP_LAT, lon: SP_LON }),
        { staleMaxMs: STALE_MAX_AR_MS },
      );
      return comIdade(AirQuality.agregarPorDia(data.hourly), meta);
    } catch (err) {
      req.log.warn({ err }, 'weather air-quality falhou');
      return reply.code(502).send({ error: 'Qualidade do ar indisponível' });
    }
  });

  // ── GET /api/weather/point — coordenadas dinâmicas (Rotas GPX) ────────
  // Query: lat=, lon=, date=YYYY-MM-DD (opcional, retorna o dia específico)
  fastify.get('/api/weather/point', LIMITE_CLIMA, async (req, reply) => {
    let lat = parseFloat(req.query?.lat);
    let lon = parseFloat(req.query?.lon);
    if (!isFinite(lat) || !isFinite(lon)) {
      return reply.code(400).send({ error: 'lat/lon obrigatorios' });
    }
    if (Math.abs(lat) > 90 || Math.abs(lon) > 180) {
      return reply.code(400).send({ error: 'lat/lon fora do intervalo' });
    }
    // Arredonda a ~1km (2 casas) só para a chave de cache/URL upstream — a
    // previsão do tempo não varia nessa escala, e isso faz pontos próximos
    // da mesma rota reaproveitarem o cache em vez de gerar uma entrada cada.
    lat = Math.round(lat * 100) / 100;
    lon = Math.round(lon * 100) / 100;
    // Valida formato da data antes de bater no upstream (BUG-018)
    const rawDate = req.query?.date ? String(req.query.date).slice(0, 10) : null;
    if (rawDate && !ISO_DATE_RE.test(rawDate)) {
      return reply.code(400).send({ error: 'date deve estar em YYYY-MM-DD' });
    }
    try {
      const { data: json, ...meta } = await fetchOpenMeteo(buildUrl({ lat, lon, includeHourly: !!rawDate }));
      const daily = json.daily;

      if (rawDate) {
        const idx = daily.time.indexOf(rawDate);
        if (idx < 0) {
          return reply.code(404).send({ error: 'Data fora do range de 16 dias' });
        }
        const day = {};
        for (const key of Object.keys(daily)) {
          day[key] = daily[key][idx];
        }
        // Agrega dados horários do dia solicitado
        if (json.hourly && json.hourly.time) {
          const prefix = rawDate + 'T';
          const hourly = {};
          for (const key of Object.keys(json.hourly)) {
            if (key === 'time') continue;
            hourly[key] = [];
          }
          const hours = [];
          json.hourly.time.forEach((t, i) => {
            if (!t.startsWith(prefix)) return;
            hours.push(t.slice(11, 16)); // "HH:MM"
            for (const key of Object.keys(hourly)) {
              hourly[key].push(json.hourly[key][i]);
            }
          });
          day.hourly = { time: hours, ...hourly };
        }
        // comIdade vai no `day` PRONTO, nunca no `daily` antes do laço acima:
        // ali o `for (const key of Object.keys(daily))` faria `_stale[idx]`.
        return comIdade(day, meta);
      }

      return comIdade(daily, meta);
    } catch (err) {
      req.log.warn({ err }, 'weather point falhou');
      return reply.code(502).send({ error: 'Previsão indisponível' });
    }
  });
}

module.exports = routes;

// Previsão diária de São Paulo (mesmo payload de GET /api/weather/forecast),
// para reuso server-side sem passar por HTTP — ex.: o digest de push (#3 F2).
// Reaproveita o cache de 1 h do proxy. Anexado à função exportada: o
// fastify.register só chama `routes`, ignora propriedades extras.
module.exports.getSpForecastDaily = async function getSpForecastDaily() {
  // Recebe o stale de propósito: no digest das 18h, um veredito de clima de
  // algumas horas atrás é melhor que push sem veredito nenhum.
  const { data } = await fetchOpenMeteo(buildUrl({ lat: SP_LAT, lon: SP_LON }));
  return data.daily;
};
