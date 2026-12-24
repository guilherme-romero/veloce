'use strict';
/* `todayISO()` do bikes.js sombreava a fonte única (#347).
 *
 * A #151 extraiu `Utils.dataLocalISO` como fonte única de "YYYY-MM-DD no fuso
 * local" e migrou `storage.js:558`, que expõe a função como `todayISO()` global
 * (e como `window.tbToday`). O `js/bikes.js` tinha uma HOMÔNIMA local, dentro do
 * seu IIFE, com `new Date().toISOString().slice(0,10)` — UTC.
 *
 * Então os 14 usos chamavam o nome certo e recebiam a implementação errada: o
 * sombreamento anulava a #151 dentro deste arquivo sem deixar rastro nenhum. Das
 * 21h à meia-noite em São Paulo (UTC−3), `activeSince` e `dataInstall` nasciam
 * no DIA SEGUINTE — e aqui, ao contrário do "Marcar treino" (#346), não há
 * validação que rejeite data futura: grava em silêncio, e o km do dia pode ficar
 * de fora da bike.
 *
 * A correção foi APAGAR a local: os 14 call sites passaram a resolver na global
 * já correta, sem que nenhum deles precisasse ser tocado.
 *
 * ⚠️ TZ fixo antes do require — em TZ=UTC (o default de container) este bug
 * desaparece, e o teste passaria vazio sem provar nada.
 */
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');

// 22h30 de 22/12 em São Paulo = 01h30 de 23/12 em UTC.
const NOITE = new Date(2026, 11, 22, 22, 30, 0);
const DIA_LOCAL = '2026-12-22';
const DIA_UTC   = '2026-12-23';

global.window = global.window || {};
require(path.join(RAIZ, 'js', 'utils.js'));

/* A global que `storage.js:558` define. Reproduzida aqui com o MESMO corpo —
   carregar storage.js inteiro arrastaria localStorage e migrações. O teste de
   `tests/data-local-iso.test.js` é quem guarda o corpo dela. */
global.todayISO = () => global.window.Utils.dataLocalISO(new Date());
global.esc = (s) => String(s == null ? '' : s);
global.escAttr = (s) => String(s == null ? '' : s);

let abertos = [];
global.Modals = { open: (cfg) => abertos.push(cfg), close: () => {} };
global.toast = () => {};
global.document = { getElementById: () => null };
global.Storage = { getBikes: () => [], getActivities: () => [] };

require(path.join(RAIZ, 'js', 'bikes.js'));
const Bikes = global.window.Bikes;

function valorDoCampo(bodyHTML, id) {
  const re = new RegExp(`id="${id}"[^>]*value="([^"]*)"`);
  return (bodyHTML.match(re) || [])[1];
}

test.beforeEach(() => { abertos = []; });

test('às 22h30 a bike nova nasce com activeSince no dia LOCAL', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOITE.getTime() });

  // Confirma que o instante está mesmo na janela do defeito.
  assert.strictEqual(new Date().toISOString().slice(0, 10), DIA_UTC);

  Bikes.openBikeModal(null);

  assert.strictEqual(abertos.length, 1);
  const v = valorDoCampo(abertos[0].bodyHTML, 'b-active-since');
  assert.strictEqual(v, DIA_LOCAL,
    'com a homônima local de volta, aqui apareceria o dia seguinte — e nada rejeitaria');
  assert.notStrictEqual(v, DIA_UTC);
});

test('o nome todayISO resolve na global, não numa cópia do arquivo', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOITE.getTime() });

  // Troca a global por uma sentinela: se bikes.js tivesse implementação própria,
  // o campo ignoraria esta troca. É a prova direta de que o sombreamento acabou.
  const original = global.todayISO;
  global.todayISO = () => '1999-01-01';
  try {
    Bikes.openBikeModal(null);
    assert.strictEqual(valorDoCampo(abertos[0].bodyHTML, 'b-active-since'), '1999-01-01',
      'o arquivo precisa consumir a fonte única, não uma homônima local');
  } finally {
    global.todayISO = original;
  }
});

// ── Guarda de CLASSE, para todo o frontend ────────────────────────────
test('só storage.js define todayISO — ninguém mais pode sombrear a fonte única', () => {
  const arquivos = [];
  (function varre(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'lib') varre(p); }
      else if (e.name.endsWith('.js')) arquivos.push(p);
    }
  })(path.join(RAIZ, 'js'));

  /* A guarda mira IMPLEMENTAÇÃO, não uso. `const todayISO = tbToday()` em
     `rides.js` e `utils.js` é uma variável local recebendo o valor da fonte
     única — é o padrão CERTO, e a primeira versão desta guarda os acusou por
     engano. Idem o parâmetro `todayISO` de `rides-schedule.js`. O que não pode
     existir é outra `function todayISO()`, porque ela SOMBREIA a global dentro
     do arquivo, que é como a #347 anulou a #151 em silêncio. */
  const implementam = [];
  const ligamAUTC = [];
  for (const f of arquivos) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(RAIZ, f);
    if (/\bfunction\s+todayISO\s*\(/.test(src)) implementam.push(rel);
    // `const todayISO = …toISOString…` seria o mesmo defeito com outra sintaxe.
    if (/\b(?:const|let|var)\s+(?:todayISO|tbToday)\s*=[^;\n]*toISOString/.test(src)) ligamAUTC.push(rel);
  }
  assert.deepStrictEqual(implementam, ['js/storage.js'],
    `"hoje" tem de ter UMA implementação (#151/#347); também implementam: ${implementam.join(', ')}`);
  assert.deepStrictEqual(ligamAUTC, [],
    `ligação de "hoje" resolvendo em UTC: ${ligamAUTC.join(', ')}`);
});

test('nenhuma definição de "hoje" no frontend resolve em UTC', () => {
  const src = fs.readFileSync(path.join(RAIZ, 'js', 'storage.js'), 'utf8');
  const corpo = src.slice(src.indexOf('function todayISO'), src.indexOf('function todayISO') + 200);
  assert.ok(/Utils\.dataLocalISO/.test(corpo), 'a fonte única tem de usar dataLocalISO');
  assert.ok(!/toISOString/.test(corpo), 'a fonte única não pode voltar a resolver em UTC');
});
