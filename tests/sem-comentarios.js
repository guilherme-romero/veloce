'use strict';
/* Helper compartilhado das guardas ESTÁTICAS que varrem `js/`.
 *
 * Zera comentários preservando o COMPRIMENTO (troca cada caractere por espaço,
 * mantendo as quebras de linha), para que os números de linha do arquivo
 * original continuem valendo na mensagem de erro.
 *
 * Existe porque um comentário que **documenta** um defeito cita a forma
 * defeituosa — e este repo tem vários, por convenção. Em `charts-padrao` era o
 * comentário em cima do eixo consertado do BUG-099 citando `var(--muted)`; em
 * `storage-fatias` é o JSDoc de `js/core/weight-stats.js`, que escreve
 * `@param weights — Storage.getWeights()` sem nunca chamar a função. Comentário
 * não chega ao canvas nem ao cache: varrer código precisa ser varrer CÓDIGO.
 *
 * Também preserva o conteúdo de strings (um `//` dentro de `'http://…'` não
 * inicia comentário), que é a outra fonte de falso-positivo.
 *
 * Não termina em `.test.js`, então `node --test tests/*.test.js` não o executa
 * como suíte — é só carregado pelos arquivos de teste.
 */
function semComentarios(src) {
  let out = '', i = 0;
  while (i < src.length) {
    const c = src[i], d = src[i + 1];
    if (c === '/' && d === '/') {
      while (i < src.length && src[i] !== '\n') { out += ' '; i++; }
    } else if (c === '/' && d === '*') {
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) { out += src[i] === '\n' ? '\n' : ' '; i++; }
      out += '  '; i += 2;
    } else if (c === '"' || c === "'" || c === '`') {
      out += c; i++;
      while (i < src.length && src[i] !== c) {
        if (src[i] === '\\') { out += src[i]; i++; }
        if (i < src.length) { out += src[i]; i++; }
      }
      if (i < src.length) { out += src[i]; i++; }
    } else { out += c; i++; }
  }
  return out;
}

module.exports = { semComentarios };
