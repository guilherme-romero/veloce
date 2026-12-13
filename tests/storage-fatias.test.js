'use strict';
/* ═══════════════════════════════════════════════════════════════════════
   FATIAS DO STORAGE × QUEM AS CARREGA — guarda do BUG-103.

   Desde a #216 a coleção `weights` **não vem no boot**: o caminho crítico leva
   só `['profile', 'training-log', 'rides']` (js/app.js:694) e cada seção passou
   a pedi-la na entrada com `Storage.ensure(['weights'])`. `Storage.getWeights()`
   (js/storage.js:256) devolve um cache em MEMÓRIA — quando ninguém carregou a
   fatia, ele devolve `[]`, sem erro, sem log e sem rede.

   É o modo de falha mais caro que existe aqui: nada quebra. O Insights lia por
   esse caminho e nunca pedia a fatia, então quem abria `#/insights` direto via o
   gráfico Intensidade/kg achatado em zero; o export de CSV dizia "Nenhuma
   pesagem registrada" a quem tem 75; e o `exportJSON` gerava **arquivo de
   backup** com `weights: []`, defeito que só apareceria no dia de restaurar.

   Por isso a guarda é da CLASSE e não do caso: todo arquivo que lê a fatia tem
   de ter quem a carregue, e o pareamento fica escrito aqui — não na memória de
   quem mexeu por último. É estática de propósito; exercitar o caminho real
   exigiria browser, router e rede.
═══════════════════════════════════════════════════════════════════════ */
const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('node:fs');
const path   = require('node:path');
const { semComentarios } = require('./sem-comentarios.js');

const JS_DIR = path.join(__dirname, '..', 'js');

/* Arquivos que leem a fatia mas NÃO a carregam por conta própria, porque o
   router já garante na entrada da seção em que eles vivem. Cada exceção aponta
   o ramo exato: sem isso, "está coberto" vira crença. */
const COBERTOS_PELO_ROUTER = {
  'app.js':                      'renderAll/renderMiniReport — ramos `profile` (js/router.js:122-130) e `activities` (js/router.js:138-143)',
  'training-log.js':             'get90DayStats, chamado por renderMiniReport — ramo `activities` (js/router.js:138-143)',
  'comparative-performance.js':  'ramo `proximo-treino` (js/router.js:166-168)',
};

/** Varre js/ recursivamente (inclui js/core e js/mobile). */
function arquivosJS(dir) {
  const out = [];
  for (const entrada of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entrada.name);
    if (entrada.isDirectory()) { out.push(...arquivosJS(abs)); continue; }
    if (entrada.name.endsWith('.js') && !abs.includes(`${path.sep}lib${path.sep}`)) out.push(abs);
  }
  return out;
}

/** Carrega a fatia no próprio arquivo — `ensure(['weights'])` ou `load([…'weights'…])`. */
const RE_CARREGA = /\b(?:ensure|load)\(\s*\[[^\]]*['"]weights['"]/;
const RE_LE      = /\bgetWeights\s*\(/;

const lidos = arquivosJS(JS_DIR)
  // Comentário zerado: o JSDoc de js/core/weight-stats.js escreve
  // `@param weights — Storage.getWeights()` sem nunca chamar a função, e sem
  // isto a guarda cobrava `ensure` de um módulo puro que recebe a lista pronta.
  .map((abs) => ({ abs, rel: path.relative(JS_DIR, abs), src: semComentarios(fs.readFileSync(abs, 'utf8')) }))
  .filter((f) => RE_LE.test(f.src));

test('a varredura acha os leitores de `weights` — senão a guarda é vazia', () => {
  // Se um refactor renomear getWeights, este teste cai antes dos outros e diz
  // por quê, em vez de passar sem ter olhado nada.
  assert.ok(lidos.length >= 4,
    `esperado ao menos 4 leitores de getWeights() em js/, achei ${lidos.length}`);
});

for (const f of lidos) {
  test(`js/${f.rel}: lê a fatia \`weights\` e alguém a carrega`, () => {
    if (RE_CARREGA.test(f.src)) return;                   // carrega sozinho
    const motivo = COBERTOS_PELO_ROUTER[path.basename(f.rel)];
    assert.ok(motivo,
      `js/${f.rel} chama Storage.getWeights() mas não chama ensure/load(['weights']) ` +
      'e não está na lista de cobertos pelo router. Sem isso o cache vem VAZIO ' +
      'para quem entrar direto na seção — é o BUG-103. Carregue a fatia no ' +
      'módulo (preferido) ou acrescente a exceção com o ramo do router que a garante.');
  });
}

test('toda exceção da lista corresponde a um arquivo que realmente lê a fatia', () => {
  // Exceção órfã é pior que exceção faltando: ela envelhece em silêncio e passa
  // a autorizar um arquivo que não existe mais.
  const bases = new Set(lidos.map((f) => path.basename(f.rel)));
  for (const nome of Object.keys(COBERTOS_PELO_ROUTER)) {
    assert.ok(bases.has(nome),
      `a lista autoriza js/${nome}, mas ele não chama getWeights() — remova a exceção`);
  }
});
