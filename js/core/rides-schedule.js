/* ═══════════════════════════════════════════════════════════════════════
   CORE / RIDES-SCHEDULE — seleção pura de passeios por data. Fonte única
   cliente+servidor: o sino in-app (js/notifications.js) reusa `nextRide` e o
   digest de push da véspera (server/scheduler.js, #3 F2) reusa `ridesOn`.

   Opera sobre o shape NORMALIZADO do passeio ({ id, data, horaInicio, destino,
   distancia }, camelCase) — o mesmo que rowToRide devolve em
   server/routes/rides.js e que Storage.getRides() entrega no cliente. Sem DOM,
   sem rede: roda headless em Node (tests/core-load.js), como os demais js/core.

   `data` é ISO YYYY-MM-DD e `horaInicio` é "HH:MM" (pode vir vazio). A ordem
   por horaInicio joga os sem-hora pro fim — num digest de "amanhã", um passeio
   sem horário não deve furar a fila dos que têm largada marcada.
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const DAY_MS = 86400000;

  /**
   * Passeios de um dia específico, ordenados por horário de largada.
   * @param  {Array}  rides   — lista de passeios normalizados
   * @param  {string} dateISO — YYYY-MM-DD
   * @return {Array}  subconjunto de `rides` com data === dateISO
   */
  function ridesOn(rides, dateISO) {
    if (!Array.isArray(rides) || !dateISO) return [];
    // horaInicio é "HH:MM" — comparação lexicográfica de string já ordena por
    // horário. Vazio vira '99:99' pro passeio sem largada marcada ir pro fim.
    const key = r => r.horaInicio || '99:99';
    return rides
      .filter(r => r && r.data === dateISO)
      .sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));
  }

  /**
   * O passeio futuro mais próximo dentro de um horizonte de dias.
   * @param  {Array}  rides       — lista de passeios normalizados
   * @param  {string} todayISO    — YYYY-MM-DD de "hoje"
   * @param  {number} horizonDays — distância máxima em dias (default 2)
   * @return {Object|null} o passeio, ou null se nenhum dentro do horizonte
   */
  function nextRide(rides, todayISO, horizonDays = 2) {
    if (!Array.isArray(rides) || !todayISO) return null;
    const futuros = rides
      .filter(r => r && r.data >= todayISO)
      .sort((a, b) => (a.data < b.data ? -1 : 1));
    if (!futuros.length) return null;
    const r = futuros[0];
    const diff = Math.round(
      (new Date(r.data + 'T12:00:00') - new Date(todayISO + 'T12:00:00')) / DAY_MS
    );
    return diff > horizonDays ? null : r;
  }

  /* ── Repetição semanal e rótulo de dia (#208) ──────────────────────
     As três viviam DUPLICADAS, byte a byte, em js/rides.js e
     js/mobile/rides-mobile.js. Duplicação de lógica pura entre as duas UIs é
     exatamente como o carry quebrado da #188 sobreviveu no mobile até a
     v2.12.32: a correção chega a uma cópia e não à outra. */

  /** Nº de semanas de repetição, preso em [1, 52]. Entrada suja vira 1. */
  function clampWeeks(v) {
    const n = parseInt(v, 10);
    return Math.max(1, Math.min(52, isFinite(n) ? n : 1));
  }

  /**
   * Datas ISO das N semanas SEGUINTES a `baseISO` (exclui a base).
   *
   * Meio-dia local no construtor, e `Utils.dataLocalISO` na SAÍDA (#410).
   *
   * ⚠️ O comentário anterior dizia que o meio-dia era "a mesma precaução de
   * Utils.dataLocalISO" — e não era. O `dataLocalISO` lê a data em hora LOCAL
   * (`getFullYear/getMonth/getDate`); aqui a saída fazia `toISOString()`, que
   * converte para UTC. O meio-dia protege contra fuso NEGATIVO (em São Paulo,
   * -3, meio-dia vira 15h UTC do mesmo dia) e não protege contra POSITIVO: em
   * +14, meio-dia local é 22h do dia ANTERIOR em UTC, e todas as datas semanais
   * saíam um dia antes.
   * Medido em `TZ=Pacific/Kiritimati`: `weeklyDates('2026-12-02', 3)` devolvia
   * 08/15/22 de dezembro em vez de 09/16/23.
   */
  function weeklyDates(baseISO, n) {
    const base = new Date(baseISO + 'T12:00:00');
    if (isNaN(base.getTime())) return [];
    const out = [];
    for (let k = 1; k <= clampWeeks(n); k++) {
      const d = new Date(base);
      d.setDate(d.getDate() + 7 * k);
      out.push(window.Utils.dataLocalISO(d));
    }
    return out;
  }

  /** "DD/MM" a partir de ISO; devolve a entrada intacta se não for data. */
  function fmtDayMonth(iso) {
    const d = new Date(iso + 'T12:00:00');
    return isNaN(d.getTime()) ? iso
      : `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
  }

  window.RidesSchedule = { ridesOn, nextRide, clampWeeks, weeklyDates, fmtDayMonth };
})();
