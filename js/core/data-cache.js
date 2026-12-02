/* ═══════════════════════════════════════════════════════════════════════
   DATA-CACHE — memoização por chave com TTL, compartilhada pelas duas UIs.

   O corpo veio de `MShell.cached` (js/mobile/shell.js), que nasceu da
   BUG-073/BUG-074: "Insights e Bikes refaziam TODA a carga de rede a cada
   onEnter. Trocar de aba e voltar custava 7 e 3+N requests." O desktop tinha
   o mesmo defeito e nenhuma camada equivalente — em 01/12/2026 a medição deu
   8 requisições a CADA reentrada em Insights. Agora é uma implementação só:
   o MShell delega aqui e mantém a API dele.

   TTL de 5 min: o sync roda a cada 30 min (server/scheduler.js) e os dados da
   Garmin não mudam entre syncs, então 5 min cobre 100% das trocas de aba de
   uma sessão — o caso que queremos matar — e no pior caso serve dado 5 min
   velho num universo onde ele já nasce até 30 min velho.

   ⚠️ Quem MUDA dado (sync, salvar) tem de chamar `invalidate()`, senão o
   usuário sincroniza e continua vendo o de antes. Cachear sem invalidar troca
   um bug por outro.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  'use strict';

  const TTL_DADOS = 5 * 60 * 1000;
  const _cache = new Map();   // chave -> { p: Promise, ts: number }

  /**
   * Memoiza o resultado de `fn` por `ttlMs`. Guarda a PROMESSA, não o valor:
   * duas entradas rápidas na mesma aba coalescem numa única ida à rede em vez
   * de disparar duas. Se `fn` rejeitar, a entrada é removida — erro não fica
   * cacheado, e a próxima tentativa refaz a chamada.
   */
  async function cached(chave, ttlMs, fn) {
    const hit = _cache.get(chave);
    if (hit && (Date.now() - hit.ts) < ttlMs) return hit.p;
    const p = Promise.resolve().then(fn);
    _cache.set(chave, { p, ts: Date.now() });
    try { return await p; } catch (e) { _cache.delete(chave); throw e; }
  }

  /** Sem argumento limpa tudo; com chave, só aquela entrada. */
  function invalidate(chave) {
    if (chave == null) _cache.clear(); else _cache.delete(chave);
  }

  /** Diagnóstico: quais chaves estão quentes e com que idade. */
  function debug() {
    const agora = Date.now();
    return [..._cache.entries()].map(([k, v]) => ({ chave: k, idadeMs: agora - v.ts }));
  }

  window.DataCache = { cached, invalidate, debug, TTL_DADOS };
})();
