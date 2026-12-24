'use strict';
/* A semente legada do perfil sai de `data/`, por rota autenticada (#365).
 *
 * Antes: o template mandava criar `docs/dados_usuario.txt` e `js/storage.js`
 * fazia `fetch('docs/dados_usuario.txt')`. Dois vazamentos pelo mesmo ato:
 *   - `docs/` NÃO tem `deny` no nginx — medido pela internet, um ADR responde
 *     200 —, então nome, data de nascimento, alturas e pesos ficariam legíveis;
 *   - o nome preenchido não estava no `.gitignore`, e o repositório é PÚBLICO.
 *
 * Não havia exposição ativa (o arquivo não existe em produção, `curl` → 404):
 * era armadilha latente, com o agravante de estar escrita na documentação como
 * o caminho a seguir. Mesma classe dos incidentes de 08/12 (snapshots 644) e
 * 15/12 (`.remember/` servido).
 *
 * Agora o arquivo mora em `data/`, que o nginx nega (`location ^~ /data`,
 * reconferido na config da LXC), e a única porta é esta rota — autenticada pelo
 * preHandler do plugin.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { buildTestApp, cleanup } = require('./app-harness.js');

const h = buildTestApp();
const SEMENTE = path.join(h.dir, 'dados_usuario.txt');
const URL = '/api/profile/seed-legado';

test.after(() => cleanup(h));
test.afterEach(() => { try { fs.unlinkSync(SEMENTE); } catch (_) {} });

test('exige autenticação — é dado pessoal', async () => {
  fs.writeFileSync(SEMENTE, 'NOME: Fulano\n');
  const r = await h.app.inject({ method: 'GET', url: URL });
  assert.strictEqual(r.statusCode, 401,
    'sem isto a rota seria uma porta pública para o que saiu de docs/');
});

test('devolve o texto cru quando a semente existe', async () => {
  const conteudo = '# comentario\nNOME: Fulano de Tal\nALTURA: 178\nPESO ATUAL: 82.5\n';
  fs.writeFileSync(SEMENTE, conteudo);
  const r = await h.app.inject({ method: 'GET', url: URL, headers: { cookie: h.authCookie() } });
  assert.strictEqual(r.statusCode, 200, r.body);
  assert.strictEqual(r.json().texto, conteudo,
    'quem interpreta é o parseLegacyTxt do frontend, fonte única do formato');
});

test('404 quando não existe — que é o caso normal', async () => {
  const r = await h.app.inject({ method: 'GET', url: URL, headers: { cookie: h.authCookie() } });
  assert.strictEqual(r.statusCode, 404);
});

test('413 acima do teto — o template tem ~660 bytes', async () => {
  fs.writeFileSync(SEMENTE, 'X'.repeat(64 * 1024 + 1));
  const r = await h.app.inject({ method: 'GET', url: URL, headers: { cookie: h.authCookie() } });
  assert.strictEqual(r.statusCode, 413, 'arquivo enorme não é uma semente de perfil');
});

test('lê de DATA_DIR, não do webroot', async () => {
  /* O ponto da issue inteira: o arquivo tem de vir do diretório NEGADO. Se a
     rota lesse de `docs/`, a correção seria decorativa — o arquivo continuaria
     servido pela internet e apenas ganharia um segundo caminho. */
  const src = fs.readFileSync(path.join(__dirname, '..', 'server', 'routes', 'profile.js'), 'utf8');
  const trecho = src.slice(src.indexOf("'/api/profile/seed-legado'"), src.indexOf("fastify.put('/api/profile'"));
  assert.match(trecho, /config\.DATA_DIR/);
  const { semComentarios } = require('./sem-comentarios.js');
  assert.ok(!/docs/.test(semComentarios(trecho)),
    'o código (fora dos comentários) não pode voltar a apontar para docs/');
});

// ── Guardas do que a issue consertou fora do código ───────────────────

test('o frontend não busca mais o arquivo direto do webroot', () => {
  /* Varre o CÓDIGO, não os comentários: o comentário da correção cita o
     `fetch('docs/…')` antigo para explicar o que mudou, e a primeira versão
     desta guarda acusou justamente essa explicação. `semComentarios` é o mesmo
     varredor que a guarda dos charts usa (BUG-103). */
  const { semComentarios } = require('./sem-comentarios.js');
  const src = semComentarios(fs.readFileSync(path.join(__dirname, '..', 'js', 'storage.js'), 'utf8'));
  assert.ok(!/fetch\(\s*['"`]docs\/dados_usuario/.test(src),
    'o fetch direto a docs/ voltou — era o vazamento da #365');
  assert.match(src, /Api\.get\('\/profile\/seed-legado'\)/);
});

test('os DOIS caminhos da semente estão no .gitignore', () => {
  const git = fs.readFileSync(path.join(__dirname, '..', '.gitignore'), 'utf8');
  // O novo, e o antigo — quem seguiu o template de antes tem o arquivo em docs/
  // e não pode vê-lo entrar num commit por causa da migração.
  assert.match(git, /^data\/dados_usuario\.txt$/m);
  assert.match(git, /^docs\/dados_usuario\.txt$/m);
});

test('o template aponta para data/, não para a própria pasta', () => {
  const ex = fs.readFileSync(path.join(__dirname, '..', 'docs', 'dados_usuario.txt.example'), 'utf8');
  assert.match(ex, /data\/dados_usuario\.txt/);
  assert.ok(!/\(mesma pasta\)/.test(ex),
    'a instrução antiga mandava criar em docs/ — é o que tornava isto documentado');
});
