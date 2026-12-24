/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/performance-analysis (Fase 4 da evolução IDEIA-1+2, seção
   Desempenho — bloco "Análise de Performance", GLOSSARY.md).

   GET  /api/performance-analysis   lê o cache (nunca chama nenhuma IA)
   POST /api/performance-analysis   gera uma análise nova via Gemini/Groq

   Cache PERSISTENTE (tabela performance_analysis_cache, singleton id=1,
   schema em server/db/schema-training.sql) — diferente do cache em memória
   da calibração (Fase 2): esta análise custou uma chamada paga a uma IA,
   então precisa sobreviver a um restart do processo (deploy). O design
   manda mostrar a última análise cacheada mesmo vencida se a IA falhar
   (ver ADR-0002/GLOSSARY "Análise de Performance") — por isso o POST só
   sobrescreve a linha em caso de SUCESSO; falha nunca apaga o que já tinha.

   Rota fina: toda a lógica (seleção de referência/grupo, prompt, parsing de
   JSON, upsert no cache) mora em server/services/performance-analysis.js —
   reaproveitada também pelo job automático das 6h (server/scheduler.js).
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');
const { lerCache, gerarEArmazenarAnalise } = require('../services/performance-analysis');
const { dataDeTimestampSqlite } = require('../utils/datas');
const V = require('../utils/validar');

const CACHE_VENCIDO_MS = 24 * 60 * 60 * 1000;

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  // ── GET /api/performance-analysis?referenciaId=X ──────────────────────
  fastify.get('/api/performance-analysis', async (req) => {
    const row = lerCache(fastify.db);
    if (!row) return { ok: false };

    const referenciaId = req.query?.referenciaId ? String(req.query.referenciaId) : null;
    return {
      ok: true,
      payload: JSON.parse(row.payload),
      geradoEm: row.gerado_em,
      atualPraReferencia: referenciaId != null && row.atividade_referencia_id === referenciaId,
      // #158: `gerado_em` é UTC sem `Z`, e Date.parse() lê essa forma como hora
      // LOCAL — o cache era marcado como vencido 3h tarde. dataDeTimestampSqlite
      // é o helper que já existia para isso (server/utils/datas.js).
      vencida: (() => {
        const d = dataDeTimestampSqlite(row.gerado_em);
        return d ? (Date.now() - d.getTime()) > CACHE_VENCIDO_MS : true;
      })(),
    };
  });

  // ── POST /api/performance-analysis ────────────────────────────────────
  // Força uma análise nova agora (botão secundário na UI) — o caminho comum
  // é o job automático das 6h (server/scheduler.js), que só chama a IA
  // quando a Atividade de referência muda.
  // Rate limit (#243 A5): dispara a cascata de services/ai-providers.js — ate
  // dezenas de chamadas Gemini/Groq por request (fila completa de candidatos,
  // limitada por tempo desde a #163 — nao mais 4), 8192 tokens de saida cada.
  // Era a unica rota cara sem teto; as vizinhas (weekly-training-plan, report/pdf, avatar,
  // backup/snapshot, calendar/resync) ja declaravam o opt-in. Com cookie
  // vazado, ou um laco acidental no front, isso e' queima de cota e dinheiro.
  fastify.post('/api/performance-analysis', {
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { referenciaId, deltas, grupoResumo } = req.body || {};
    /* FORMA, não só truthiness (#367). `{"referenciaId":1,"deltas":{},
       "grupoResumo":"x"}` passava, e dentro do serviço `deltas.velMediaKmh.join`
       lançava TypeError — a rota então respondia 503 "Análise indisponível" e
       logava "todos os provedores de IA falharam", quando o erro era de ENTRADA
       e deveria ser 400. Pior: `deltas` e `grupoResumo` arbitrários (até 512 KB)
       eram interpolados no PROMPT e gravados no cache. */
    if (!referenciaId
        || !deltas || typeof deltas !== 'object' || Array.isArray(deltas)
        || !grupoResumo || typeof grupoResumo !== 'object' || Array.isArray(grupoResumo)) {
      reply.code(400);
      return { ok: false, error: 'referenciaId, deltas e grupoResumo (objetos) são obrigatórios' };
    }
    // Teto de tamanho: o payload legítimo da tela tem algumas centenas de bytes.
    if (JSON.stringify({ deltas, grupoResumo }).length > 8192) {
      reply.code(413);
      return { ok: false, error: 'payload de análise grande demais' };
    }

    let row;
    try {
      row = await gerarEArmazenarAnalise(fastify.db, { referenciaId, deltas, grupoResumo });
    } catch (err) {
      req.log.warn({ err: err.message, cascata: err.cascata }, 'performance-analysis: todos os provedores de IA falharam');
      const cache = lerCache(fastify.db);
      // 503, não 502 — o Cloudflare na frente do app intercepta qualquer
      // 502/504 de origem e substitui o CORPO por uma página de erro
      // genérica própria, mesmo sendo uma resposta JSON intencional da
      // nossa API (descoberto investigando o mesmo bug no Treino IA).
      reply.code(503);
      return cache
        ? { ok: false, error: 'Análise indisponível no momento', cache: { payload: JSON.parse(cache.payload), geradoEm: cache.gerado_em } }
        : { ok: false, error: 'Análise indisponível no momento' };
    }

    return { ok: true, payload: JSON.parse(row.payload), geradoEm: row.gerado_em };
  });
}

module.exports = routes;
