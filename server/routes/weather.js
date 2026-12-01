/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/weather (proxy server-side para Open-Meteo)
   Evita problemas de CORS/CSP no cliente ao fazer o fetch pelo servidor.
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');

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
const _cache = new Map();   // url -> { data, ts }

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

/* Lança só quando NÃO há nada utilizável — o caller decide o status. Evita o
   antipadrão de escrever no reply dentro de um helper (BUG-011).
   @returns {{data: Object, fetchedAt: string, stale: boolean}} */
async function fetchOpenMeteo(url) {
  const hit = _cache.get(url);
  if (hit && (Date.now() - hit.ts) < CACHE_TTL_MS) {
    return { data: hit.data, fetchedAt: new Date(hit.ts).toISOString(), stale: false };
  }
  let resp;
  try {
    resp = await fetch(url);
  } catch (e) {
    // Falha de transporte (DNS, TCP, timeout) é tão "upstream fora" quanto um
    // 5xx, e antes desta mudança escapava sem passar pelo fallback.
    return _staleOuLanca(url, e);
  }
  if (!resp.ok) {
    const err = new Error(`open-meteo respondeu ${resp.status}`);
    err.upstreamStatus = resp.status;
    return _staleOuLanca(url, err);
  }
  const data = await resp.json();
  const ts = Date.now();
  _cache.set(url, { data, ts });
  // TTL só bloqueia leitura stale, não remove — sem isto o Map só cresce
  // (processo de vida longa, o scheduler roda no mesmo processo). Poda
  // oportunista no escrever, não a cada leitura: barato e nunca deixa
  // acumular além de ~1 ciclo de TTL de entradas mortas.
  if (_cache.size > 200) {
    for (const [k, v] of _cache) {
      // A poda respeita o TETO do stale, não o TTL: apagar aos 30 min
      // destruiria justamente o que o `stale-if-error` serve numa queda.
      if (Date.now() - v.ts >= STALE_MAX_MS) _cache.delete(k);
    }
  }
  return { data, fetchedAt: new Date(ts).toISOString(), stale: false };
}

/* Fallback do upstream fora: devolve o cache velho se ele existir e ainda
   estiver dentro do teto; senão relança, e aí o caller responde 502. */
function _staleOuLanca(url, err) {
  const hit = _cache.get(url);
  if (hit) {
    if ((Date.now() - hit.ts) < STALE_MAX_MS) {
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
  fastify.get('/api/weather/forecast', async (req, reply) => {
    try {
      const { data, ...meta } = await fetchOpenMeteo(buildUrl({ lat: SP_LAT, lon: SP_LON }));
      return comIdade(data.daily, meta);
    } catch (err) {
      req.log.warn({ err }, 'weather proxy falhou');
      return reply.code(502).send({ error: 'Previsão indisponível' });
    }
  });

  // ── GET /api/weather/point — coordenadas dinâmicas (Rotas GPX) ────────
  // Query: lat=, lon=, date=YYYY-MM-DD (opcional, retorna o dia específico)
  fastify.get('/api/weather/point', async (req, reply) => {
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
