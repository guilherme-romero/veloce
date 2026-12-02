'use strict';
/* Classe de CSS sem nenhuma referência no HTML/JS (#209, complementa a #199).
 *
 * Medido em 02/12/2026: de 1.025 classes distintas, **73** não apareciam em
 * nenhum HTML nem JS. A maior parte é resíduo de features removidas — o bloco
 * `exercise-*`/`day-*` é do Workouts, retirado na #36.
 *
 * ⚠️ O MOTIVO DESTE TESTE EXISTIR, e não só de uma varredura manual: a lista
 * crua é ARMADILHA. Nomes de classe são compostos por variável em vários
 * pontos do código — `source-${a.fonte}` (js/home.js), `cal-act-${fonte}`,
 * `avatar-${tam}` — e sete das 73 estavam VIVAS por esse caminho. Apagar pela
 * lista teria matado os badges de fonte das atividades e os marcadores do
 * calendário, sem erro nenhum no console.
 *
 * Então a regra aqui tem duas partes:
 *   1. resolve prefixo composto automaticamente (varre `algo-${` e `'algo-' +`
 *      nas fontes), para classe nova desse tipo não precisar de allowlist;
 *   2. uma allowlist EXPLÍCITA, com motivo, para o que sobra.
 *
 * O que o teste protege: classe nova sem uso não entra calada, e a allowlist é
 * o lugar onde a exceção fica declarada em vez de esquecida.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');

function listar(dir, ext, acc = []) {
  for (const e of fs.readdirSync(path.join(RAIZ, dir), { withFileTypes: true })) {
    if (e.name === 'lib') continue;   // bibliotecas de terceiros
    const rel = path.join(dir, e.name);
    if (e.isDirectory()) listar(rel, ext, acc);
    else if (e.name.endsWith(ext)) acc.push(rel);
  }
  return acc;
}

/* Allowlist: classe que FICA no CSS sem referência direta, com o porquê.
   Toda entrada nova aqui precisa de motivo — é o ponto de a lista ser
   explícita. */
const PERMITIDAS = {
  'sr-only': 'utilitário de acessibilidade. Sem uso hoje, mas é convenção: '
           + 'sem ele, quem precisar reinventa inline e erra o clip.',
};

/* Prefixos de biblioteca: o CSS os estiliza, o markup vem de fora. */
const VENDOR = /^(leaflet|chartjs|fa-|swiper)/;

const CSS_FILES = listar('css', '.css').filter((f) => !f.includes('font-awesome'));
const FONTES = [
  ...fs.readdirSync(RAIZ).filter((f) => f.endsWith('.html')),
  ...listar('js', '.js'),
].map((f) => fs.readFileSync(path.join(RAIZ, f), 'utf8')).join('\n');

/** Prefixos que o código compõe em tempo de execução: `algo-${x}`, `'algo-' + x`. */
function prefixosDinamicos(fontes) {
  const out = new Set();
  for (const m of fontes.matchAll(/([a-zA-Z][\w-]*-)\$\{/g)) out.add(m[1]);
  for (const m of fontes.matchAll(/['"]([a-zA-Z][\w-]*-)['"]\s*\+/g)) out.add(m[1]);
  return [...out];
}

const DINAMICOS = prefixosDinamicos(FONTES);

function classesDe(css) {
  const semComentario = css.replace(/\/\*[\s\S]*?\*\//g, '');
  return [...new Set([...semComentario.matchAll(/\.([a-zA-Z][\w-]+)/g)].map((m) => m[1]))];
}

function usada(cls) {
  if (VENDOR.test(cls)) return true;
  if (PERMITIDAS[cls]) return true;
  if (FONTES.includes(cls)) return true;
  // Composta em runtime: basta o PREFIXO aparecer como template no código.
  return DINAMICOS.some((p) => cls.startsWith(p) && cls.length > p.length);
}

test('o resolvedor de prefixo dinâmico encontra os casos reais do projeto', () => {
  // Se esta asserção cair, o resolvedor parou de funcionar e o teste abaixo
  // viraria um gerador de falso positivo — pior que não ter teste.
  for (const p of ['source-', 'cal-act-', 'avatar-']) {
    assert.ok(DINAMICOS.includes(p), `prefixo ${p} deveria ser detectado como dinâmico`);
  }
  assert.ok(usada('source-garmin'), 'source-garmin é composta em js/home.js');
  assert.ok(usada('cal-act-strava'), 'cal-act-strava é composta no calendário');
  assert.ok(usada('avatar-sm'), 'avatar-sm é composta por tamanho');
});

test('nenhuma classe do CSS está sem referência no HTML/JS', () => {
  const orfas = [];
  for (const f of CSS_FILES) {
    const css = fs.readFileSync(path.join(RAIZ, f), 'utf8');
    for (const cls of classesDe(css)) {
      if (!usada(cls)) orfas.push(`${f}: .${cls}`);
    }
  }
  assert.deepEqual(orfas, [],
    `classe(s) de CSS sem nenhum uso — remova a regra, ou declare o motivo em `
    + `PERMITIDAS (tests/css-sem-uso.test.js):\n      ${orfas.join('\n      ')}`);
});

test('a allowlist não guarda classe que voltou a ser usada', () => {
  // Entrada obsoleta na allowlist esconde a próxima classe morta com o mesmo
  // nome. Se a classe voltou ao código, a exceção sai da lista.
  for (const cls of Object.keys(PERMITIDAS)) {
    assert.ok(!FONTES.includes(cls),
      `.${cls} voltou a ser usada no código — tire da allowlist`);
  }
});
