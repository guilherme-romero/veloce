'use strict';
/* O pré-cache busca o que a página PEDE (#229, v2.12.42).
 *
 * Até a v2.12.41 o `SHELL` listava URLs nuas (`./js/app.js`) e o HTML pedia
 * versionadas (`./js/app.js?v=2.12.41`). O handler de asset casa com
 * `caches.match(req)` **sem** `ignoreSearch`, então o que o install guardava
 * nunca era servido: 84 das 103 entradas, 1.189 KB de 2.027 KB.
 *
 * Medido com `tests/sw-offline.js` antes do conserto: offline o app subia, mas
 * não era o SHELL que o sustentava — era o cache HTTP do navegador (nginx:
 * `expires 7d; immutable`) atendendo o `fetch()` do SW. Isolado o cache HTTP,
 * sobrava o HTML cru: `APP_VERSION` null, 7 requisições em `ERR_FAILED`.
 *
 * O conserto versiona o pré-cache. Este arquivo guarda a parte que um humano
 * não revisa de novo a cada release: a CLASSIFICAÇÃO. Quem é pedido com `?v=`
 * tem de ser pré-cacheado com `?v=`; quem é pedido nu tem de ficar nu — ou o
 * peso morto volta, agora do outro lado. E a asserção vem do HTML, não de uma
 * lista copiada aqui, senão as duas divergem juntas.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { lerShell, semQuery, RAIZ } = require('./shell-sw.js');

const HTMLS = ['index.html', 'login.html', 'mobile.html'];
const sw = lerShell();

/* Como cada HTML pede cada arquivo. Um mesmo caminho pode aparecer das duas
   formas (o favicon é o caso real: `<link>` com `?v=`, manifests nus). */
function pedidosDoHtml() {
  const comV = new Set(); const nu = new Set();
  for (const h of HTMLS) {
    const t = fs.readFileSync(path.join(RAIZ, h), 'utf8');
    for (const m of t.matchAll(/(?:src|href)="\.?\/?([^":]+?)(\?v=[^"]*)?"/g)) {
      (m[2] ? comV : nu).add(m[1]);
    }
  }
  return { comV, nu };
}
const html = pedidosDoHtml();
const precacheSet = new Set(sw.precache.map((u) => u.replace(/^\.\//, '')));

test('tudo que o HTML pede com ?v= está no pré-cache COM ?v=', () => {
  // É a asserção central da #229. Sem ela, uma entrada nova no SHELL entra nua
  // e vira peso morto sem ninguém perceber — foi exatamente o que aconteceu.
  const faltando = sw.arquivos
    .map((u) => u.replace(/^\.\//, ''))
    .filter((rel) => html.comV.has(rel) && !precacheSet.has(rel + '?v=' + sw.versao));
  assert.deepEqual(faltando, [], 'pedidas com ?v= e pré-cacheadas de outra forma');
});

/* A asserção de cima percorre o SHELL e só olha o que JÁ está lá, então um
   arquivo que o HTML pede e que ninguém pôs no SHELL é invisível para ela.
   Descoberto na #203: tirei `js/core/air-quality.js` do SHELL de propósito e a
   suíte inteira passou. É a #229 pelo avesso — o arquivo não fica como peso
   morto no cache, fica FORA dele, e o app perde o offline daquele arquivo em
   silêncio. A regra do CLAUDE.md ("arquivo novo em js/ vai para o SHELL")
   existia; o que faltava era alguém conferindo.

   `assets.test.js` cobre essa direção só para `js/lib/`. Aqui é para tudo. */
test('tudo que o HTML pede com ?v= ESTÁ no SHELL — a direção contrária', () => {
  const fora = [...html.comV].filter((rel) => !sw.arquivos.includes('./' + rel));
  assert.deepEqual(fora, [], 'pedidas pelo HTML e ausentes do SHELL: não entram no pré-cache');
});

test('tudo que é pedido NU continua nu no pré-cache', () => {
  // O outro lado do erro. O ícone do push (`showNotification` pede
  // `./icons/icon-192.png` sem versão), as webfonts do `url()` do CSS e as
  // libs que o lazy-lib.js injeta não levam `?v=` — versioná-las traria o
  // peso morto de volta, só invertido.
  const quebradas = [...html.nu]
    .filter((rel) => sw.arquivos.includes('./' + rel) || rel === '')
    .filter((rel) => !precacheSet.has(rel));
  assert.deepEqual(quebradas, [], 'pedidas nuas e pré-cacheadas só com ?v=');
});

test('o fallback de navegação casa por NOME, então os HTML ficam nus', () => {
  // `caches.match('./index.html')` no .catch do handler de navegação. Se o
  // HTML entrar versionado, o fallback offline não acha nada e a navegação
  // morre — quebra pior que a da #229, e silenciosa online.
  for (const alvo of ['./', './index.html', './mobile.html', './login.html']) {
    assert.ok(sw.nuas.includes(alvo), `${alvo} tem de estar em SHELL_NU`);
  }
  assert.match(sw.fonte, /caches\.match\(\s*\n?\s*url\.pathname\.endsWith\('\/mobile\.html'\)/,
    'o fallback por variante continua casando por nome');
});

test('o install busca PRECACHE, não o SHELL nu', () => {
  // A regressão de um caractere: trocar PRECACHE por SHELL aqui desfaz tudo
  // sem erro nenhum, porque as duas listas existem e as duas servem 200.
  assert.match(sw.fonte, /cache\.addAll\(PRECACHE\)/,
    'cache.addAll tem de receber PRECACHE (#229)');
});

test('o ?v= do pré-cache bate com o APP_VERSION e com o ?v= dos três HTML', () => {
  // O bump mora em cinco lugares, e um esquecido aqui faz o pré-cache buscar
  // `?v=` de outra release: 200 do nginx, cache inteiro inútil, zero erro.
  const appVersion = (fs.readFileSync(path.join(RAIZ, 'js', 'version.js'), 'utf8')
    .match(/APP_VERSION\s*=\s*'([^']+)'/) || [])[1];
  assert.equal(sw.versao, appVersion, 'CACHE_VERSION e APP_VERSION têm de bater');
  for (const h of HTMLS) {
    const t = fs.readFileSync(path.join(RAIZ, h), 'utf8');
    const versoes = new Set([...t.matchAll(/\?v=([0-9][^"']*)/g)].map((m) => m[1]));
    assert.deepEqual([...versoes], [sw.versao], `${h} pede outra versão`);
  }
});

test('o backend também: package.json E package-lock.json batem com o APP_VERSION', () => {
  /* ⚠️ Este caso existe porque o `package-lock.json` derivou TRÊS vezes
     (v2.12.23, v2.12.24 e o ciclo da v2.12.50–52, em que as três releases
     subiram com o lock em 2.12.49) enquanto os cinco lugares de cima nunca
     erraram uma. A diferença entre eles não é cuidado: é que os de cima têm
     o teste acima e o lock não tinha nenhum.

     Nada disso chega à borda — o lock não é servido e nenhuma dependência
     muda com o bump —, então o custo é só confiança no número: `npm ls`, o
     `/api/version` e qualquer diagnóstico passam a contar duas histórias
     sobre a mesma release. Barato de travar, e é a quarta recorrência que
     este teste existe para não acontecer. */
  const appVersion = (fs.readFileSync(path.join(RAIZ, 'js', 'version.js'), 'utf8')
    .match(/APP_VERSION\s*=\s*'([^']+)'/) || [])[1];

  const pkg = JSON.parse(fs.readFileSync(path.join(RAIZ, 'server', 'package.json'), 'utf8'));
  assert.equal(pkg.version, appVersion, 'server/package.json ficou atrás do bump');

  // O lock traz a versão em DOIS lugares — a raiz e o pacote `""` — e
  // esquecer o segundo é o modo de falha real: `npm ci` não reclama, e
  // `npm version` mexe nos dois, mas um `sed` desatento só pega o primeiro.
  const lock = JSON.parse(fs.readFileSync(path.join(RAIZ, 'server', 'package-lock.json'), 'utf8'));
  assert.equal(lock.version, appVersion, 'server/package-lock.json (raiz) ficou atrás do bump');
  assert.equal(lock.packages[''].version, appVersion,
    'server/package-lock.json (packages[""]) ficou atrás do bump — são DOIS lugares no mesmo arquivo');
});

test('quem é pedido nu FORA do HTML também fica nu (manifest, CSS, lazy-lib)', () => {
  // O HTML não é o único requerente, e foi por isso que a primeira versão
  // desta suíte deixou passar uma mutação: tirar `./icons/icon-192.png` do
  // SHELL_NU não quebrava nada visível aqui, mas é o ícone que o
  // `showNotification` pede NU — e o `url()` do CSS e o `lazy-lib.js` têm o
  // mesmo problema. As fontes dos pedidos nus são lidas de onde eles moram.
  const nus = new Set();
  for (const m of ['manifest.json', 'manifest-mobile.json']) {
    const j = JSON.parse(fs.readFileSync(path.join(RAIZ, m), 'utf8'));
    for (const i of j.icons || []) nus.add(i.src.replace(/^\.?\//, ''));
  }
  for (const css of sw.arquivos.filter((u) => u.endsWith('.css'))) {
    const dir = path.dirname(semQuery(css));
    const t = fs.readFileSync(path.join(RAIZ, semQuery(css)), 'utf8');
    for (const m of t.matchAll(/url\(['"]?([^'")#]+)['"]?\)/g)) {
      if (/^(data:|https?:)/.test(m[1])) continue;
      nus.add(path.posix.normalize(path.posix.join(dir, m[1])));
    }
  }
  // O SW pede o ícone do push sem versão, e o lazy-lib.js injeta as libs.
  // ⚠️ No SW, só o CÓDIGO conta: varrer o arquivo inteiro recolhia as próprias
  // entradas do SHELL como se fossem pedidos nus, e o teste acusava três
  // favicons que ninguém pede assim. O corte é no início do install.
  const corpos = [sw.fonte.slice(sw.fonte.indexOf('/* ── INSTALL')),
    fs.readFileSync(path.join(RAIZ, 'js', 'core', 'lazy-lib.js'), 'utf8')];
  for (const t of corpos) {
    for (const m of t.matchAll(/'((?:\.\/)?(?:icons|js\/lib)\/[^']+)'/g)) {
      nus.add(m[1].replace(/^\.?\//, ''));
    }
  }

  const quebradas = [...nus]
    .filter((rel) => sw.arquivos.includes('./' + rel))
    .filter((rel) => !precacheSet.has(rel));
  assert.deepEqual(quebradas, [], 'pedidas nuas fora do HTML e pré-cacheadas só com ?v=');
});

test('SHELL_NU não lista caminho que saiu do SHELL', () => {
  // Entrada renomeada ou removida deixa um nome órfão em SHELL_NU, e o arquivo
  // novo passa a ser versionado por omissão — silencioso nos dois sentidos.
  const orfas = sw.nuas.filter((u) => !sw.arquivos.includes(u));
  assert.deepEqual(orfas, [], 'em SHELL_NU e fora do SHELL');
});

test('o pré-cache não tem URL repetida e cobre o SHELL inteiro', () => {
  assert.equal(sw.precache.length, new Set(sw.precache).size, 'URL repetida no pré-cache');
  assert.equal(sw.precache.length, sw.arquivos.length + sw.ambos.length);
  // `cache.addAll` é ATÔMICO: toda URL daqui tem de existir em disco, com ou
  // sem query, ou o pré-cache INTEIRO cai (é a lição da #175).
  for (const u of sw.precache) {
    const rel = semQuery(u);
    if (rel === '') continue;                       // './' é a navegação, não arquivo
    assert.ok(fs.existsSync(path.join(RAIZ, rel)), `pré-cache aponta para ${rel}, que não existe`);
  }
});

test('o ignoreSearch segue fora do handler de asset', () => {
  // Caminho descartado de propósito na #229: serviria as cópias nuas, e as da
  // borda estavam velhas (`version.js` em 2.12.24 com o app em 2.12.40). Se
  // alguém "resolver" o casamento de URL por aí, este teste avisa.
  const handler = sw.fonte.slice(sw.fonte.indexOf('// Para outros assets'));
  assert.ok(!/ignoreSearch/.test(handler),
    'ignoreSearch no handler de asset volta a servir as cópias nuas velhas');
});
