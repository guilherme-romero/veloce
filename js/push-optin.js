/* ═══════════════════════════════════════════════════════════════════════
   PUSH-OPTIN — ativação das notificações push no device (#3 Nível B, F3).

   Expõe window.PushOptin para os toggles do Perfil (desktop, js/app.js) e das
   Configurações (mobile, js/mobile/config-mobile.js). O "ligado" NÃO é uma
   preferência salva no perfil: é o estado real deste device — permissão do
   navegador + existência de uma PushSubscription registrada no serviço de push
   e no banco (POST /api/push/subscribe). Por isso cada device liga/desliga por
   si; não há flag global.

   `enable()` precisa ser chamada DENTRO do handler do clique no toggle: o
   Notification.requestPermission() exige user-gesture. O estado é lido de
   Notification.permission + registration.pushManager.getSubscription().

   iOS: push só com o PWA instalado na tela inicial (standalone) e iOS 16.4+.
   Fora disso isSupported() é false e a UI mostra a instrução. Foco v1: Android.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  // VAPID pública (base64url) → Uint8Array que o pushManager.subscribe espera.
  function urlBase64ToUint8Array(base64) {
    const padding = '='.repeat((4 - (base64.length % 4)) % 4);
    const b64 = (base64 + padding).replace(/-/g, '+').replace(/_/g, '/');
    const raw = atob(b64);
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }

  /* A subscription do navegador guarda a chave com que foi assinada em
     `options.applicationServerKey` (ArrayBuffer). Comparar com a chave atual
     do servidor é o que detecta subscription ORFA — emitida contra um par
     VAPID que já não existe aqui (#181/#198). O push para de chegar em
     silêncio nesse estado: o serviço de push recusa o envio, e o device
     continua se achando "ligado". */
  function _mesmaChave(sub, keyBase64) {
    const atual = sub && sub.options && sub.options.applicationServerKey;
    if (!atual || !keyBase64) return false;   // sem como comparar => trata como divergente
    const esperada = urlBase64ToUint8Array(keyBase64);
    const tem = new Uint8Array(atual);
    if (tem.length !== esperada.length) return false;
    for (let i = 0; i < tem.length; i++) if (tem[i] !== esperada[i]) return false;
    return true;
  }

  // Chave pública do servidor. 503 = push não configurado lá.
  async function _chaveDoServidor() {
    try {
      const r = await window.Api.get('/push/vapid-public-key');
      return (r && r.key) || null;
    } catch (e) {
      if (e.status === 503) return null;
      throw e;
    }
  }

  function isStandalone() {
    return window.matchMedia?.('(display-mode: standalone)').matches ||
           window.navigator.standalone === true;
  }
  function isIOS() {
    const ua = navigator.userAgent || '';
    return /iPhone|iPod|iPad/.test(ua) ||
           (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1);
  }

  // Suporte técnico a push neste contexto. No iOS, exige PWA instalado.
  function isSupported() {
    if (!('serviceWorker' in navigator) || !('PushManager' in window) || !('Notification' in window)) {
      return false;
    }
    if (isIOS() && !isStandalone()) return false;
    return true;
  }

  // Motivo de indisponibilidade, para a UI mostrar a instrução certa.
  function unsupportedReason() {
    if (isIOS() && !isStandalone()) return 'ios-install';
    return 'unsupported';
  }

  async function _subscription() {
    const reg = await navigator.serviceWorker.ready;
    return reg.pushManager.getSubscription();
  }

  /**
   * Estado atual do opt-in neste device.
   * @returns {Promise<'unsupported'|'blocked'|'on'|'off'>}
   */
  async function currentState() {
    if (!isSupported()) return 'unsupported';
    if (Notification.permission === 'denied') return 'blocked';
    try {
      return (await _subscription()) ? 'on' : 'off';
    } catch (_) {
      return 'off';
    }
  }

  /**
   * Liga as notificações: pede permissão, assina e registra no backend.
   * CHAMAR dentro do handler de clique (user-gesture).
   * @returns {Promise<'on'|'blocked'|'unsupported'|'no-server'>}
   */
  async function enable() {
    if (!isSupported()) return 'unsupported';

    const perm = await Notification.requestPermission();
    // 'denied' é bloqueio real (só o usuário reverte nas configs do navegador);
    // 'default' é só o prompt dispensado — pode tentar de novo, volta a 'off'.
    if (perm === 'denied') return 'blocked';
    if (perm !== 'granted') return 'off';

    const key = await _chaveDoServidor();
    if (!key) return 'no-server';

    const reg = await navigator.serviceWorker.ready;
    // Reusa a subscription existente (evita trocar à toa) — SALVO se ela foi
    // assinada com outra chave pública. Era justamente este ramo que mantinha
    // viva uma subscription órfã depois de trocar o par VAPID: nada falhava
    // aqui, e o push só não chegava mais (#181/#198).
    let sub = await reg.pushManager.getSubscription();
    if (sub && !_mesmaChave(sub, key)) {
      try { await sub.unsubscribe(); } catch (_) {}
      sub = null;
    }
    if (!sub) {
      sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key),
      });
    }

    const json = sub.toJSON();
    try {
      await window.Api.post('/push/subscribe', {
        endpoint: sub.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      });
    } catch (e) {
      // Registro no servidor falhou: desfaz a subscription local para não
      // ficar "ligado" no device sem o servidor saber (digest nunca sairia).
      // currentState() volta a 'off' e a UI reflete o erro.
      try { await sub.unsubscribe(); } catch (_) {}
      throw e;
    }
    return 'on';
  }

  /**
   * Desliga: cancela a subscription e remove do backend. Idempotente.
   * @returns {Promise<'off'>}
   */
  async function disable() {
    try {
      const sub = await _subscription();
      if (sub) {
        const endpoint = sub.endpoint;
        await sub.unsubscribe();
        try { await window.Api.del('/push/subscribe', { endpoint }); } catch (_) {}
      }
    } catch (_) { /* best-effort: desligar nunca deve estourar na UI */ }
    return 'off';
  }

  /**
   * Reconcilia a subscription deste device com a chave VAPID atual do
   * servidor. Chamar de onde a UI já lê o estado do toggle.
   *
   * É o conserto automático da #181/#198: trocar o par VAPID (recriação da
   * LXC, perda do .env) deixava toda subscription órfã, e o push parava SEM
   * SINAL — nem erro no app, nem toggle desligado. Aqui o device se reassina
   * sozinho na próxima abertura.
   *
   * Não precisa de user-gesture: `subscribe()` só exige o gesto para PEDIR
   * permissão, e aqui a permissão já foi concedida (estado 'on').
   *
   * @returns {Promise<'reassinado'|'ok'|'off'|'sem-chave'|'falhou'>}
   */
  async function reconcile() {
    if (await currentState() !== 'on') return 'off';
    try {
      const key = await _chaveDoServidor();
      if (!key) return 'sem-chave';

      const reg = await navigator.serviceWorker.ready;
      const sub = await reg.pushManager.getSubscription();
      if (!sub) return 'off';
      if (_mesmaChave(sub, key)) return 'ok';

      await sub.unsubscribe();
      const novo = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: urlBase64ToUint8Array(key),
      });
      const json = novo.toJSON();
      await window.Api.post('/push/subscribe', {
        endpoint: novo.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth },
      });
      return 'reassinado';
    } catch (_) {
      // Silencioso de propósito: isto roda no render de uma tela, não num
      // clique. Se falhar, o estado continua o de antes e a próxima abertura
      // tenta de novo — barulho aqui seria pior que a falha.
      return 'falhou';
    }
  }

  window.PushOptin = { isSupported, unsupportedReason, currentState, enable, disable, reconcile };
})();
