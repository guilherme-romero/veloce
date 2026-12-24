'use strict';
/* FC máxima: uma regra, quatro pontas (#348).
 *
 * Havia QUATRO implementações. Duas delas — os Perfis desktop e mobile —
 * ignoravam `user.fcMax`, que o servidor ACEITA (`routes/profile.js:53`),
 * enquanto o núcleo e o relatório o respeitavam. O mesmo atleta via até três
 * valores, e o mais grave: **as zonas exibidas no Perfil não eram as que geraram
 * o TSS, o CTL e a sugestão de treino**.
 *
 * O desktop ainda refinava pelo pico da Garmin (`Math.max(fórmula, pico)`) e
 * recalculava as zonas na tela — zonas que nenhum cálculo do app usava.
 *
 * ⚠️ O que esta correção NÃO faz, de propósito: usar o pico no cálculo. Isso
 * mudaria TSS, CTL e TSB retroativamente, o que é decisão de produto e não
 * refactor. O pico virou INFORMAÇÃO, com a saída exata nas mãos do usuário —
 * salvar o valor em `FC máx` faz o núcleo inteiro passar a usá-lo.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
if (!global.window) global.window = {};
require(path.join(RAIZ, 'js', 'utils.js'));
require(path.join(RAIZ, 'js', 'core', 'metrics.js'));
const Metrics = global.window.Metrics;

/** Idade controlada: 45 anos em 2026 → 220-45 = 175. */
const USER_SEM_FCMAX = { dataNascimento: '1981-06-15' };
const USER_COM_FCMAX = { dataNascimento: '1981-06-15', fcMax: 188 };

test('o núcleo respeita user.fcMax quando salvo', () => {
  assert.strictEqual(Metrics.calcFCMax(USER_COM_FCMAX), 188);
});

test('sem fcMax salvo, o núcleo estima 220 − idade', () => {
  const esperado = 220 - (new Date().getFullYear() - 1981 - (new Date() < new Date(new Date().getFullYear(), 5, 15) ? 1 : 0));
  assert.strictEqual(Metrics.calcFCMax(USER_SEM_FCMAX), esperado);
});

test('sem data de nascimento e sem fcMax, devolve null — não um número inventado', () => {
  assert.strictEqual(Metrics.calcFCMax({}), null);
});

// ── As quatro pontas consomem a MESMA regra ───────────────────────────

test('o Perfil (desktop e mobile) não calcula FC máxima por conta própria', () => {
  const perfil = fs.readFileSync(path.join(RAIZ, 'js', 'profile.js'), 'utf8');
  const { semComentarios } = require('./sem-comentarios.js');
  const codigo = semComentarios(perfil);

  // A fórmula crua não pode mais aparecer como decisão própria do Perfil…
  assert.ok(!/return\s+age\s*>\s*0\s*\?\s*220\s*-\s*age/.test(codigo),
    'a cópia da fórmula voltou ao Perfil (#348)');
  // …e a função tem de delegar ao núcleo.
  assert.match(codigo, /window\.Metrics\.calcFCMax\(user\)/);
});

test('o relatório usa o núcleo, não uma quarta cópia', () => {
  const { semComentarios } = require('./sem-comentarios.js');
  const rep = semComentarios(fs.readFileSync(path.join(RAIZ, 'server', 'routes', 'report.js'), 'utf8'));
  assert.match(rep, /window\.Metrics\.calcFCMax\(u\)/);
  assert.ok(!/220\s*-\s*_idade\(/.test(rep), 'a conta inline do relatório voltou');
});

test('o mobile passa o USER, não a idade — era o que fazia fcMax ser ignorado', () => {
  const { semComentarios } = require('./sem-comentarios.js');
  const mob = semComentarios(fs.readFileSync(path.join(RAIZ, 'js', 'mobile', 'profile-mobile.js'), 'utf8'));
  const chamadas = [...mob.matchAll(/calcFCMax\(([^)]*)\)/g)].map((m) => m[1].trim());
  assert.ok(chamadas.length >= 2, `esperava as duas chamadas, achei ${chamadas.length}`);
  for (const arg of chamadas) {
    assert.strictEqual(arg, 'user', `calcFCMax(${arg}) — com a idade, user.fcMax some`);
  }
});

// ── O pico informa, não decide ────────────────────────────────────────

test('o pico da Garmin NÃO reescreve mais a FC máxima', () => {
  const { semComentarios } = require('./sem-comentarios.js');
  const perfil = semComentarios(fs.readFileSync(path.join(RAIZ, 'js', 'profile.js'), 'utf8'));
  assert.ok(!/Math\.max\(calcFCMax\([^)]*\),\s*Math\.round\(maxObs\)\)/.test(perfil),
    'o Math.max(fórmula, pico) voltou — e com ele as zonas que nenhum cálculo usa');
  assert.match(perfil, /mostrarPicoObservado\(/,
    'o pico tem de continuar sendo MOSTRADO; o que mudou é não decidir');
  // A faixa plausível (120–230) continua filtrando ruído de sensor.
  assert.match(perfil, /maxObs >= 120 && maxObs <= 230/);
});

test('a mensagem do pico diz COMO adotá-lo, quando ele é maior', () => {
  /* Sem isso a correção só tiraria informação da tela: o usuário veria um número
     menor e nenhuma explicação. A saída é exata — salvar em `FC máx` faz o
     núcleo inteiro usar o valor, porque é a primeira coisa que calcFCMax olha. */
  const perfil = fs.readFileSync(path.join(RAIZ, 'js', 'profile.js'), 'utf8');
  const fn = perfil.slice(perfil.indexOf('function mostrarPicoObservado'), perfil.indexOf('async function refineFcMaxFromGarmin'));
  assert.match(fn, /FC máx/, 'a mensagem tem de nomear o campo que resolve');
  assert.match(fn, /pico > \(fcmEfetiva \|\| 0\)/, 'só sugere quando o pico é maior');
});
