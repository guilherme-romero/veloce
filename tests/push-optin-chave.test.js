'use strict';
/* ═══════════════════════════════════════════════════════════════════════
   CONSERTO DA SUBSCRIPTION ÓRFÃ NO DEVICE (#181 / #198)

   `js/push-optin.js` é código de página: depende de `navigator.serviceWorker`,
   `Notification` e `window.Api`. Não é IIFE de `js/core/`, então o shim
   `tests/core-load.js` não serve — e por isso nada dele tinha teste.

   Aqui o arquivo é avaliado em `node:vm` com esses três globais falseados.
   É o primeiro teste do projeto a usar `vm`; a alternativa seria extrair a
   comparação de chave para `js/core/`, o que espalharia a lógica de push por
   dois arquivos só para caber no molde de teste existente.

   O que se fixa: `reconcile()` reassina quando a chave pública do servidor
   mudou, NÃO reassina quando bate, e nunca estoura — ele roda no render de
   uma tela, não num clique.
═══════════════════════════════════════════════════════════════════════ */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const SRC = fs.readFileSync(path.join(__dirname, '..', 'js', 'push-optin.js'), 'utf8');

/** base64url de um "corpo de chave" qualquer — o formato é o que importa. */
const b64url = (s) => Buffer.from(s).toString('base64')
  .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * Carrega o módulo num contexto isolado.
 * @param {Object} o
 * @param {string|null} o.chaveServidor  base64url devolvida por /push/vapid-public-key
 * @param {string|null} o.chaveDaSub     base64url com que a subscription foi assinada
 * @param {boolean} [o.semSub]           device sem subscription nenhuma
 */
function carregar({ chaveServidor, chaveDaSub, semSub = false }) {
  const eventos = [];

  const subscription = semSub ? null : {
    endpoint: 'https://push.example.com/sub/antiga',
    options: {
      applicationServerKey: chaveDaSub
        ? Uint8Array.from(Buffer.from(chaveDaSub.replace(/-/g, '+').replace(/_/g, '/'), 'base64')).buffer
        : null,
    },
    toJSON: () => ({ keys: { p256dh: 'pk-velha', auth: 'ak-velha' } }),
    unsubscribe: async () => { eventos.push('unsubscribe'); return true; },
  };

  const pushManager = {
    _sub: subscription,
    getSubscription: async () => pushManager._sub,
    subscribe: async (opts) => {
      eventos.push('subscribe:' + Buffer.from(opts.applicationServerKey).toString());
      pushManager._sub = {
        endpoint: 'https://push.example.com/sub/nova',
        options: { applicationServerKey: opts.applicationServerKey },
        toJSON: () => ({ keys: { p256dh: 'pk-nova', auth: 'ak-nova' } }),
        unsubscribe: async () => true,
      };
      return pushManager._sub;
    },
  };

  const sandbox = {
    window: {
      matchMedia: () => ({ matches: true }),
      navigator: {},
      Api: {
        get: async (url) => {
          eventos.push('GET ' + url);
          if (chaveServidor === null) throw Object.assign(new Error('503'), { status: 503 });
          return { key: chaveServidor };
        },
        post: async (url, body) => { eventos.push('POST ' + url + ' ' + body.endpoint); return { ok: true }; },
      },
    },
    navigator: {
      userAgent: 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36',
      serviceWorker: { ready: Promise.resolve({ pushManager }) },
      maxTouchPoints: 0,
    },
    Notification: { permission: 'granted', requestPermission: async () => 'granted' },
    PushManager: function () {},
    atob: (s) => Buffer.from(s, 'base64').toString('binary'),
    Uint8Array,
  };
  sandbox.window.navigator = sandbox.navigator;
  sandbox.window.Notification = sandbox.Notification;
  sandbox.window.PushManager = sandbox.PushManager;

  vm.createContext(sandbox);
  vm.runInContext(SRC, sandbox, { filename: 'push-optin.js' });
  return { PushOptin: sandbox.window.PushOptin, eventos, pushManager };
}

test('reconcile: chave bate → não mexe em nada', async () => {
  const chave = b64url('chave-vigente-do-servidor');
  const { PushOptin, eventos } = carregar({ chaveServidor: chave, chaveDaSub: chave });

  assert.equal(await PushOptin.reconcile(), 'ok');
  assert.ok(!eventos.includes('unsubscribe'), 'não pode cancelar uma subscription válida');
  assert.ok(!eventos.some(e => e.startsWith('subscribe:')), 'nem reassinar à toa');
});

test('reconcile: chave divergente → cancela, reassina e registra no servidor', async () => {
  const nova = b64url('chave-NOVA-do-servidor');
  const { PushOptin, eventos } = carregar({ chaveServidor: nova, chaveDaSub: b64url('chave-ANTIGA-perdida') });

  assert.equal(await PushOptin.reconcile(), 'reassinado');
  assert.ok(eventos.includes('unsubscribe'), 'a subscription órfã tem de ser cancelada');
  assert.ok(eventos.includes('subscribe:chave-NOVA-do-servidor'),
    `reassinou com a chave errada — eventos: ${eventos.join(' | ')}`);
  assert.ok(eventos.includes('POST /push/subscribe https://push.example.com/sub/nova'),
    'o servidor precisa receber o endpoint NOVO, senão o envio continua na linha velha');
});

test('reconcile: chave de tamanho igual mas conteúdo diferente ainda é divergente', async () => {
  // Guarda contra comparar só o comprimento do ArrayBuffer.
  const { PushOptin, eventos } = carregar({
    chaveServidor: b64url('AAAAAAAAAAAAAAAA'),
    chaveDaSub:    b64url('BBBBBBBBBBBBBBBB'),
  });
  assert.equal(await PushOptin.reconcile(), 'reassinado');
  assert.ok(eventos.includes('unsubscribe'));
});

test('reconcile: servidor sem push configurado (503) → sem-chave, sem tocar na subscription', async () => {
  const { PushOptin, eventos } = carregar({ chaveServidor: null, chaveDaSub: b64url('qualquer') });
  assert.equal(await PushOptin.reconcile(), 'sem-chave');
  assert.ok(!eventos.includes('unsubscribe'));
});

test('reconcile: device sem subscription → off, e nem pergunta a chave ao servidor', async () => {
  const { PushOptin, eventos } = carregar({ chaveServidor: b64url('x'), chaveDaSub: null, semSub: true });
  assert.equal(await PushOptin.reconcile(), 'off');
  assert.ok(!eventos.some(e => e.startsWith('GET ')),
    'currentState() já devolve off — não gastar requisição');
});

test('enable: subscription órfã é trocada em vez de reusada', async () => {
  // O ramo "reusa a subscription existente" era exatamente o que mantinha a
  // órfã viva: nada falhava, e o push só não chegava mais.
  const nova = b64url('chave-NOVA-do-servidor');
  const { PushOptin, eventos } = carregar({ chaveServidor: nova, chaveDaSub: b64url('chave-ANTIGA-perdida') });

  assert.equal(await PushOptin.enable(), 'on');
  assert.ok(eventos.includes('unsubscribe'));
  assert.ok(eventos.includes('subscribe:chave-NOVA-do-servidor'));
});

test('enable: subscription válida é reusada, sem trocar à toa', async () => {
  const chave = b64url('chave-vigente-do-servidor');
  const { PushOptin, eventos } = carregar({ chaveServidor: chave, chaveDaSub: chave });

  assert.equal(await PushOptin.enable(), 'on');
  assert.ok(!eventos.includes('unsubscribe'));
  assert.ok(!eventos.some(e => e.startsWith('subscribe:')));
});
