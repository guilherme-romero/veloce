/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/calendar (sincronização dos passeios com o Google Calendar)
   GET  /api/calendar/status   diagnóstico: fila, último sucesso, conta da SA
   POST /api/calendar/resync   reenfileira os passeios futuros (ida)
   POST /api/calendar/pull     lê agora o que mudou no Google (volta, #240)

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
const inbox = require('../services/calendar-inbox');

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  // `inbox` entra como sub-objeto, e não achatado: a ida e a volta têm
  // toggles e modos de falha independentes, e misturar os dois num mapa só
  // faria "parou de sincronizar" virar uma frase ambígua na tela.
  fastify.get('/api/calendar/status', async () => ({
    ...outbox.status(fastify.db),
    inbox: inbox.status(fastify.db),
  }));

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

  /* Puxa AGORA o que mudou no Google (#240 fatia 1).
     O caminho normal é o slot do scheduler, de até 30 min — a assimetria
     aceita no refino. Esta rota existe para quem acabou de criar o evento e
     não quer esperar, e para diagnosticar: ela devolve os contadores da
     passada, não um "ok" vazio.

     Rate limit mais apertado que o do resync: cada chamada é uma ida ao
     Google, e marretar o botão queimaria quota de graça. */
  fastify.post('/api/calendar/pull', {
    config: { rateLimit: { max: 3, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    if (!inbox.habilitado(fastify.db)) {
      return reply.code(503).send({ error: 'Importacao do Google Calendar nao configurada ou desligada' });
    }
    // ⚠️ DRENA ANTES DE LER, a mesma ordem do slot do scheduler. Invertida,
    // uma drenagem em voo poderia estar no `await upsertEvent` com o estado
    // ANTIGO do passeio enquanto o pull aplica a edição do Google — e o
    // calendário voltaria ao que era, revertendo a edição que acabou de
    // entrar. O `drenar` tem single-flight, então isto espera a passada em
    // voo em vez de competir com ela.
    try { await outbox.drenar(fastify.db, req.log); }
    catch (e) { req.log.warn({ err: e }, '[calendar] drenagem antes do pull falhou'); }

    /* Dois interruptores de UMA chamada só, nunca estado persistido (#248):
       - `confirmarExclusoes` libera o teto de exclusão desta passada. É a
         saída da quarentena sem precisar de tela nova — o inbox roda no
         scheduler, sem ninguém olhando, então a confirmação não pode ser
         pré-requisito do caminho normal.
       - `full` descarta o cursor e relê tudo. Era um UPDATE à mão no banco
         de produção até aqui.
       ⚠️ Vir de JSON significa que `"true"` (string) chega como string: a
       coerção é explícita, senão qualquer valor truthy liberaria o teto. */
    const body = req.body || {};
    const r = await inbox.puxar(fastify.db, req.log, {
      confirmarExclusoes: body.confirmarExclusoes === true,
      full: body.full === true,
    });
    return { ok: !r.erro, ...r };
  });
}

module.exports = routes;
