/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/calendar (sincronização dos passeios com o Google Calendar)
   GET  /api/calendar/status   diagnóstico: fila, último sucesso, conta da SA
   POST /api/calendar/resync   reenfileira os passeios futuros

   ── Por que existe uma rota de status ──────────────────────────────────
   Porque uma fila que para de andar em silêncio é o erro do #194 outra
   vez: lá o sync de extras do Garmin ficou cinco semanas sem trazer nada
   e nada apareceu em nenhuma tela. Aqui, `pendentes`/`mortos`/`lastOkAt`
   são o que faz a falha falar.

   ── E por que o resync é rota, e não script ────────────────────────────
   Ele é as duas coisas: o backfill dos passeios futuros no deploy E a
   saída manual quando algo deu errado (chave girada, calendário
   descompartilhado, linha marcada como morta). Um script de backfill roda
   uma vez na vida e falha calado nessa única vez; uma rota é reusável e
   tem resposta. Ele só escreve LOCAL — enfileira e deixa a entrega para a
   fila, que já sabe retentar.
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');
const outbox = require('../services/calendar-outbox');

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  fastify.get('/api/calendar/status', async () => outbox.status(fastify.db));

  // Rate limit: o resync varre os passeios futuros e escreve uma linha por
  // passeio. Barato, mas não é para ser marretado.
  fastify.post('/api/calendar/resync', {
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    if (!outbox.habilitado(fastify.db)) {
      // 503 é o mesmo código que /api/push usa quando falta configuração do
      // servidor: não é erro do cliente.
      return reply.code(503).send({ error: 'Google Calendar nao configurado ou desligado' });
    }
    const r = outbox.resync(fastify.db, req.log);
    outbox.agendarDrenagem(fastify.db, req.log);
    return { ok: true, ...r };
  });
}

module.exports = routes;
