/* ═══════════════════════════════════════════════════════════════════════
   SHELL-SW — leitor único do pré-cache declarado em service-worker.js.

   O SW é script de browser (usa `self`), então não dá para `require` nele:
   quem quer saber o que o install busca lê o FONTE. Isso já era feito em
   quatro lugares com quatro regexes parecidas (`pwa.js`, `shell-publico.js`,
   `assets.test.js`, `sw-offline.js`), e desde a #229 a conta deixou de ser
   "o array SHELL": o que o install pede é o SHELL com `?v=` em tudo que as
   páginas pedem versionado. Uma cópia da regra por consumidor era convite
   para elas divergirem — e a que divergisse passaria a testar outra coisa.

   `arquivos` são os caminhos em disco (é o que `assets.test.js` precisa);
   `precache` são as URLs que o `cache.addAll` realmente busca.
═══════════════════════════════════════════════════════════════════════ */
'use strict';
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');

function lista(fonte, nome, abre = '\\[', fecha = '\\]') {
  const m = fonte.match(new RegExp('const ' + nome + '\\s*=\\s*(?:new Set\\()?' + abre + '([\\s\\S]*?)' + fecha));
  if (!m) return null;
  // ⚠️ Linha de comentário fora: a primeira versão deste leitor extraía
  // qualquer coisa entre aspas, e uma entrada COMENTADA continuava contando.
  // Numa prova de mutação eu comentei './index.html' e o teste que deveria
  // reprovar passou — porque o leitor ainda a via. Comentário explicativo com
  // caminho entre aspas é comum neste arquivo, então isso não é hipótese.
  const corpo = m[1].split('\n').filter((l) => !/^\s*\/\//.test(l)).join('\n');
  return [...corpo.matchAll(/'([^']+)'/g)].map((x) => x[1]);
}

function lerShell() {
  const fonte = fs.readFileSync(path.join(RAIZ, 'service-worker.js'), 'utf8');

  const versaoCache = (fonte.match(/const CACHE_VERSION = '([^']+)'/) || [])[1];
  if (!versaoCache) throw new Error('CACHE_VERSION não encontrado em service-worker.js');
  const versao = versaoCache.replace(/^v/, '');

  const arquivos = lista(fonte, 'SHELL');
  const nuas = lista(fonte, 'SHELL_NU');
  const ambos = lista(fonte, 'SHELL_AMBOS') || [];
  if (!arquivos) throw new Error('array SHELL não encontrado em service-worker.js');
  if (!nuas) throw new Error('SHELL_NU não encontrado — o SHELL voltou a ser todo nu? (#229)');

  const nuSet = new Set(nuas);
  const precache = [
    ...arquivos.map((u) => (nuSet.has(u) ? u : u + '?v=' + versao)),
    ...ambos,
  ];

  return { versaoCache, versao, arquivos, nuas, ambos, precache, fonte };
}

// `./js/app.js?v=2.12.42` → `js/app.js`. O caminho em disco, sem query: é o
// que vale para statSync e para deduzir extensão/Content-Type.
const semQuery = (u) => u.replace(/^\.\//, '').split('?')[0];

module.exports = { lerShell, semQuery, RAIZ };
