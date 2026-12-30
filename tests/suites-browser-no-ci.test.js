'use strict';
/* Toda suíte de navegador tem de estar no job `browser` do CI.
 *
 * O modo de falha que isto trava não é um bug de código: é uma suíte que
 * ninguém roda. As três suítes de Chromium do projeto existiam há meses e só
 * rodavam à mão, quando alguém lembrava. Ao ligá-las ao CI em 30/12/2026, a
 * `browser-treino-ia-mobile` falhou na primeira execução — e a causa era um
 * defeito no próprio `browser-setup.js` (`content-type` em requisição sem
 * corpo, 400 do Fastify antes de chegar à rota). Ficou invisível porque a
 * verificação dependia de memória humana.
 *
 * Criar `tests/browser-nova-coisa.js` e esquecer o workflow reproduz
 * exatamente isso. Aqui o esquecimento falha.
 *
 * ⚠️ Estas suítes NÃO terminam em `.test.js` de propósito: `node --test
 * tests/*.test.js` as executaria no job `tests`, que não tem Chromium. É por
 * isso que a varredura abaixo procura `browser-*.js` e não um padrão de teste.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const WF = path.join(RAIZ, '.github', 'workflows', 'syntax-check.yml');
const yml = fs.readFileSync(WF, 'utf8');

/** Suítes que exigem Chromium: as `browser-*.js` mais o orçamento de boot. */
function suitesDeNavegador() {
  const arquivos = fs.readdirSync(path.join(RAIZ, 'tests'))
    .filter((f) => f.startsWith('browser-') && f.endsWith('.js') && f !== 'browser-setup.js');
  return [...arquivos, 'boot-requests.js'];
}

test('existe um job dedicado a navegador', () => {
  assert.match(yml, /^ {2}browser:$/m, 'o job `browser` sumiu do workflow');
  assert.match(yml, /playwright install --with-deps chromium/,
    'sem --with-deps o launch falha com erro de .so que não diz o que falta');
});

test('toda suíte de navegador é executada pelo CI', () => {
  const faltando = suitesDeNavegador().filter((f) => !yml.includes(`tests/${f}`));
  assert.deepStrictEqual(faltando, [],
    `suíte de navegador fora do CI: ${faltando.join(', ')} — uma verificação que `
    + 'só existe quando alguém se lembra dela não é uma verificação');
});

test('o job de navegador é SEPARADO do job de testes rápidos', () => {
  /* Misturar os dois faria todo PR pagar ~40 s de instalação de Chromium, e a
     primeira reação a um CI lento é desligar o que parece supérfluo. */
  const jobTests = yml.slice(yml.indexOf('\n  tests:'), yml.indexOf('\n  browser:'));
  assert.ok(jobTests.length > 50, 'o job `tests` sumiu ou mudou de nome');
  assert.doesNotMatch(jobTests, /playwright install/,
    'o job rápido não pode instalar Chromium — ele roda em todo PR');
  assert.match(jobTests, /node --test tests\/\*\.test\.js/,
    'o job rápido continua sendo a suíte de node:test');
});

test('as suítes de navegador não são varridas pelo `node --test`', () => {
  // Se uma delas ganhar `.test.js`, o job `tests` tentaria rodá-la sem
  // Chromium e falharia por motivo nenhum.
  for (const f of suitesDeNavegador()) {
    assert.ok(!f.endsWith('.test.js'),
      `${f} terminaria varrido pelo job sem Chromium — renomeie para *.js simples`);
  }
});
