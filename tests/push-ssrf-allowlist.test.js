'use strict';
/* SSRF persistente em POST /api/push/subscribe (#345).
 *
 * O endpoint era validado só como URL e `protocol === 'https:'`.
 * `https://169.254.169.254/x` passa nos dois — esquema não é destino. E o
 * comentário que estava no código afirmava literalmente "Fecha SSRF: sem isso,
 * um endpoint apontando para host interno (ex.: 169.254.169.254) seria alvo do
 * POST", descrevendo exatamente o ataque que não impedia.
 *
 * O que eleva isto é a PERSISTÊNCIA: o endpoint é gravado, e quem dispara a
 * saída não é a rota — é o scheduler, às 18h, todo dia, sem usuário na frente.
 * Um POST autenticado planta o alvo e a requisição passa a sair sozinha,
 * sobrevivendo ao fim da sessão de quem plantou. É a peça que converteria uma
 * XSS autenticada ou um cookie exfiltrado em acesso à rede interna da LXC.
 *
 * Pré-condição é sessão válida (app single-user, cookie `sameSite: 'strict'`),
 * por isso `importante` e não `crítico`.
 *
 * ⚠️ Medido em produção ANTES de endurecer: as 2 subscriptions vivas usam
 * `fcm.googleapis.com` na porta padrão. Sem essa conferência, a allowlist
 * quebraria o push do device real no próximo re-subscribe, em silêncio.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { buildTestApp, cleanup } = require('./app-harness.js');

const h = buildTestApp();
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(__dirname, '..', 'server')] }));

test.after(() => cleanup(h));

/* ⚠️ Um `cf-connecting-ip` por chamada: a rota declara `rateLimit max: 20` e os
   casos abaixo somam mais que isso — sem buckets distintos, o 21º pedido volta
   429 e o teste leria "recusado" onde a allowlist nem foi consultada. Foi o que
   aconteceu na primeira versão: o caso de maiúsculas falhou por 429, não por
   lógica. O `keyGenerator` de `server/index.js:107` usa esse header quando é um
   IP válido. */
let seq = 0;
const inscrever = (endpoint) => {
  seq++;
  return h.app.inject({
    method: 'POST', url: '/api/push/subscribe',
    headers: { cookie: h.authCookie(), 'cf-connecting-ip': `10.0.${(seq >> 8) & 255}.${seq & 255}` },
    payload: { endpoint, keys: { p256dh: 'chave-publica-falsa', auth: 'auth-falso' } },
  });
};

function gravados() {
  const db = new Database(h.dbPath, { readonly: true });
  const r = db.prepare('SELECT endpoint FROM push_subscriptions').all().map((x) => x.endpoint);
  db.close();
  return r;
}

test('o alvo clássico de SSRF é recusado — e NÃO é gravado', async () => {
  const r = await inscrever('https://169.254.169.254/x');
  assert.strictEqual(r.statusCode, 400, r.body);
  assert.ok(!gravados().some((e) => e.includes('169.254')),
    'gravar já basta para o dano: quem dispara é o scheduler, não esta rota');
});

test('recusa a rede interna em todas as formas que eu consegui escrever', async () => {
  const alvos = [
    'https://169.254.169.254/latest/meta-data/',  // metadata de nuvem
    'https://127.0.0.1/admin',
    'https://10.0.0.5/',
    'https://192.168.15.20/api/',                 // a própria LXC
    'https://[::1]/x',                            // IPv6 loopback
    'https://[fd00::1]/x',
    'https://localhost/x',
    'https://veloce.arkhamcloud.net/x',           // o próprio app
    'https://fcm.googleapis.com:8443/x',          // host bom, porta estranha
    'https://user:senha@fcm.googleapis.com/x',    // credencial embutida
    'https://evil.com/x',
    'https://fcm.googleapis.com.evil.com/x',      // sufixo enganoso
    'https://evil-notify.windows.com/x',          // quase casa com o sufixo
    'http://fcm.googleapis.com/x',                // esquema errado
  ];
  for (const alvo of alvos) {
    const r = await inscrever(alvo);
    assert.strictEqual(r.statusCode, 400, `deveria recusar: ${alvo} (veio ${r.statusCode})`);
  }
  assert.deepStrictEqual(gravados(), [], 'nenhum deles pode ter sido persistido');
});

test('os serviços de push de verdade continuam aceitos', async () => {
  /* O lado que importa tanto quanto a recusa: uma allowlist estreita demais
     mata o push sem avisar, e o usuário só descobre quando o digest das 18h
     para de chegar. */
  const bons = [
    // o host REAL medido em produção
    'https://fcm.googleapis.com/fcm/send/abc123:APA91bHxyz',
    'https://android.googleapis.com/gcm/send/abc123',
    'https://updates.push.services.mozilla.com/wpush/v2/abc',
    'https://wns2-ln2p.notify.windows.com/w/?token=abc',
    'https://web.push.apple.com/abc123',
  ];
  for (const bom of bons) {
    const r = await inscrever(bom);
    assert.strictEqual(r.statusCode, 201, `deveria aceitar: ${bom} (veio ${r.statusCode} ${r.body})`);
  }
  assert.strictEqual(gravados().length, bons.length);
});

test('maiúsculas no host não escapam da allowlist', async () => {
  const r = await inscrever('https://FCM.GoogleAPIs.COM/fcm/send/abc');
  assert.strictEqual(r.statusCode, 201, 'host é case-insensitive por norma');
});

test('o comentário do código não volta a prometer o que não faz', () => {
  /* A issue nasceu de um comentário que afirmava fechar SSRF ao lado de um
     código que só olhava o esquema. A guarda cobra que a validação de DESTINO
     exista de fato onde o comentário está. */
  const fs = require('fs');
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'push.js'), 'utf8');
  assert.match(src, /enderecoDePushPermitido\(url\)/,
    'a checagem de destino tem de estar no caminho da rota');
  assert.match(src, /PUSH_HOSTS_EXATOS/);
  assert.match(src, /ehIpLiteral/);
});
