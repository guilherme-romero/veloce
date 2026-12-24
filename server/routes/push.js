/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/push (web-push, #3 Nível B — fundação F1)
   GET    /api/push/vapid-public-key   chave pública p/ o client assinar (subscribe)
   POST   /api/push/subscribe          persiste a PushSubscription (upsert)
   DELETE /api/push/subscribe          remove a subscription (toggle off)
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');
const config = require('../config');
const push = require('../services/push');

/* Serviços de push aceitos (#345). A lista é dos quatro provedores que os
   navegadores usam, e um host fora dela significa uma de duas coisas num app
   single-user: o navegador mudou de serviço — e aí a lista precisa de manutenção
   — ou alguém está plantando um alvo de SSRF.

   Medido em produção em 23/12/2026 antes de endurecer: as 2 subscriptions vivas
   usam `fcm.googleapis.com` na porta padrão. Endurecer sem conferir isso
   quebraria o push do device real no próximo re-subscribe, em silêncio.

   `android.googleapis.com` está aqui porque é o host do FCM legado, que o Chrome
   ainda emitiu até pouco tempo atrás; tirá-lo exigiria saber que nenhum device
   antigo volta a se inscrever. */
const PUSH_HOSTS_EXATOS = new Set([
  'fcm.googleapis.com',
  'android.googleapis.com',
  'web.push.apple.com',
]);
const PUSH_SUFIXOS = [
  '.push.services.mozilla.com',    // updates.push.services.mozilla.com
  '.notify.windows.com',           // wns2-*.notify.windows.com
];

/** IPv4/IPv6 literal — o alvo clássico de SSRF (169.254.169.254, ::1, 10.x). */
function ehIpLiteral(hostname) {
  // `new URL` entrega IPv6 entre colchetes: [::1] → hostname "[::1]".
  if (hostname.startsWith('[') || hostname.includes(':')) return true;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}

function enderecoDePushPermitido(url) {
  const host = url.hostname.toLowerCase();
  // Porta explícita não aparece em endpoint de serviço de push, e é a forma mais
  // curta de alcançar um serviço interno num host que por acaso resolva.
  if (url.port) return false;
  // Credencial embutida (user:pass@) confunde leitura humana da URL gravada.
  if (url.username || url.password) return false;
  if (ehIpLiteral(host)) return false;
  if (PUSH_HOSTS_EXATOS.has(host)) return true;
  // Sufixo com o ponto incluído: "evil-notify.windows.com" NÃO casa com
  // ".notify.windows.com", mas "wns2-ln2p.notify.windows.com" casa.
  return PUSH_SUFIXOS.some((sufixo) => host.endsWith(sufixo));
}

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  // ── GET /api/push/vapid-public-key ────────────────────────────────────
  // O client precisa da chave pública (como Uint8Array) para chamar
  // pushManager.subscribe. 503 se o servidor não tem VAPID configurado — aí a
  // UI de opt-in (F3) nem oferece o toggle.
  fastify.get('/api/push/vapid-public-key', async (req, reply) => {
    if (!push.isConfigured()) {
      return reply.code(503).send({ error: 'Push não configurado no servidor' });
    }
    return { key: config.VAPID_PUBLIC_KEY };
  });

  // ── POST /api/push/subscribe ──────────────────────────────────────────
  // Body = a PushSubscription do navegador: { endpoint, keys: { p256dh, auth } }.
  // Upsert por endpoint (um device pode re-subscrever e reenviar).
  //
  // Rate limit modesto (rota de escrita nova): o upsert por endpoint (PK) já
  // impede o mesmo device de acumular, mas endpoints distintos arbitrários
  // cresceriam a tabela sem teto. Segue o padrão opt-in do POST /auth/login.
  fastify.post('/api/push/subscribe', {
    config: { rateLimit: { max: 20, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const sub = req.body || {};
    const keys = sub.keys || {};
    if (typeof sub.endpoint !== 'string' || typeof keys.p256dh !== 'string' || typeof keys.auth !== 'string') {
      return reply.code(400).send({ error: 'subscription inválida (endpoint/keys obrigatórios)' });
    }
    /* Valida o DESTINO, não só o esquema (#345).
       O comentário que estava aqui afirmava "Fecha SSRF: sem isso, um endpoint
       apontando para host interno (ex.: 169.254.169.254) seria alvo do POST" —
       e descrevia exatamente o ataque que o código NÃO impedia:
       `https://169.254.169.254/x` passa em `new URL()` e em `protocol ===
       'https:'`. Esquema não é destino.

       O que eleva isto é a PERSISTÊNCIA: o endpoint é gravado logo abaixo, e
       quem dispara a saída não é esta rota — é o scheduler, às 18h, todo dia,
       sem usuário na frente (`scheduler.js` → `push-digest.js` →
       `push.sendToAll`). Um POST autenticado planta o alvo e a requisição passa
       a sair sozinha, sobrevivendo ao fim da sessão de quem plantou. É a peça
       que converteria uma XSS autenticada ou um cookie exfiltrado em acesso à
       rede interna da LXC. */
    let url;
    try { url = new URL(sub.endpoint); } catch { return reply.code(400).send({ error: 'endpoint inválido' }); }
    if (url.protocol !== 'https:') {
      return reply.code(400).send({ error: 'endpoint deve ser https' });
    }
    if (!enderecoDePushPermitido(url)) {
      // Log em warn: endpoint fora da allowlist em app single-user não é engano
      // de digitação — ou o navegador mudou de serviço (e a lista precisa de
      // manutenção), ou alguém está tentando plantar um alvo.
      req.log.warn({ host: url.hostname }, 'push subscribe recusado: destino fora da allowlist (#345)');
      return reply.code(400).send({ error: 'endpoint não é de um serviço de push conhecido' });
    }
    // Carimba a chave pública vigente (#181/#198): é ela que diz, no envio, se
    // esta subscription ainda vale. O re-subscribe do device depois de uma
    // troca de par cai aqui pelo mesmo ON CONFLICT e atualiza o carimbo.
    fastify.db.prepare(`
      INSERT INTO push_subscriptions (endpoint, p256dh, auth, vapid_key) VALUES (?, ?, ?, ?)
      ON CONFLICT(endpoint) DO UPDATE SET p256dh = excluded.p256dh, auth = excluded.auth,
                                          vapid_key = excluded.vapid_key
    `).run(sub.endpoint, keys.p256dh, keys.auth, config.VAPID_PUBLIC_KEY || null);
    return reply.code(201).send({ ok: true });
  });

  // ── DELETE /api/push/subscribe ────────────────────────────────────────
  // Idempotente: remover um endpoint inexistente ainda devolve ok.
  fastify.delete('/api/push/subscribe', async (req, reply) => {
    const endpoint = (req.body || {}).endpoint;
    if (typeof endpoint !== 'string' || !endpoint) {
      return reply.code(400).send({ error: 'endpoint obrigatório' });
    }
    fastify.db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?').run(endpoint);
    return { ok: true };
  });
}

module.exports = routes;
