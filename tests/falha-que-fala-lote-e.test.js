'use strict';
/* Lote E — a falha existe e o sistema segue como se não existisse (#373, #375,
 * #377).
 *
 * É a continuação do lote A (#349–#353), mas com uma diferença que importa: lá o
 * que se perdia era o DIAGNÓSTICO; aqui o que se grava é DADO ERRADO.
 *   • #377 — lista vazia por falha de rede virava plano de treino pedido ao LLM
 *     com CTL/ATL/TSB zerados, e esse plano VIRAVA O ATIVO. Chamada paga, insumo
 *     falso, nada denunciando.
 *   • #375 — o PUT do perfil falhava e o toast dizia "Perfil atualizado"; nos
 *     toggles, o checkbox ficava marcado sem o servidor ter gravado.
 *   • #373 — duas das três features que gastam IA não reportavam que a cascata
 *     só acertou DEPOIS de falhas (a lição da #163), e o push ia sem timeout.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const { semComentarios } = require('./sem-comentarios.js');
const codigo = (rel) => semComentarios(fs.readFileSync(path.join(RAIZ, rel), 'utf8'));

// ── #377 · insumo falso não vira plano ────────────────────────────────

test('a falha de rede PROPAGA em vez de virar lista vazia', () => {
  for (const rel of ['js/weekly-training-plan.js', 'js/mobile/treino-ia-mobile.js']) {
    const src = codigo(rel);
    assert.ok(!/UnifiedActivities\.get\(365\)\.catch\(\(\) => \(\{ items: \[\] \}\)\)/.test(src),
      `${rel}: o catch que fabrica lista vazia voltou (#377)`);
    assert.match(src, /await window\.UnifiedActivities\.get\(365\);/, rel);
  }
});

test('sem FC máxima, aborta antes de pagar a chamada', () => {
  /* `perfilCompleto` não exige `dataNascimento`, então este caso chega até o
     `montarInsumos`: `calcTSBMetrics` devolveria zeros e o plano sairia com os
     mesmos insumos falsos. */
  for (const rel of ['js/weekly-training-plan.js', 'js/mobile/treino-ia-mobile.js']) {
    const src = codigo(rel);
    /* Fatia a FUNÇÃO: comparar índices no arquivo inteiro compara com a primeira
       ocorrência de `calcTSBMetrics` em qualquer lugar, não com a do
       `montarInsumos` — foi assim que a primeira versão deste caso falhou com o
       código correto. */
    const fn = src.slice(src.indexOf('async function montarInsumos'));
    const corpo = fn.slice(0, fn.indexOf('async function', 10) > 0 ? fn.indexOf('async function', 10) : fn.length);
    assert.match(corpo, /if \(!fcMax\) \{/, rel);
    assert.match(corpo, /err\.semInsumo = true;/, rel);
    assert.ok(corpo.indexOf('if (!fcMax)') < corpo.indexOf('calcTSBMetrics'),
      `${rel}: a guarda tem de vir antes de calcular a carga`);
  }
});

test('falta de insumo é acionável, então vai em toast', () => {
  for (const rel of ['js/weekly-training-plan.js', 'js/mobile/treino-ia-mobile.js']) {
    const src = codigo(rel);
    assert.match(src, /if \(err && err\.semInsumo\) \{[\s\S]{0,200}toast/, rel);
  }
});

// ── #375 · o toast não afirma o que não aconteceu ─────────────────────

test('setUser devolve a promessa do PUT e passa pelo _apiError', () => {
  const src = codigo('js/storage.js');
  const fn = src.slice(src.indexOf('setUser: (u) =>'), src.indexOf('getWeights:'));
  assert.match(fn, /const salvo = window\.Api\.put\('\/profile'/);
  assert.match(fn, /_apiError\('setUser', e\)/,
    'era o único mutador que só logava no console — os outros já usavam _apiError');
  assert.match(fn, /\{ salvo \}/, 'o chamador precisa poder aguardar');
});

test('o perfil só diz "atualizado" depois de o servidor confirmar', () => {
  const src = codigo('js/app.js');
  const fn = src.slice(src.indexOf('async function saveProfile'), src.indexOf('function openOnboardingModal'));
  assert.match(fn, /const \{ salvo \} = Storage\.setUser\(updated\);/);
  assert.ok(fn.indexOf('await salvo') < fn.indexOf("toast('Perfil atualizado')"),
    'o toast de sucesso tem de vir DEPOIS do await — era o defeito');
});

test('toggle que falha volta ao estado anterior, nas duas superfícies', () => {
  /* O estado do checkbox é uma AFIRMAÇÃO sobre o servidor ("a integração está
     ligada"). Deixá-lo marcado quando o PUT falhou é a mesma mentira do toast. */
  const desktop = codigo('js/utils.js');
  assert.match(desktop, /const anterior = !el\.checked;/);
  assert.match(desktop, /el\.checked = anterior;/);
  const mobile = codigo('js/mobile/config-mobile.js');
  assert.match(mobile, /async function _salvarToggle\(el, chave\)/);
  assert.match(mobile, /el\.checked = anterior;/);
  // Os três toggles do mobile passam pelo helper.
  assert.strictEqual((mobile.match(/await _salvarToggle\(/g) || []).length, 3);
});

test('o toast de sucesso do toggle depende do RESULTADO', () => {
  /* Antes ele saía sempre: o usuário lia "ativado" mesmo com o PUT falhando, e
     no reload o toggle voltava sozinho. */
  const mobile = codigo('js/mobile/config-mobile.js');
  const ocorrencias = (mobile.match(/if \(await _salvarToggle\([^)]*\)\) \{/g) || []).length;
  assert.strictEqual(ocorrencias, 3, 'os três toasts têm de estar condicionados');
});

// ── #373 · a cascata degradada e o push sem prazo ────────────────────

test('as três features de IA reportam tentativas falhas', () => {
  const tp = codigo('server/services/weekly-training-plan.js');
  const pa = codigo('server/services/performance-analysis.js');
  const ma = codigo('server/services/monthly-analysis.js');
  for (const [nome, src] of [['treino-ia', tp], ['performance', pa], ['mensal', ma]]) {
    assert.match(src, /tentativasFalhas/, `${nome} não propaga tentativasFalhas (#373)`);
  }
});

test('o scheduler AVISA quando a cascata só acertou depois de falhar', () => {
  /* A #163 nasceu de um provedor 100% morto por dias sem sintoma: a cascata
     acerta no segundo da fila e a feature segue funcionando, então nada aponta
     para o primeiro estar caído. */
  const src = codigo('server/scheduler.js');
  const bloco = src.slice(src.indexOf('async function runAnalisePerformance'),
                          src.indexOf('async function runRelatorioMensal'));
  assert.match(bloco, /tentativasFalhas/);
  assert.match(bloco, /posicaoNaFila > 1/,
    'provedor preferido que não atende é sinal, mesmo sem falha declarada');
});

test('o envio de push tem prazo', () => {
  /* Sem `timeout`, uma conexão semiaberta segura o `runDigest` — e às 18h o
     digest está na MESMA cadeia do outbox e do inbox do Calendar. */
  const src = codigo('server/services/push.js');
  assert.match(src, /PUSH_TIMEOUT_MS = 10_000/);
  assert.match(src, /sendNotification\(_toSubscription\(row\), body, \{ timeout: PUSH_TIMEOUT_MS \}\)/);
});
