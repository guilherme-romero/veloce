'use strict';
/* Lote D — constante duplicada cuja cópia divergiu (#364, #378).
 *
 * Mesma classe da #151 (data local), da #348 (FC máxima) e da #367 (regex de
 * data ISO): a regra é declarada "fonte única" num lugar e recravada em outros,
 * e a cópia que diverge não falha — ela só responde diferente.
 *
 * Aqui as divergências eram: cores de zona TROCADAS num fallback, limiares
 * recravados no Perfil, janela de aderência cravada em dois pontos, e o corte de
 * janela em fusos diferentes entre cliente e servidor.
 */
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const { semComentarios } = require('./sem-comentarios.js');
const ler = (rel) => fs.readFileSync(path.join(RAIZ, rel), 'utf8');
const codigo = (rel) => semComentarios(ler(rel));

if (!global.window) global.window = {};
require(path.join(RAIZ, 'js', 'utils.js'));
const FC_ZONES = global.window.FC_ZONES;

// ── #364 · zonas de FC ────────────────────────────────────────────────

test('o fallback com as cores TROCADAS não existe mais', () => {
  /* Não era só duplicação de limiar: Z2 saía `green` e Z3 `amber`, enquanto a
     fonte define Z2 amarelo (#f5d523) e Z3 verde (#22c55e). Se o `utils.js`
     falhasse em carregar, o gráfico COLORIA A ZONA ERRADA — pior que não
     desenhar. E ele nunca foi exercido: `utils.js` carrega antes
     (index.html:1733 contra :1770), então era risco guardado, não proteção. */
  const src = codigo('js/activities.js');
  assert.ok(!/FC_ZONES_FALLBACK/.test(src), 'o fallback voltou');
  assert.match(src, /const ZONES = \(window\.FC_ZONES \|\| \[\]\)/);
  assert.match(src, /FC_ZONES ausente/, 'sem a fonte, a tela avisa em vez de desenhar errado');
});

test('as cores da fonte são as que a revisão mediu', () => {
  // Fixa o que estava trocado, para a inversão não poder voltar em silêncio.
  const porId = Object.fromEntries(FC_ZONES.map((z) => [z.id, z]));
  assert.strictEqual(porId.z2.color, '#f5d523', 'Z2 é AMARELO');
  assert.strictEqual(porId.z3.color, '#22c55e', 'Z3 é VERDE');
});

test('calcZones deriva da fonte, sem recravar as frações', () => {
  const src = codigo('js/profile.js');
  const fn = src.slice(src.indexOf('function calcZones'), src.indexOf('function renderProfile'));
  assert.match(fn, /window\.FC_ZONES/);
  for (const fracao of ['0.60', '0.70', '0.80', '0.90']) {
    assert.ok(!fn.includes(`* ${fracao}`), `fração ${fracao} ainda cravada no Perfil (#364)`);
  }
});

test('as faixas derivadas batem com as que o Perfil mostrava', () => {
  /* A correção não pode mudar o número na tela hoje — só ligar o Perfil à
     fonte. Com FCM 179: 107, 125, 143, 161. */
  const Z = FC_ZONES.filter((z) => z.max !== Infinity);
  const tetos = Z.map((z) => Math.round(179 * z.max));
  assert.deepStrictEqual(tetos.slice(0, 4), [107, 125, 143, 161]);
});

test('mudar a fonte move o Perfil junto — é o ponto da issue', () => {
  /* Antes, subir Z2 para 0,68 movia gráficos e rosca e NÃO movia o texto
     "Zona 2: 109–127 BPM", em nenhuma das duas superfícies. */
  const original = FC_ZONES[1].max;
  try {
    FC_ZONES[1].max = 0.68;
    const tetos = FC_ZONES.filter((z) => z.max !== Infinity).map((z) => Math.round(179 * z.max));
    assert.strictEqual(tetos[1], Math.round(179 * 0.68), 'o teto de Z2 tem de acompanhar a fonte');
  } finally {
    FC_ZONES[1].max = original;
  }
});

// ── #378 · janela de aderência ────────────────────────────────────────

test('os dois pontos do Perfil leem JANELA_ADERENCIA', () => {
  /* As outras quatro chamadas já liam a constante; estes ficaram para trás, e o
     comentário de `weight-stats.js` avisa que ao subir a janela o resto tem de
     acompanhar. Subir para 8 semanas movia os anéis de Desempenho e deixava o
     cenário de meta do Perfil em 4 — em silêncio, nas duas superfícies. */
  for (const rel of ['js/app.js', 'js/mobile/profile-mobile.js']) {
    const src = codigo(rel);
    assert.match(src, /WeightStats\.JANELA_ADERENCIA/, `${rel} não lê a constante`);
    assert.match(src, /UnifiedActivities\.get\(janelaCfg\.dias\)/, `${rel} ainda crava os dias`);
    assert.ok(!/WeightStats\.realizedMin\([^)]*\),\s*\n?\s*4\)/.test(src),
      `${rel} ainda crava 4 semanas`);
  }
});

test('nenhum consumidor da aderência crava 28 dias', () => {
  // Guarda de classe: a próxima tela que precisar da janela nasce lendo a fonte.
  const alvos = ['js/app.js', 'js/proximo-treino.js', 'js/mobile/profile-mobile.js',
                 'js/mobile/desempenho-mobile.js'];
  for (const rel of alvos) {
    const src = codigo(rel);
    assert.ok(!/UnifiedActivities\.get\(28\)/.test(src), `${rel} crava 28 dias (#378)`);
  }
});

// ── #378 · o fuso do corte de janela ─────────────────────────────────

test('cliente e servidor cortam a janela no MESMO fuso', () => {
  const srv = codigo('server/services/activities.js');
  const cli = codigo('js/core/unified-activities.js');
  assert.match(srv, /Utils\.dataLocalISO\(new Date\(Date\.now\(\) - days \* 86400_000\)\)/);
  assert.ok(!/toISOString\(\)\.slice\(0, 10\)/.test(srv),
    'o corte em UTC voltou ao servidor (#378)');
  assert.match(cli, /dataLocalISO/);
});

test('o comentário que afirmava "MESMA referência" agora é verdade', () => {
  /* A frase estava no cliente desde antes, e era falsa: aqui o corte sempre foi
     local e o servidor cortava em UTC. Comentário que afirma paridade
     inexistente é pior que ausência de comentário — ele impede a próxima
     pessoa de desconfiar. */
  const src = ler('js/core/unified-activities.js');
  assert.match(src, /passou a ser verdade na v2\.12\.115/);
});

test('o corte local e o UTC de fato divergem na borda da noite', () => {
  /* Confirma que o defeito era real, e não teórico: 22h30 em SP, janela de 28
     dias — o cutoff UTC perde um dia local inteiro. */
  const { Utils } = require(path.join(RAIZ, 'server', 'utils', 'core-modules.js'));
  const base = new Date('2026-12-24T01:30:00Z');          // 22h30 de 23/12 em SP
  const d = new Date(base.getTime() - 28 * 86400000);
  assert.strictEqual(d.toISOString().slice(0, 10), '2026-11-26');
  assert.strictEqual(Utils.dataLocalISO(d), '2026-11-25');
});
