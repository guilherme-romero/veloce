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
 * ⚠️ E reconhece REGEX LITERAL, desde 24/12/2026. Sem isso, um `/"/` — como o
 * `.replace(/"/g, '&quot;')` da função `esc`, que existe em `js/utils.js` e em
 * cinco cópias locais — fazia o parser ver a aspa de DENTRO do regex como início
 * de string, e a partir dali o arquivo INTEIRO era lido desalinhado:
 * comentários sobreviviam e código virava "conteúdo de string".
 * Medido no dia do conserto: **8 dos arquivos de `js/`** eram processados errado
 * (`backup`, `bikes`, `home`, `mobile/shell`, `profile`, `routes`, `utils`,
 * `weekly-training-plan`) — e as guardas que varrem esses arquivos liam texto que
 * não correspondia ao código. Guarda estática que lê errado dá confiança
 * indevida, que é pior que guarda nenhuma.
 *
 * A distinção `/` de divisão × `/` de regex é feita pelo token anterior: regex só
 * pode começar onde um VALOR não é esperado (depois de `(`, `,`, `=`, `:`, `[`,
 * `!`, `&`, `|`, `?`, `{`, `}`, `;`, `+`, `-`, `*`, `%`, `~`, `^`, `<`, `>`, ou
 * `return`/`typeof`/`case`). É a heurística padrão, e cobre o uso real deste
 * repositório — nenhuma divisão aqui vem logo depois desses tokens.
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
      /* Procura o fechamento ANTES de consumir. Se a suposta string atravessa uma
         quebra de linha com aspa simples ou dupla, ela não é string: em JS válido
         isso é impossível, então a aspa veio de um REGEX LITERAL (o `/"/g` da
         função `esc`, por exemplo) e tem de ser tratada como caractere comum.
         Foi isto que quebrava 8 arquivos de `js/`: a aspa de dentro do regex
         abria uma string que nunca fechava, e do ponto dela em diante o arquivo
         inteiro era lido desalinhado — comentários sobreviviam à varredura.
         Preferi esta regra à heurística de "token anterior" (que distingue
         divisão de regex) porque a heurística errava em `modals.js`, `rides.js` e
         outros sete: aqui a condição é uma propriedade da LINGUAGEM, não um
         palpite sobre contexto. */
      let j = i + 1;
      let fechou = -1;
      while (j < src.length) {
        if (src[j] === '\\') { j += 2; continue; }
        if (src[j] === c) { fechou = j; break; }
        if (src[j] === '\n' && c !== '`') break;   // string de uma linha só
        j++;
      }
      if (fechou < 0) { out += c; i++; }           // não era string
      else { out += src.slice(i, fechou + 1); i = fechou + 1; }
    } else { out += c; i++; }
  }
  return out;
}

module.exports = { semComentarios };
