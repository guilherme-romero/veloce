/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/rides (passeios planejados)
   GET    /api/rides          lista ordenada por data
   POST   /api/rides          cria
   PUT    /api/rides/:id      atualiza (patch)
   DELETE /api/rides/:id      remove
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');
const outbox = require('../services/calendar-outbox');

const DIFICULDADES = ['baixa', 'media', 'alta'];

/**
 * O carimbo de última escrita, em ISO 8601 UTC (#240 fatia 1).
 *
 * ⚠️ É o que decide CONFLITO quando o mesmo passeio foi editado aqui e no
 * Google antes do pull: `calendar-inbox` compara este valor com o `updated`
 * do evento. Sem o carimbo, toda edição do Google passaria a ganhar — e com
 * ele, o Veloce ganha o empate, que é a decisão registrada.
 *
 * UTC de propósito, e não data local: o `updated` do Google também é UTC, e
 * a comparação tem de ser entre instantes do mesmo relógio.
 */
function agoraISO() { return new Date().toISOString(); }

/**
 * Registra o passeio na fila do Google Calendar e pede uma drenagem.
 *
 * ⚠️ Nada aqui pode alterar a resposta da rota: o passeio é o produto, o
 * calendário é acessório. Google fora, chave girada, tabela ausente num
 * banco antigo — o POST segue devolvendo 201. É também por isso que a
 * rota NÃO passa a rejeitar passeio com data malformada: a validação
 * decide "não sincroniza", nunca "400" (mexer nisso quebraria o import de
 * backup legado, que traz dado velho de formato livre).
 */
function aoCalendario(fastify, req, { rideId, op, ride }) {
  try {
    const r = outbox.enfileirar(fastify.db, { rideId, op, ride });
    if (r.enfileirado) outbox.agendarDrenagem(fastify.db, req.log);
  } catch (err) {
    req.log.warn({ err }, 'calendar outbox falhou ao enfileirar');
  }
}

function rowToRide(r) {
  return {
    id:          r.id,
    data:        r.data,
    destino:     r.destino || '',
    distancia:   r.distancia ?? 0,
    altitude:    r.altitude ?? 0,
    duracao:     r.duracao || '',
    horaInicio:  r.hora_inicio || '',
    tempoEstimado: r.tempo_estimado || '',
    dificuldade: r.dificuldade || 'media',
    nota:        r.nota ?? 0,
    notas:       r.notas || '',
    createdAt:   r.created_at,
  };
}

function normalize(input) {
  const r = input || {};
  return {
    data:        String(r.data || ''),
    destino:     String(r.destino || ''),
    distancia:   isFinite(parseFloat(r.distancia)) ? parseFloat(r.distancia) : 0,
    altitude:    isFinite(parseInt(r.altitude, 10)) ? parseInt(r.altitude, 10) : 0,
    duracao:     String(r.duracao || ''),
    horaInicio:  String(r.horaInicio || ''),
    tempoEstimado: String(r.tempoEstimado || ''),
    dificuldade: DIFICULDADES.includes(r.dificuldade) ? r.dificuldade : 'media',
    nota:        Math.max(0, Math.min(5, parseInt(r.nota, 10) || 0)),
    notas:       String(r.notas || ''),
  };
}

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  fastify.get('/api/rides', async () => {
    return fastify.db
      .prepare('SELECT * FROM rides ORDER BY data ASC, id ASC')
      .all()
      .map(rowToRide);
  });

  fastify.post('/api/rides', async (req, reply) => {
    const body = req.body || {};
    if (!body.id || !body.data) return reply.code(400).send({ error: 'id e data obrigatorios' });
    const n = normalize(body);
    try {
      fastify.db.prepare(`INSERT INTO rides
        (id, data, destino, distancia, altitude, duracao, hora_inicio, tempo_estimado, dificuldade, nota, notas, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(body.id, n.data, n.destino, n.distancia, n.altitude, n.duracao, n.horaInicio, n.tempoEstimado, n.dificuldade, n.nota, n.notas, agoraISO());
    } catch (e) {
      return reply.code(409).send({ error: 'ride ja existe' });
    }
    const row = fastify.db.prepare('SELECT * FROM rides WHERE id = ?').get(body.id);
    const ride = rowToRide(row);
    aoCalendario(fastify, req, { rideId: ride.id, op: 'upsert', ride });
    return reply.code(201).send(ride);
  });

  fastify.put('/api/rides/:id', async (req, reply) => {
    const { id } = req.params;
    const cur = fastify.db.prepare('SELECT * FROM rides WHERE id = ?').get(id);
    if (!cur) return reply.code(404).send({ error: 'ride nao encontrado' });
    const merged = { ...rowToRide(cur), ...(req.body || {}) };
    const n = normalize(merged);
    fastify.db.prepare(`UPDATE rides SET
      data = ?, destino = ?, distancia = ?, altitude = ?, duracao = ?,
      hora_inicio = ?, tempo_estimado = ?, dificuldade = ?, nota = ?, notas = ?,
      updated_at = ? WHERE id = ?`)
      .run(n.data, n.destino, n.distancia, n.altitude, n.duracao, n.horaInicio, n.tempoEstimado, n.dificuldade, n.nota, n.notas, agoraISO(), id);
    const ride = rowToRide(fastify.db.prepare('SELECT * FROM rides WHERE id = ?').get(id));
    aoCalendario(fastify, req, { rideId: id, op: 'sync', ride });
    return ride;
  });

  fastify.delete('/api/rides/:id', async (req, reply) => {
    const info = fastify.db.prepare('DELETE FROM rides WHERE id = ?').run(req.params.id);
    // Só enfileira o que de fato saiu do banco: um 404 aqui significa que o
    // passeio nunca existiu, e mandar apagar evento dele seria ruído.
    if (info.changes === 0) return reply.code(404).send({ error: 'ride nao encontrado' });
    aoCalendario(fastify, req, { rideId: req.params.id, op: 'delete' });
    return { ok: true };
  });
}

module.exports = routes;
