'use strict';
/* O cliente do Google Calendar: JWT de service account e as três chamadas.
 *
 * `global.fetch` é falseado (molde de tests/ai-providers-cascata.test.js), e
 * a chave é um par RSA gerado aqui — descartável, sem valor fora do processo.
 *
 * Três coisas aqui valem mais que as outras:
 *
 * 1. O JWT. `alg`, `aud` e `scope` errados dão `invalid_grant` com mensagem
 *    que não diz nada; verificar com a chave pública é o que transforma isso
 *    em falha de teste em vez de uma tarde de depuração.
 * 2. O SINGLE-FLIGHT do token. Um clique em "repetir 52 semanas" dispara 53
 *    POSTs paralelos em /api/rides; sem ele, viram 53 trocas de token.
 * 3. A ORDEM PUT→POST. Reusar id de evento excluído pode dar 409 permanente,
 *    e o PUT não depende desse comportamento.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SERVER_DIR = path.join(__dirname, '..', 'server');
const jwt = require(require.resolve('jsonwebtoken', { paths: [SERVER_DIR] }));

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-calsvc-'));
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = 'x';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = DIR;
process.env.GOOGLE_CALENDAR_ID = 'cal-de-teste@group.calendar.google.com';
process.env.GOOGLE_SA_KEY_FILE = path.join(DIR, 'google-sa.json');

const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
const SA_EMAIL = 'veloce-bot@exemplo.iam.gserviceaccount.com';
fs.writeFileSync(process.env.GOOGLE_SA_KEY_FILE,
  JSON.stringify({ client_email: SA_EMAIL, private_key: privateKey }), { mode: 0o600 });

const gcal = require('../server/services/google-calendar.js');

const fetchReal = global.fetch;
let reqs;   // tudo que o service tentou enviar

/**
 * @param {Function} responder — (url, init) => { status, body } | Promise
 */
function stubFetch(responder) {
  reqs = [];
  global.fetch = async (url, init = {}) => {
    reqs.push({ url: String(url), init });
    const r = await responder(String(url), init);
    return {
      ok: r.status >= 200 && r.status < 300,
      status: r.status,
      text: async () => (typeof r.body === 'string' ? r.body : JSON.stringify(r.body ?? {})),
    };
  };
}
const tokenOk = { status: 200, body: { access_token: 'tok-123', expires_in: 3600 } };
const ehToken = (url) => url.startsWith('https://oauth2.googleapis.com/token');

test.beforeEach(() => { gcal._reset(); });
test.after(() => {
  global.fetch = fetchReal;
  try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {}
});

/* ── Configuração ────────────────────────────────────────────────────── */

test('isConfigured exige chave legível E calendar id', () => {
  assert.equal(gcal.isConfigured(), true);
  assert.equal(gcal.contaDeServico(), SA_EMAIL, 'o e-mail a autorizar no calendário');
});

test('chave ausente ou podre desliga a integração em silêncio', () => {
  const bom = fs.readFileSync(process.env.GOOGLE_SA_KEY_FILE);
  try {
    fs.writeFileSync(process.env.GOOGLE_SA_KEY_FILE, '{ nao sou json');
    gcal._reset();
    assert.equal(gcal.isConfigured(), false, 'arquivo corrompido não pode derrubar o boot');
    fs.writeFileSync(process.env.GOOGLE_SA_KEY_FILE, JSON.stringify({ client_email: 'x' }));
    gcal._reset();
    assert.equal(gcal.isConfigured(), false, 'sem private_key não dá para assinar');
  } finally { fs.writeFileSync(process.env.GOOGLE_SA_KEY_FILE, bom); gcal._reset(); }
});

test('chaveExposta acusa permissao frouxa na chave privada', () => {
  // A chave fica em data/, que é o webroot do nginx. O `deny ^~ /data` é uma
  // barreira; a permissão 0600 é a outra, e é a que sobrevive a alguém mexer
  // na config — por isso o /status reclama quando ela não está lá.
  fs.chmodSync(process.env.GOOGLE_SA_KEY_FILE, 0o600);
  gcal._reset();
  assert.equal(gcal.chaveExposta(), false);

  fs.chmodSync(process.env.GOOGLE_SA_KEY_FILE, 0o644);
  gcal._reset();
  assert.equal(gcal.chaveExposta(), true, 'legível pelo grupo/mundo tem de acusar');
  // FAIL-CLOSED, não só aviso: o arquivo está no webroot do nginx, e a
  // config de borda que o protege não é versionada.
  assert.equal(gcal.isConfigured(), false, 'chave frouxa DESLIGA a integração');

  fs.chmodSync(process.env.GOOGLE_SA_KEY_FILE, 0o640);
  gcal._reset();
  assert.equal(gcal.chaveExposta(), true, 'o grupo também conta');
  assert.equal(gcal.isConfigured(), false);

  fs.chmodSync(process.env.GOOGLE_SA_KEY_FILE, 0o600);
  gcal._reset();
});

/* ── O JWT ───────────────────────────────────────────────────────────── */

test('o JWT é RS256, com aud, iss e scope que o Google espera', async () => {
  stubFetch(() => tokenOk);
  await gcal.getAccessToken();

  const body = reqs[0].init.body;
  const assertion = new URLSearchParams(body.toString()).get('assertion');
  assert.ok(assertion, 'a assertion vai no corpo form-encoded');
  assert.equal(new URLSearchParams(body.toString()).get('grant_type'),
    'urn:ietf:params:oauth:grant-type:jwt-bearer');

  const header = JSON.parse(Buffer.from(assertion.split('.')[0], 'base64url').toString());
  assert.equal(header.alg, 'RS256');

  // Verificar com a PÚBLICA: prova que foi assinado com a privada do arquivo.
  const payload = jwt.verify(assertion, publicKey, { algorithms: ['RS256'] });
  assert.equal(payload.iss, SA_EMAIL);
  assert.equal(payload.aud, 'https://oauth2.googleapis.com/token');
  assert.equal(payload.scope, 'https://www.googleapis.com/auth/calendar.events',
    'escopo mínimo: eventos, não o calendário inteiro');
  assert.equal(payload.sub, undefined,
    'sem `sub`: não há domain-wide delegation numa conta pessoal');
  assert.ok(payload.exp - payload.iat <= 3600, 'o Google recusa exp acima de 1h');
});

test('o iat nasce no passado — relógio adiantado dá invalid_grant', async () => {
  stubFetch(() => tokenOk);
  const antes = Math.floor(Date.now() / 1000);
  await gcal.getAccessToken();
  const assertion = new URLSearchParams(reqs[0].init.body.toString()).get('assertion');
  const payload = jwt.verify(assertion, publicKey, { algorithms: ['RS256'] });
  assert.ok(payload.iat < antes, 'folga contra skew da LXC');
});

/* ── Cache e single-flight ───────────────────────────────────────────── */

test('o token é reusado dentro da validade', async () => {
  stubFetch(() => tokenOk);
  await gcal.getAccessToken();
  await gcal.getAccessToken();
  await gcal.getAccessToken();
  assert.equal(reqs.filter((r) => ehToken(r.url)).length, 1);
});

test('50 chamadas concorrentes fazem UM POST de token (single-flight)', async () => {
  let emVoo = 0; let maxEmVoo = 0;
  stubFetch(async () => {
    emVoo++; maxEmVoo = Math.max(maxEmVoo, emVoo);
    await new Promise((r) => setTimeout(r, 5));
    emVoo--;
    return tokenOk;
  });
  const tokens = await Promise.all(Array.from({ length: 50 }, () => gcal.getAccessToken()));
  assert.equal(reqs.filter((r) => ehToken(r.url)).length, 1,
    'o cache precisa guardar a PROMESSA, não o valor');
  assert.equal(maxEmVoo, 1);
  assert.deepEqual([...new Set(tokens)], ['tok-123']);
});

test('token expirado é renovado', async () => {
  stubFetch(() => ({ status: 200, body: { access_token: 'curto', expires_in: 1 } }));
  await gcal.getAccessToken();
  await gcal.getAccessToken();   // a folga de 60s já venceu um expires_in de 1s
  assert.equal(reqs.filter((r) => ehToken(r.url)).length, 2);
});

/* ── A fase de token é sempre transitória ────────────────────────────── */

test('400 invalid_grant na troca de token é marcado como fase de TOKEN', async () => {
  // ⚠️ Este é o caso que mataria a fila inteira. O endpoint de token responde
  // **400** quando a credencial está quebrada — relógio da LXC fora de
  // sincronia, chave girada, conta de serviço removida — e 400 é o único
  // status que a fila trata como permanente. Sem a marca de fase, 25 linhas
  // por passada virariam `morto` na PRIMEIRA tentativa, e nada retentaria
  // depois do conserto.
  stubFetch(() => ({ status: 400, body: { error: 'invalid_grant' } }));
  await assert.rejects(() => gcal.getAccessToken(), (e) => {
    assert.equal(e.upstreamStatus, 400);
    assert.equal(e.tokenPhase, true, 'é o que faz a fila retentar em vez de desistir');
    return true;
  });
});

test('todas as saídas de erro da fase de token levam a marca', async () => {
  const casos = [
    ['status', () => ({ status: 401, body: 'Unauthorized' })],
    ['corpo sem access_token', () => ({ status: 200, body: { nada: true } })],
    ['transporte', () => { throw new Error('fetch failed'); }],
    ['timeout', () => { const e = new Error('x'); e.name = 'TimeoutError'; throw e; }],
  ];
  for (const [nome, responder] of casos) {
    gcal._reset();
    stubFetch(responder);
    await assert.rejects(() => gcal.getAccessToken(),
      (e) => { assert.equal(e.tokenPhase, true, nome); return true; });
  }
});

test('erro de ESCRITA não leva a marca — 400 ali é dado ruim de verdade', async () => {
  stubFetch((url, init) => (ehToken(url) ? tokenOk : { status: 400, body: 'Invalid value for: end' }));
  await assert.rejects(() => gcal.upsertEvent(evento), (e) => {
    assert.equal(e.upstreamStatus, 400);
    assert.ok(!e.tokenPhase, 'este 400 TEM de ser permanente, ou a fila entope');
    return true;
  });
});

test('falha ao assinar a assertion não propaga mensagem da lib de crypto', async () => {
  // Único ponto que toca a chave privada. A mensagem vai para `ultimo_erro`
  // e para o log, então é substituída por uma nossa.
  const bom = fs.readFileSync(process.env.GOOGLE_SA_KEY_FILE);
  try {
    fs.writeFileSync(process.env.GOOGLE_SA_KEY_FILE, JSON.stringify({
      client_email: SA_EMAIL, private_key: '-----BEGIN PRIVATE KEY-----\nnao-sou-pem\n-----END PRIVATE KEY-----',
    }), { mode: 0o600 });
    gcal._reset();
    stubFetch(() => tokenOk);
    await assert.rejects(() => gcal.getAccessToken(), (e) => {
      assert.match(e.message, /falha ao assinar/);
      assert.equal(e.tokenPhase, true);
      return true;
    });
  } finally {
    fs.writeFileSync(process.env.GOOGLE_SA_KEY_FILE, bom, { mode: 0o600 });
    gcal._reset();
  }
});

/* ── upsert: a ordem PUT → POST ──────────────────────────────────────── */

const evento = { id: 'a'.repeat(40), summary: 'Passeio' };

test('upsert manda PUT primeiro — não depende do 409 do insert', async () => {
  stubFetch((url, init) => {
    if (ehToken(url)) return tokenOk;
    assert.equal(init.method, 'PUT', 'PUT é a primeira chamada de escrita');
    return { status: 200, body: { id: evento.id } };
  });
  const id = await gcal.upsertEvent(evento);
  assert.equal(id, evento.id);
  const escritas = reqs.filter((r) => !ehToken(r.url));
  assert.equal(escritas.length, 1, 'o caminho de edição custa uma chamada');
  assert.match(escritas[0].url, /\/events\/a{40}\?/);
  assert.match(escritas[0].url, /sendUpdates=none/, 'nunca disparar e-mail');
  assert.equal(JSON.parse(escritas[0].init.body).status, 'confirmed',
    'confirmed é o que ressuscita evento cancelado');
});

test('PUT em 404 cai para POST com o id derivado', async () => {
  stubFetch((url, init) => {
    if (ehToken(url)) return tokenOk;
    if (init.method === 'PUT') return { status: 404, body: 'Not Found' };
    assert.equal(init.method, 'POST');
    return { status: 200, body: { id: evento.id } };
  });
  assert.equal(await gcal.upsertEvent(evento), evento.id);
  const metodos = reqs.filter((r) => !ehToken(r.url)).map((r) => r.init.method);
  assert.deepEqual(metodos, ['PUT', 'POST']);
});

test('POST em 409 tenta o PUT confirmado antes de desistir', async () => {
  let puts = 0;
  stubFetch((url, init) => {
    if (ehToken(url)) return tokenOk;
    if (init.method === 'PUT') {
      puts++;
      return puts === 1 ? { status: 404, body: '' } : { status: 200, body: {} };
    }
    return { status: 409, body: 'The requested identifier already exists' };
  });
  assert.equal(await gcal.upsertEvent(evento), evento.id);
  assert.equal(puts, 2);
});

test('erro de verdade no upsert lança com o status, para a fila classificar', async () => {
  stubFetch((url, init) => {
    if (ehToken(url)) return tokenOk;
    return { status: 400, body: 'Invalid value for: end' };
  });
  await assert.rejects(() => gcal.upsertEvent(evento), (e) => {
    assert.equal(e.upstreamStatus, 400);
    assert.match(e.message, /400/);
    return true;
  });
});

/* ── delete: o que conta como sucesso ────────────────────────────────── */

test('204 e 200 são sucesso', async () => {
  for (const status of [200, 204]) {
    stubFetch((url) => (ehToken(url) ? tokenOk : { status, body: '' }));
    gcal._reset();
    assert.equal(await gcal.deleteEvent(evento.id), true);
  }
});

test('404, 410 e 409 contam como sucesso no delete', async () => {
  // O estado desejado é "não existir" — e ele já vale. ⚠️ O 409 entra porque
  // a doc do Google avisa que excluir um evento já excluído pode devolvê-lo:
  // tratar só o 404 deixaria a linha presa na fila para sempre.
  for (const status of [404, 410, 409]) {
    stubFetch((url) => (ehToken(url) ? tokenOk : { status, body: 'ja foi' }));
    gcal._reset();
    assert.equal(await gcal.deleteEvent(evento.id), true, `status ${status}`);
  }
});

test('5xx no delete lança, para entrar no backoff', async () => {
  stubFetch((url) => (ehToken(url) ? tokenOk : { status: 503, body: 'tente depois' }));
  await assert.rejects(() => gcal.deleteEvent(evento.id), (e) => e.upstreamStatus === 503);
});

/* ── Segurança do que vaza em erro e log ─────────────────────────────── */

test('falha de transporte não propaga o cause do undici', async () => {
  // O `cause` do undici carrega a URL da requisição — e a do endpoint de
  // token aparece junto do corpo que contém a assertion assinada.
  stubFetch(() => { const e = new Error('fetch failed'); e.cause = new Error('segredo-na-url'); throw e; });
  await assert.rejects(() => gcal.getAccessToken(), (e) => {
    assert.ok(!/segredo-na-url/.test(e.message));
    assert.equal(e.cause, undefined);
    return true;
  });
});

test('a mensagem de erro é truncada antes de virar telemetria', () => {
  const longo = 'x'.repeat(5000);
  const msg = gcal.resumirErro(500, longo);
  assert.ok(msg.length < 400, `tinha ${msg.length} chars`);
  assert.match(msg, /^HTTP 500/);
});

test('timeout vira erro de transporte legível', async () => {
  stubFetch(() => { const e = new Error('abort'); e.name = 'TimeoutError'; throw e; });
  await assert.rejects(() => gcal.getAccessToken(), /timeout/);
});

test('resposta de token sem access_token é erro, não sucesso silencioso', async () => {
  stubFetch(() => ({ status: 200, body: { nada: true } }));
  await assert.rejects(() => gcal.getAccessToken(), /access_token/);
});
