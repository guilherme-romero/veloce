/* ═══════════════════════════════════════════════════════════════════════
   PUSH — envio de web-push (notificação ativa no celular, #3 Nível B).

   Segue o padrão opt-in das outras integrações (Telegram/Strava/Gemini): sem o
   par de chaves VAPID, `isConfigured()` é false e o chamador pula o envio —
   nunca quebra o scheduler. As chaves vêm do .env (gere com
   scripts/vapid-setup.js).

   `sendToAll` dispara o mesmo payload para todas as subscriptions salvas e faz
   auto-limpeza: subscription expirada/cancelada (web-push responde 404/410) é
   removida do banco na hora, para a tabela não acumular endpoints mortos.
═══════════════════════════════════════════════════════════════════════ */
const webpush = require('web-push');
const config = require('../config');

// #373 — teto por envio; ver a nota em `sendToAll`.
const PUSH_TIMEOUT_MS = 10_000;

let _initialized = false;

function isConfigured() {
  return !!(config.VAPID_PUBLIC_KEY && config.VAPID_PRIVATE_KEY);
}

// Registra as chaves VAPID no web-push uma única vez (lazy — só quando há envio
// de fato, e só se configurado).
function _init() {
  if (_initialized) return;
  webpush.setVapidDetails(config.VAPID_SUBJECT, config.VAPID_PUBLIC_KEY, config.VAPID_PRIVATE_KEY);
  _initialized = true;
}

// Reconstrói o objeto PushSubscription que o web-push espera a partir da linha
// do banco.
function _toSubscription(row) {
  return { endpoint: row.endpoint, keys: { p256dh: row.p256dh, auth: row.auth } };
}

/**
 * Envia um payload para todas as subscriptions. Remove as expiradas (410/404).
 * @param {import('better-sqlite3').Database} db
 * @param {Object} payload — objeto serializável (o SW lê no evento `push`)
 * @param {Object} [log]   — logger opcional (fastify/pino); cai no console.
 * @returns {Promise<{sent:number, removed:number, failed:number, orfas:number}>}
 */
async function sendToAll(db, payload, log = console) {
  if (!isConfigured()) {
    log.info?.('[push] VAPID não configurado — envio pulado');
    return { sent: 0, removed: 0, failed: 0, orfas: 0 };
  }
  _init();

  // `vapid_key` só existe desde a #181/#198; banco antigo levanta aqui, e aí
  // segue sem a coluna — a tolerância é a mesma do resto do projeto.
  let rows;
  try {
    rows = db.prepare('SELECT endpoint, p256dh, auth, vapid_key FROM push_subscriptions').all();
  } catch (_) {
    rows = db.prepare('SELECT endpoint, p256dh, auth FROM push_subscriptions').all();
  }
  const del = db.prepare('DELETE FROM push_subscriptions WHERE endpoint = ?');
  const body = JSON.stringify(payload);
  let sent = 0, removed = 0, failed = 0, orfas = 0;

  for (const row of rows) {
    /* Subscription ÓRFÃ: assinada contra um par VAPID que já não é o nosso
       (#181/#198). O serviço de push recusaria com 403 — um erro que não
       explica nada e que, pior, não é 410, então a linha nem seria limpa.
       Pular e CONTAR é o que torna o estado legível: `orfas > 0` significa
       "o par VAPID mudou e algum device ainda não reabriu o app".

       Não removemos a linha: o device se reassina sozinho no próximo
       `PushOptin.reconcile()` e o ON CONFLICT da rota atualiza esta mesma
       linha. Apagar aqui só adiantaria o esquecimento.

       `vapid_key` NULL = linha anterior à migração: vale como válida, porque
       não há como saber contra qual chave ela foi emitida. */
    if (row.vapid_key && row.vapid_key !== config.VAPID_PUBLIC_KEY) {
      orfas++;
      continue;
    }
    try {
      /* `timeout` explícito (#373). Sem ele, uma conexão semiaberta com o serviço
         de push segura o `runDigest` indefinidamente — e às 18h o digest está na
         MESMA cadeia do outbox e do inbox do Calendar, então um device com rede
         ruim atrasava os dois.
         10 s é folgado para um POST de poucos KB e curto o bastante para a
         cadeia não travar: com várias subscriptions, o custo é por device. */
      await webpush.sendNotification(_toSubscription(row), body, { timeout: PUSH_TIMEOUT_MS });
      sent++;
    } catch (err) {
      // 404/410 = subscription cancelada ou expirada no serviço de push →
      // limpa do banco. Outros erros (rede, 5xx do provedor) não removem: a
      // subscription pode voltar a funcionar no próximo ciclo.
      if (err.statusCode === 404 || err.statusCode === 410) {
        del.run(row.endpoint);
        removed++;
      } else {
        failed++;
        (log.warn || log.log).call(log, `[push] falha ao enviar (${err.statusCode || err.name}): ${err.message}`);
      }
    }
  }

  if (orfas) {
    (log.warn || log.log).call(log,
      `[push] ${orfas} subscription(s) órfã(s) — assinadas com outra chave VAPID; ` +
      'o device se reassina ao abrir o Perfil/Configurações (#181)');
  }
  log.info?.({ sent, removed, failed, orfas }, '[push] envio concluído');
  return { sent, removed, failed, orfas };
}

module.exports = { isConfigured, sendToAll };
