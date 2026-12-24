'use strict';
/* Duas correções de acessibilidade (#380), guardadas pela CLASSE do defeito.
 *
 * 1. `prefers-reduced-motion` no desktop cobria 1 das 7 animações `@keyframes`
 *    (só `.notif-pop`), enquanto o mobile já tinha interruptor global. Seis
 *    animações rodavam com a preferência de sistema ligada.
 * 2. O delta NEGATIVO do Desempenho mobile media 4,27 de contraste contra o
 *    mínimo AA de 4,5 — e 10,5px em peso 800 não se qualifica como texto grande
 *    (limiar 18,66px), então 4,5 é mesmo o mínimo aplicável. A assimetria era o
 *    pior: o delta positivo (lima) mede 12,36. A má notícia se lia pior.
 *
 * As guardas são de classe, não do caso: a primeira cobra que TODA folha com
 * `@keyframes` tenha o interruptor, e a segunda recalcula o contraste a partir
 * do CSS, em vez de fixar o hex escolhido.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const CSS = path.join(__dirname, '..', 'css');
const ler = (f) => fs.readFileSync(path.join(CSS, f), 'utf8');

/** Relative luminance da WCAG 2.1. */
function luminancia(hex) {
  const c = hex.replace('#', '').match(/../g).map((h) => parseInt(h, 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}
function contraste(a, b) {
  const [l1, l2] = [luminancia(a), luminancia(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
}

test('a conta de contraste confere com os valores medidos no navegador', () => {
  // Calibra o cálculo contra o que foi medido com getComputedStyle na revisão:
  // sem isto, um erro na fórmula faria as asserções abaixo mentirem juntas.
  assert.strictEqual(contraste('#ec3a8b', '#1c2128').toFixed(2), '4.27');
  // `--lime` é #c6f135 — li o token em vez de confiar na memória, que na primeira
  // versão deste teste deu #c6f24a e fez a calibração falhar.
  assert.strictEqual(contraste('#c6f135', '#1c2128').toFixed(2), '12.36');
});

test('toda PÁGINA com animação respeita reduced-motion', () => {
  /* A guarda de CLASSE. O desktop escapou porque a regra foi escrita por
     seletor: cada animação nova nascia fora dela, sem nada falhando.

     ⚠️ Por PÁGINA, não por arquivo: CSS é global no documento, então
     `mobile-sheet.css` tem animação e é coberto pelo interruptor de
     `mobile.css`, que a mesma página carrega. A primeira versão desta guarda
     varria arquivo a arquivo e o acusava por engano — mas no mesmo movimento
     revelou um caso REAL que o enunciado da issue não citava: `login.html`
     carrega somente `login.css`, e essa página não tinha proteção nenhuma. */
  const RAIZ = path.join(__dirname, '..');
  const falhas = [];
  for (const pagina of ['index.html', 'login.html', 'mobile.html']) {
    const html = fs.readFileSync(path.join(RAIZ, pagina), 'utf8');
    const folhas = [...html.matchAll(/href="css\/([a-z0-9.-]+\.css)/g)].map((m) => m[1])
      .filter((f) => fs.existsSync(path.join(CSS, f)));
    const fontes = folhas.map(ler);
    const temAnimacao = fontes.some((src) => /@keyframes/.test(src));
    const temInterruptor = fontes.some((src) => /@media\s*\(prefers-reduced-motion:\s*reduce\)/.test(src));
    if (temAnimacao && !temInterruptor) falhas.push(`${pagina} (folhas: ${folhas.join(', ')})`);
  }
  assert.deepStrictEqual(falhas, [],
    `página com animação e sem respeito a prefers-reduced-motion: ${falhas.join(' | ')}`);
});

test('desktop e mobile têm o MESMO interruptor global', () => {
  const global = /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{\s*\*\s*\{[^}]*animation-duration:\s*\.01ms\s*!important/;
  assert.match(ler('style.css'), global, 'o desktop precisa do interruptor global (#380)');
  assert.match(ler('mobile.css'), global, 'o do mobile é a referência — não pode sumir');
});

test('o delta negativo do Desempenho mobile passa em AA', () => {
  const src = ler('mobile-desempenho.css');
  const regra = src.match(/\.mdesemp-delta-down\s*\{[^}]*\}/)[0];
  const cor = regra.match(/color:\s*(#[0-9a-f]{6})/i);
  assert.ok(cor, `a cor precisa ser um hex calculável aqui, veio: ${regra}`);

  // O fundo é `--surface2`, lido do próprio token — se o tema mudar, o teste
  // acompanha em vez de guardar um valor morto.
  const fundo = ler('style.css').match(/--surface2:\s*(#[0-9a-f]{6})/i)[1];
  const r = contraste(cor[1], fundo);
  assert.ok(r >= 4.5, `contraste ${r.toFixed(2)} contra ${fundo}; AA exige 4,5 (10,5px/800 não é texto grande)`);
});

test('o token global do magenta NÃO foi alterado', () => {
  /* A correção é local de propósito: o token é identidade da marca e passa nas
     outras 32 combinações medidas. Clareá-lo globalmente para resolver um uso
     seria mexer na cara do app inteiro. */
  assert.match(ler('style.css'), /--magenta:\s*#ec3a8b/i);
});
