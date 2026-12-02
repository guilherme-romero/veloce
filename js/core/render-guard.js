/* ═══════════════════════════════════════════════════════════════════════
   CORE / RENDER-GUARD — descarta o render que deixou de ser o corrente (#207)

   O padrão existia escrito à mão CINCO vezes, com nomes e completude
   diferentes: `_intensityToken` (js/charts.js), `_last5Token` e `_zoneToken`
   (js/activities.js), `_waToken` (js/app.js) e `_scenToken`
   (js/mobile/profile-mobile.js). Sempre as mesmas três linhas:

     const meu = ++_token;          // no começo do render
     ...await...
     if (meu !== _token) return;    // antes de escrever no DOM

   A versão mais completa (js/activities.js) somava `|| !el.isConnected`, que
   cobre o caso de o nó ter saído do DOM mesmo sem um render novo — e as outras
   quatro não tinham. Cinco cópias, quatro graus de proteção: é o motivo de
   virar um lugar só.

   O que o descarte evita: numa troca rápida de aba, a resposta de um render
   antigo chega DEPOIS do novo e pinta por cima. O sintoma é dado certo na tela
   errada, e não há erro no console.

   Uso:
     const guarda = RenderGuard.criar('last5');   // uma vez, no módulo
     // dentro do render:
     const meu = guarda.novo();
     const dados = await buscar();
     if (!meu.valido()) return;        // um render mais novo assumiu
     if (!meu.valido(el)) return;      // ...ou o nó saiu do DOM
═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  /**
   * @param {string} [nome] — só para depuração (`guarda.nome`).
   * @return {{novo: function, nome: string, geracao: function}}
   */
  function criar(nome = '') {
    let geracao = 0;
    return {
      nome,
      geracao: () => geracao,
      /* Cancela o que estiver em voo SEM abrir um render novo. É o que o
         `onLeave` das views mobile precisa: sair da tela tem de descartar a
         resposta que ainda vem, senão ela pinta numa view que não está mais
         visível (js/mobile/performance-analysis-mobile.js documenta o sintoma:
         trocar rápido para Insights e voltar). */
      cancelar() { geracao++; },
      /* Testemunho do render CORRENTE, sem abrir outro — para um handler de
         clique que só acontece com a view ativa. */
      atual() {
        const meu = geracao;
        return { id: meu, valido: (...nos) => meu === geracao && nos.every((n) => n && n.isConnected) };
      },
      /** Abre um render e devolve o testemunho dele. */
      novo() {
        const meu = ++geracao;
        return {
          id: meu,
          /**
           * @param  {...Element} nos — opcional: além da geração, exige que
           *         cada nó ainda esteja no documento.
           * @return {boolean} true se este render ainda é o corrente.
           */
          valido(...nos) {
            if (meu !== geracao) return false;
            for (const no of nos) {
              if (!no || !no.isConnected) return false;
            }
            return true;
          },
        };
      },
    };
  }

  window.RenderGuard = { criar };
})();
