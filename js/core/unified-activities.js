/* ═══════════════════════════════════════════════════════════════════════
   CORE / UNIFIED-ACTIVITIES — cache compartilhado de GET /activities/unified
   por janela (parâmetro `days`), usado por desktop e mobile.

   Antes desta issue (#52), cada um dos ~15 call sites (js/*.js e
   js/mobile/*.js) chamava `Api.get('/activities/unified?days=N')` direto,
   sem cache: múltiplas telas pedindo a MESMA janela (365 é a mais comum —
   5 chamadores) refaziam o SELECT + sort completo no backend a cada troca
   de aba/página. TTL de 5 min (mesmo valor de MShell.TTL_DADOS no mobile) —
   o sync automático roda a cada 30 min (server/scheduler.js), então 5 min
   cobre 100% das trocas de tela de uma sessão sem servir dado muito velho.

   Desde a #213 o cache REUSA janela maior: um pedido de 30 dias é servido
   como fatia de uma janela de 1825 já em cache, em vez de uma ida nova. O que
   destravou isso foi medir, em produção, o payload de cada janela — a objeção
   registrada na issue era que servir a janela grande poderia ser pior no
   celular:

     janela   itens   JSON      gzip
         28      11    3,7 KB    0,9 KB
         90      26    8,8 KB    1,7 KB
        180      67   22,5 KB    3,9 KB
        365     116   38,7 KB    6,6 KB
       1825     162   54,3 KB    9,1 KB   ← e 1095 dá o MESMO resultado

   As cinco janelas que o app pede somam ~128 KB; a maior sozinha são 54 KB
   (9 KB comprimidos). Unificar é mais barato em bytes E em round-trips — a
   objeção não sobreviveu à medição.

   ⚠️ Isso vale para ESTE histórico (162 atividades em ~3 anos). Com uma ordem
   de magnitude mais de atividades, vale medir de novo antes de confiar na
   fatia: o ponto de virada é o payload da janela máxima deixar de ser
   desprezível.

   Invalidação: chamada explícita após qualquer sync que possa trazer
   atividade nova — Strava manual (js/strava.js), Garmin manual
   (js/garmin.js), sync combinado do botão único da Home mobile
   (js/mobile/home-mobile.js — chama os endpoints direto, não passa por
   strava.js/garmin.js, que não são carregados no mobile) — e após excluir
   uma atividade importada (js/home.js, único DELETE /activities/:fonte/:id
   do frontend). js/rides.js é só leitura (calendário), não precisa
   invalidar. Sync automático do scheduler (server-side, a cada 30 min) não
   tem como invalidar o cache do cliente — o TTL de 5 min já limita essa
   janela de dado desatualizado, mesmo comportamento que o mobile já tinha
   antes desta issue.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const TTL_MS = 5 * 60 * 1000;
  const _cache = new Map();   // days -> { p: Promise, ts: number }

  /**
   * @param  {number} days
   * @return {Promise<{items: Array}>} mesmo shape de Api.get('/activities/unified?days=N')
   */
  /* Recorta uma resposta de janela maior para a janela pedida. O corte usa a
     mesma referência do servidor (`Date.now() - days * 86400000`, comparada
     com a data da atividade), e o `data` do item unificado é YYYY-MM-DD.

     ⚠️ Isso passou a ser verdade na v2.12.115 (#378). Até ali a frase dizia
     "MESMA referência do servidor" e era FALSA: aqui o corte sempre foi em fuso
     local (ver a nota do BUG-#88 abaixo) e o servidor cortava em UTC. Entre ~21h
     e 24h a data UTC já virou, então pedir 28 dias direto ao servidor perdia o
     dia local mais antigo e pedir os mesmos 28 fatiados de uma janela maior o
     incluía — a aderência mudava conforme a ordem em que as telas foram abertas.

     Fatiar a janela maior não é só equivalente: na borda é mais correto. A
     dedup Garmin × Strava do servidor roda sobre a janela, então um par cujo
     gêmeo cai fora de uma janela curta aparece duplicado nela e não na longa. */
  function fatiar(resp, days) {
    // Utils.dataLocalISO, não toISOString().slice(0,10): aquele resolve em UTC e,
    // à noite no fuso de SP, corta um dia à frente — a fatia perdia o dia mais
    // antigo da janela, justamente a borda que esta função existe para acertar.
    // BUG-#88.
    const corte = window.Utils.dataLocalISO(new Date(Date.now() - days * 86400000));
    const items = ((resp && resp.items) || []).filter((a) => String(a.data || a.inicio || '').slice(0, 10) >= corte);
    const counts = { ...((resp && resp.counts) || {}) };
    // `counts` descrevia a janela de origem. Recontar evita que alguém leia
    // "162 atividades" num payload de 11. Hoje ninguém lê (o único `.counts`
    // do frontend é o de /api/health, em js/backup.js), e é por isso que a
    // fatia pôde entrar sem mexer em chamador nenhum.
    counts.total  = items.length;
    counts.garmin = items.filter((a) => a.fonte === 'garmin').length;
    counts.strava = items.filter((a) => a.fonte === 'strava').length;
    return { ...resp, items, counts, _fatiadoDe: resp && resp.__janela };
  }

  async function get(days) {
    const agora = Date.now();
    const hit = _cache.get(days);
    if (hit && (agora - hit.ts) < TTL_MS) return hit.p;

    // Reuso cross-window (#213): a MENOR janela em cache que cubra a pedida.
    // A menor, e não a maior, para o filtro percorrer o mínimo de itens.
    const candidatas = [...(_cache.keys())]
      .filter((d) => d > days && (agora - _cache.get(d).ts) < TTL_MS)
      .sort((a, b) => a - b);
    if (candidatas.length) {
      const base = _cache.get(candidatas[0]).p;
      const p = Promise.resolve(base).then((resp) => fatiar(resp, days));
      _cache.set(days, { p, ts: agora });
      try { return await p; } catch (e) { _cache.delete(days); throw e; }
    }

    const p = window.Api.get(`/activities/unified?days=${days}`)
      .then((resp) => ({ ...resp, __janela: days }));
    _cache.set(days, { p, ts: agora });
    try {
      return await p;
    } catch (e) {
      _cache.delete(days);   // erro não fica cacheado
      throw e;
    }
  }

  /** Chamar após qualquer sync/CRUD que possa alterar o conjunto de atividades. */
  function invalidate() {
    _cache.clear();
  }

  window.UnifiedActivities = { get, invalidate };
})();
