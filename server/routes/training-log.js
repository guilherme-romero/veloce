/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/training-log
   GET    /api/training-log              lista ordenada por data
   POST   /api/training-log              cria { id, data, tipos[], notas?, payload? }
   PUT    /api/training-log/:id          merge parcial { tipos?, notas?, payload? }
   DELETE /api/training-log/:id          remove
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');
const V = require('../utils/validar');

/* Os três tipos que a UI oferece (`TL_TYPES` em js/training-log.js). Fechado de
   propósito: `tipos` aceitava array de QUALQUER coisa, sem enum nem teto, e o
   texto voltava para o front — o precedente é o BUG-056 (XSS armazenado). */
const TIPOS_VALIDOS = ['bike', 'fisico', 'alongamento'];

function rowToEntry(r) {
  let tipos = [];
  let payload = null;
  try { tipos = JSON.parse(r.tipos); if (!Array.isArray(tipos)) tipos = []; } catch (_) {}
  if (r.payload) { try { payload = JSON.parse(r.payload); } catch (_) {} }
  return {
    id:        r.id,
    data:      r.data,
    tipos,
    notas:     r.notas || '',
    payload,
    createdAt: r.created_at,
  };
}

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  fastify.get('/api/training-log', async () => {
    return fastify.db.prepare('SELECT * FROM training_log ORDER BY data ASC').all().map(rowToEntry);
  });

  fastify.post('/api/training-log', async (req, reply) => {
    const body = req.body || {};
    /* Valida FORMA antes de tocar o banco (#367). `data` aceitava qualquer
       string — enquanto `weights.js` já validava ISO —, e data malformada quebra
       o UNIQUE por data e a ordenação; `notas` objeto lançava TypeError no bind
       e virava 400 genérico no POST e 500 no PUT. */
    const id = V.texto(body.id, 64);
    const data = V.dataISO(body.data);
    if (!id || !data) {
      return reply.code(400).send({ error: 'id e data (YYYY-MM-DD) obrigatorios' });
    }
    const tiposArr = body.tipos === undefined ? [] : V.listaDe(body.tipos, TIPOS_VALIDOS, 3);
    if (tiposArr === null) {
      return reply.code(400).send({ error: `tipos deve conter apenas: ${TIPOS_VALIDOS.join(', ')}` });
    }
    const notas = body.notas === undefined || body.notas === null ? '' : V.texto(body.notas, 2000);
    if (notas === null) return reply.code(400).send({ error: 'notas invalidas (texto, ate 2000 caracteres)' });
    const payloadJson = body.payload && typeof body.payload === 'object' ? JSON.stringify(body.payload) : null;
    try {
      fastify.db
        .prepare('INSERT INTO training_log (id, data, tipos, notas, payload) VALUES (?, ?, ?, ?, ?)')
        .run(id, data, JSON.stringify(tiposArr), notas, payloadJson);
    } catch (e) {
      // `ehConflitoDeChave` e não `includes('UNIQUE')` (#368): a comparação por
      // texto engolia SQLITE_FULL, SQLITE_READONLY e TypeError de bind junto.
      if (V.ehConflitoDeChave(e)) {
        return reply.code(409).send({ error: 'ja existe entrada para esta data' });
      }
      throw e;   // falha nossa: o handler global loga e responde 'Erro interno'
    }
    return reply.code(201).send(rowToEntry(fastify.db.prepare('SELECT * FROM training_log WHERE id = ?').get(id)));
  });

  fastify.put('/api/training-log/:id', async (req, reply) => {
    const id = req.params.id;
    const existing = fastify.db.prepare('SELECT * FROM training_log WHERE id = ?').get(id);
    if (!existing) return reply.code(404).send({ error: 'nao encontrada' });
    const { tipos, notas, payload } = req.body || {};
    // Mesma validação do POST (#367): o PUT aceitava o que o POST recusava.
    let newTipos = existing.tipos;
    if (tipos !== undefined) {
      const lista = V.listaDe(tipos, TIPOS_VALIDOS, 3);
      if (lista === null) {
        return reply.code(400).send({ error: `tipos deve conter apenas: ${TIPOS_VALIDOS.join(', ')}` });
      }
      newTipos = JSON.stringify(lista);
    }
    let newNotas = existing.notas;
    if (notas !== undefined) {
      if (notas === null || notas === '') newNotas = '';
      else {
        const t = V.texto(notas, 2000);
        if (t === null) return reply.code(400).send({ error: 'notas invalidas (texto, ate 2000 caracteres)' });
        newNotas = t;
      }
    }
    const newPayload = payload !== undefined
      ? (payload && typeof payload === 'object' ? JSON.stringify(payload) : null)
      : existing.payload;
    fastify.db
      .prepare('UPDATE training_log SET tipos = ?, notas = ?, payload = ? WHERE id = ?')
      .run(newTipos, newNotas, newPayload, id);
    return rowToEntry(fastify.db.prepare('SELECT * FROM training_log WHERE id = ?').get(id));
  });

  fastify.delete('/api/training-log/:id', async (req, reply) => {
    const info = fastify.db.prepare('DELETE FROM training_log WHERE id = ?').run(req.params.id);
    if (info.changes === 0) return reply.code(404).send({ error: 'entrada nao encontrada' });
    return { ok: true };
  });
}

module.exports = routes;
