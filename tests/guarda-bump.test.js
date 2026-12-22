'use strict';
/* Guarda do bump no pre-push (#339).
 *
 * Existe por um modo de falha MEDIDO em 21/12/2026: ao mergear PRs em
 * sequência, `git rebase main` descartou os sete pontos de versão do commit
 * — em silêncio, sem conflito — mantendo só a mudança funcional. Aconteceu
 * duas vezes no mesmo lote.
 *
 * ⚠️ `shell-versionado.test.js` NÃO pega isso: ele exige coerência ENTRE os
 * seis pontos, e eles ficam perfeitamente coerentes na versão ERRADA. É um
 * invariante local; falta o invariante RELATIVO à main, que só o push conhece.
 *
 * Este arquivo EXECUTA o script com entradas controladas, em vez de ler o
 * fonte: um guarda que nunca foi disparado é uma suposição, não uma guarda.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const HOOK = path.join(RAIZ, 'server', 'scripts', 'guarda-bump.sh');

/** Roda o guarda com o estado do mundo injetado por ambiente. */
function rodar(env) {
  const r = spawnSync('bash', [HOOK], {
    cwd: RAIZ,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
  return { code: r.status, erro: r.stderr || '' };
}

const MUDA_ASSET = 'js/activities.js\ncss/style.css';

/* A versão REAL da árvore. Os casos que precisam passar pela conferência dos
   seis pontos têm de usá-la: injetar uma versão inventada faria o guarda
   reprovar por um motivo diferente do que o teste quer exercitar — e o teste
   passaria a verde pelo motivo errado se um dia a asserção afrouxasse. */
const VERSAO_REAL = /APP_VERSION = '([\d.]+)'/
  .exec(require('node:fs').readFileSync(path.join(RAIZ, 'js', 'version.js'), 'utf8'))[1];

test('bloqueia quando muda asset e a versão é igual à da main', () => {
  // O caso do rebase: a mudança funcional sobreviveu, o bump não.
  const r = rodar({
    GUARDA_BUMP_BRANCH: 'feat/qualquer',
    GUARDA_BUMP_ARQUIVOS: MUDA_ASSET,
    GUARDA_BUMP_VERSAO_BRANCH: '2.12.50',
    GUARDA_BUMP_VERSAO_MAIN: '2.12.50',
  });
  assert.equal(r.code, 1, 'push com versão igual à da main tem de ser recusado');
  assert.match(r.erro, /NÃO bumpou a versão/);
  assert.match(r.erro, /rebase/, 'a mensagem tem de nomear a causa provável');
  assert.match(r.erro, /7 dias/, 'e o custo: o Cloudflare serve o corpo antigo');
});

test('deixa passar quando a versão difere da main', () => {
  const r = rodar({
    GUARDA_BUMP_BRANCH: 'feat/qualquer',
    GUARDA_BUMP_ARQUIVOS: MUDA_ASSET,
    GUARDA_BUMP_VERSAO_BRANCH: VERSAO_REAL,
    GUARDA_BUMP_VERSAO_MAIN: '2.12.50',
  });
  assert.equal(r.code, 0, r.erro);
});

test('branch que só mexe em teste ou doc NÃO precisa de bump', () => {
  /* Um guarda que exige bump sempre seria desligado na primeira semana — e o
     projeto permite mudança trivial sem release. O corte é "arquivo servido". */
  const r = rodar({
    GUARDA_BUMP_BRANCH: 'fix/qualquer',
    GUARDA_BUMP_ARQUIVOS: 'tests/algum.test.js\ntreino_bike_docs/BUGS.md',
    GUARDA_BUMP_VERSAO_BRANCH: '2.12.50',
    GUARDA_BUMP_VERSAO_MAIN: '2.12.50',
  });
  assert.equal(r.code, 0, r.erro);
});

test('a main não é barrada por si mesma', () => {
  // Depois do merge, a main carrega o bump que a branch trouxe.
  const r = rodar({
    GUARDA_BUMP_BRANCH: 'main',
    GUARDA_BUMP_ARQUIVOS: MUDA_ASSET,
    GUARDA_BUMP_VERSAO_BRANCH: '2.12.50',
    GUARDA_BUMP_VERSAO_MAIN: '2.12.50',
  });
  assert.equal(r.code, 0, r.erro);
});

test('sem conseguir ler a versão da main, NÃO inventa veredito', () => {
  /* Origin inacessível, ref ausente, clone raso. Barrar aqui transformaria
     uma falha de leitura em bloqueio de push, e o hook viraria o problema. */
  const r = rodar({
    GUARDA_BUMP_BRANCH: 'feat/qualquer',
    GUARDA_BUMP_ARQUIVOS: MUDA_ASSET,
    GUARDA_BUMP_VERSAO_BRANCH: VERSAO_REAL,
    GUARDA_BUMP_VERSAO_MAIN: '',
  });
  assert.equal(r.code, 0, 'falha de leitura não pode virar bloqueio');
  assert.match(r.erro, /não consegui ler a versão/);
});

test('com a versão bumpada, exige que ela tenha chegado nos seis pontos', () => {
  /* Invariante local, cobrado de graça no último ponto antes do dano: a
     versão da branch é lida de js/version.js, mas os outros cinco pontos são
     conferidos na árvore REAL — então uma versão inventada não bate em nenhum. */
  const r = rodar({
    GUARDA_BUMP_BRANCH: 'feat/qualquer',
    GUARDA_BUMP_ARQUIVOS: MUDA_ASSET,
    GUARDA_BUMP_VERSAO_BRANCH: '9.99.99',
    GUARDA_BUMP_VERSAO_MAIN: '2.12.50',
  });
  assert.equal(r.code, 1, 'versão que não chegou nos seis pontos tem de barrar');
  assert.match(r.erro, /não chegou em/);
});

test('o hook é executável — senão o git o ignora em silêncio', () => {
  const fs = require('node:fs');
  const modo = fs.statSync(HOOK).mode & 0o111;
  assert.ok(modo, 'sem bit de execução, o git pula o hook sem avisar');
});
