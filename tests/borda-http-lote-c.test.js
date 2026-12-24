'use strict';
/* Lote C — borda HTTP: seis issues de mesma natureza (#358, #360, #366, #367,
 * #368, #381).
 *
 * O que une: o que entra não era validado, o que sai dizia demais, e o estado
 * não era conferido. Lendo as seis juntas apareceram TRÊS peças comuns, que é o
 * que justificou o lote: `utils/validar.js` (a regex de data ISO estava copiada
 * em quatro lugares), o `setErrorHandler` global, e
 * `ehConflitoDeChave` para o `catch` que virava 409 em cinco rotas.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { buildTestApp, cleanup } = require('./app-harness.js');

const h = buildTestApp();
const cookie = h.authCookie();
test.after(() => cleanup(h));

let seq = 0;
/* Bucket de rate limit próprio por chamada: desde a #360 várias rotas deste
   arquivo têm teto de 3/min, e sem isto o teste leria 429 como se fosse a
   resposta da lógica. */
const ip = () => `10.7.${(++seq >> 8) & 255}.${seq & 255}`;
const req = (opts) => h.app.inject({
  ...opts, headers: { cookie, 'cf-connecting-ip': ip(), ...(opts.headers || {}) },
});

// ── #368 · erro nosso não vaza, e não vira erro do cliente ─────────────

test('500 não devolve mais a mensagem interna', async () => {
  /* Medido antes de corrigir: `POST /api/auth/login` com `pass: 123` respondia
     500 com "data and hash must be strings" — numa rota PÚBLICA. */
  const r = await h.app.inject({ method: 'POST', url: '/api/auth/login', payload: { user: 'x', pass: 123 } });
  assert.strictEqual(r.statusCode, 400, 'pedido malformado é 400, não 500');
  assert.ok(!/must be strings/.test(r.body), `vazou: ${r.body}`);
});

test('o handler global existe e separa ≥500 de resposta de contrato', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'index.js'), 'utf8');
  assert.match(src, /setErrorHandler/);
  assert.match(src, /error: 'Erro interno'/);
  // `reply.sent` não existe no Fastify 5 — o guard tem de ser headersSent.
  assert.match(src, /reply\.raw\.headersSent/);
});

test('409 só para conflito de chave — SQLITE_FULL não é "já existe"', () => {
  const V = require('../server/utils/validar.js');
  assert.strictEqual(V.ehConflitoDeChave({ code: 'SQLITE_CONSTRAINT_PRIMARYKEY' }), true);
  assert.strictEqual(V.ehConflitoDeChave({ code: 'SQLITE_CONSTRAINT_UNIQUE' }), true);
  for (const code of ['SQLITE_FULL', 'SQLITE_READONLY', 'SQLITE_BUSY', undefined]) {
    assert.strictEqual(V.ehConflitoDeChave({ code }), false, `${code} não é conflito de chave`);
  }
});

test('DELETE de atividade não aceita mais id frouxo', async () => {
  // `parseInt('12abc')` devolve 12: a rota DESTRUTIVA apagava a atividade 12.
  const r = await req({ method: 'DELETE', url: '/api/activities/garmin/12abc' });
  assert.strictEqual(r.statusCode, 400, r.body);
});

// ── #367 · validação antes de tocar banco ou IA ───────────────────────

test('training-log recusa data inexistente e tipo desconhecido', async () => {
  const casos = [
    [{ id: 'a1', data: 'banana', tipos: ['bike'] }, 'data não-ISO'],
    [{ id: 'a2', data: '2026-02-31', tipos: ['bike'] }, '31 de fevereiro'],
    [{ id: 'a3', data: '2026-13-01', tipos: ['bike'] }, 'mês 13'],
    [{ id: 'a4', data: '2026-12-24', tipos: ['voar'] }, 'tipo fora do enum'],
    [{ id: 'a5', data: '2026-12-24', tipos: 'bike' }, 'tipos não-array'],
    [{ id: 'a6', data: '2026-12-24', tipos: ['bike'], notas: { x: 1 } }, 'notas objeto'],
  ];
  for (const [payload, porque] of casos) {
    const r = await req({ method: 'POST', url: '/api/training-log', payload });
    assert.strictEqual(r.statusCode, 400, `deveria recusar ${porque}: ${r.statusCode} ${r.body}`);
  }
});

test('training-log aceita o que é válido — a validação não fechou a porta', async () => {
  const r = await req({ method: 'POST', url: '/api/training-log',
    payload: { id: 'ok1', data: '2026-12-24', tipos: ['bike', 'fisico'], notas: 'pedal bom' } });
  assert.strictEqual(r.statusCode, 201, r.body);
  assert.deepStrictEqual(r.json().tipos, ['bike', 'fisico']);
});

test('performance-analysis recusa forma errada com 400, não 503', async () => {
  /* Era o pior sintoma da #367: `deltas: {}` passava, o serviço lançava
     TypeError e a rota respondia 503 "Análise indisponível" logando "todos os
     provedores de IA falharam" — culpando a IA por erro de ENTRADA. */
  for (const payload of [
    { referenciaId: 1, deltas: {}, grupoResumo: 'x' },
    { referenciaId: 1, deltas: [], grupoResumo: {} },
    { referenciaId: 1, deltas: { a: 1 }, grupoResumo: [] },
  ]) {
    const r = await req({ method: 'POST', url: '/api/performance-analysis', payload });
    assert.strictEqual(r.statusCode, 400, `veio ${r.statusCode}: ${r.body}`);
  }
});

test('análise mensal recusa mês que não existe', async () => {
  // Cada `mes` novo gerava uma chamada de IA e uma linha de cache, sem teto.
  for (const mes of ['9999-99', '0000-00', '2026-13']) {
    const r = await req({ method: 'POST', url: '/api/report/monthly-analysis', payload: { mes } });
    assert.strictEqual(r.statusCode, 400, `${mes} deveria ser recusado: ${r.body}`);
  }
});

test('component-types: id objeto não grava "[object Object]" nem dá 500', async () => {
  /* O INSERT usava `String(body.id)` e o SELECT seguinte `body.id` CRU: com id
     objeto, gravava "[object Object]" e o `.get({})` lançava RangeError —
     500 com o registro JÁ CRIADO. */
  const r = await req({ method: 'POST', url: '/api/component-types',
    payload: { id: { malicioso: true }, nome: 'Teste' } });
  assert.strictEqual(r.statusCode, 400, r.body);
  const n = h.app.db.prepare("SELECT COUNT(*) c FROM custom_component_types WHERE id LIKE '%object%'").get().c;
  assert.strictEqual(n, 0, 'nada pode ter sido gravado');
});

// ── #366 · o :id da bike entra no WHERE ──────────────────────────────

test('componente de OUTRA bike não é editável nem apagável pela URL errada', async () => {
  const db = h.app.db;
  db.prepare("INSERT OR REPLACE INTO bikes (id, nome, tipo) VALUES ('bA','A','Speed')").run();
  db.prepare("INSERT OR REPLACE INTO bikes (id, nome, tipo) VALUES ('bB','B','MTB')").run();
  db.prepare(`INSERT OR REPLACE INTO bike_components (id, bike_id, tipo, vida_util_km, km_at_install)
              VALUES ('cB','bB','pneu_dianteiro',3000,0)`).run();

  // Pela bike A, o componente da B tem de ser 404 — era 200, e gravava.
  const put = await req({ method: 'PUT', url: '/api/bikes/bA/components/cB', payload: { vidaUtilKm: 9999 } });
  assert.strictEqual(put.statusCode, 404, put.body);
  const del = await req({ method: 'DELETE', url: '/api/bikes/bA/components/cB' });
  assert.strictEqual(del.statusCode, 404, del.body);

  const vivo = db.prepare("SELECT vida_util_km v FROM bike_components WHERE id = 'cB'").get();
  assert.strictEqual(vivo.v, 3000, 'o componente da bike B não podia ter sido tocado');
});

test('pela bike CERTA continua funcionando', async () => {
  const put = await req({ method: 'PUT', url: '/api/bikes/bB/components/cB', payload: { vidaUtilKm: 4000 } });
  assert.strictEqual(put.statusCode, 200, put.body);
  assert.strictEqual(h.app.db.prepare("SELECT vida_util_km v FROM bike_components WHERE id = 'cB'").get().v, 4000);
});

test('data inválida em limpar/registrar é 400, não vira linha de log', async () => {
  const db = h.app.db;
  db.prepare(`UPDATE bike_components SET tem_limpeza = 1, intervalo_limpeza_km = 300 WHERE id = 'cB'`).run();
  const r = await req({ method: 'POST', url: '/api/bikes/bB/components/cB/limpar', payload: { data: 'banana' } });
  assert.strictEqual(r.statusCode, 400, r.body);
  const n = db.prepare("SELECT COUNT(*) c FROM bike_maintenance_log WHERE data = 'banana'").get().c;
  assert.strictEqual(n, 0);
});

// ── #358 · stderr do Python não chega ao navegador ───────────────────

test('as falhas do sync-extras saem sem a mensagem crua', () => {
  const { semComentarios } = require('./sem-comentarios.js');
  const rota = semComentarios(fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'garmin.js'), 'utf8'));
  assert.match(rota, /falhas: falhas\.map\(\(\{ nome, causa \}\) => \(\{ nome, causa \}\)\)/,
    'a resposta tem de levar só nome e causa — a mensagem é o stderr do conector');
});

// ── #360 · rotas de spawn e sync externo com teto ────────────────────

test('as rotas caras declaram rateLimit', () => {
  const { semComentarios } = require('./sem-comentarios.js');
  const garmin = semComentarios(fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'garmin.js'), 'utf8'));
  const strava = semComentarios(fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'strava.js'), 'utf8'));
  const backup = semComentarios(fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'backup.js'), 'utf8'));
  // O plugin é `global: false`: rota que não declara não tem teto NENHUM.
  for (const [rota, src] of [['garmin/login', garmin], ['strava/sync', strava], ['backup/data-zip', backup]]) {
    assert.match(src, /rateLimit/, `${rota} sem teto declarado`);
  }
  assert.match(garmin, /LIM_LOGIN/);
  assert.match(garmin, /LIM_SYNC/);
  assert.match(garmin, /LIM_DETALHE/);
});

test('o teto do login é o mais estreito — martelar pode TRANCAR a conta', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'garmin.js'), 'utf8');
  const login = /LIM_LOGIN\s*=\s*\{[^}]*max:\s*(\d+)/.exec(src);
  const sync = /LIM_SYNC\s*=\s*\{[^}]*max:\s*(\d+)/.exec(src);
  assert.ok(Number(login[1]) <= 5, `login com teto frouxo: ${login[1]}`);
  assert.ok(Number(sync[1]) <= 5);
});

// ── #381 · symlink no download de backup ─────────────────────────────

test('download de backup usa lstat, que NÃO segue symlink', () => {
  const { semComentarios } = require('./sem-comentarios.js');
  const src = semComentarios(fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'backup.js'), 'utf8'));
  const rota = src.slice(src.indexOf("'/api/backup/file/:name'"), src.indexOf("createReadStream(full)"));
  assert.match(rota, /lstatSync/, 'existsSync SEGUE symlink — era o buraco');
  assert.match(rota, /isFile\(\)/);
  assert.ok(!/existsSync\(full\)/.test(rota), 'o existsSync voltou');
});

test('symlink com nome válido é recusado de verdade', async () => {
  /* Comportamental: cria um link cujo nome casa com `SNAP_NAME_RE` apontando
     para fora, e confirma 404. Não há caminho conhecido para plantar o link hoje
     (o restore recusa symlink, o diretório nasce 0700), então isto é defesa em
     profundidade — mas o custo de não ter é entregar o `.env` como ZIP. */
  const dirBackups = path.join(h.dir, 'backups');
  fs.mkdirSync(dirBackups, { recursive: true });
  const alvo = path.join(h.dir, 'segredo.txt');
  fs.writeFileSync(alvo, 'ADMIN_PASS_HASH=nao-deveria-sair-daqui');
  const link = path.join(dirBackups, 'veloce-data-2026-12-21.zip');
  try { fs.unlinkSync(link); } catch (_) {}
  fs.symlinkSync(alvo, link);

  const r = await req({ method: 'GET', url: '/api/backup/file/veloce-data-2026-12-21.zip' });
  assert.strictEqual(r.statusCode, 404, `o symlink foi servido: ${r.statusCode}`);
  assert.ok(!/ADMIN_PASS_HASH/.test(r.body), 'o conteúdo do alvo vazou');
});
