'use strict';
/* Uma coluna, um fuso só (#355).
 *
 * O defeito: `routes/strava.js` e `scheduler.js` gravavam
 * `inicio_iso: a.start_date_local || a.start_date` — bind DUPLICADO, dois
 * significados na MESMA coluna. `start_date_local` é hora de parede local com
 * um "Z" falso; `start_date` é o instante em UTC, com "Z" legítimo. Depois de
 * gravados são indistinguíveis, e todo o resto do sistema lê a coluna como hora
 * local (`services/activities.js:toComparableTime` e
 * `utils/activity-matcher.js:parseLocal` descartam o "Z").
 *
 * Pela linha de fallback a atividade entrava um offset inteiro deslocada e,
 * para pedalada depois das 21h, `data_inicio` caía no DIA SEGUINTE: bucket
 * errado no volume mensal, no heatmap e no training_log — mesma família do
 * BUG-#88. Nada falhava alto; era armadilha latente, porque hoje o Strava
 * sempre devolve `start_date_local`.
 *
 * A correção concentra a decisão em `services/strava.js:inicioLocalIso`: usa
 * `start_date_local`, converte explicitamente com `utc_offset` quando ele falta,
 * e devolve null quando nem isso dá — o chamador pula o registro, porque ausente
 * é melhor que três horas errado.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
/* `services/strava.js` alcança o `config`, que aborta sem estas variáveis. */
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
const strava = require('../server/services/strava.js');

// ── A função única ────────────────────────────────────────────────────

test('usa start_date_local quando ele vem — e NUNCA o instante UTC', () => {
  const a = {
    start_date_local: '2026-06-30T19:33:20Z',
    start_date:       '2026-06-30T22:33:20Z',
    utc_offset:       -10800,
  };
  assert.strictEqual(strava.inicioLocalIso(a), '2026-06-30T19:33:20Z');
});

test('sem start_date_local, converte com utc_offset para a hora de parede', () => {
  const a = { start_date: '2026-06-30T22:33:20Z', utc_offset: -10800 };
  const iso = strava.inicioLocalIso(a);
  assert.strictEqual(iso, '2026-06-30T19:33:20Z');
  // formato idêntico ao que o Strava mandaria: sem milissegundos
  assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
  // e, acima de tudo, NÃO é o instante UTC cru — que é o bug
  assert.notStrictEqual(iso, a.start_date);
});

test('a conversão atravessa a meia-noite para trás (o caso das 21h+)', () => {
  // 21:30 local em GMT-3 = 00:30 UTC do dia SEGUINTE. Com o fallback antigo a
  // atividade era gravada em 01/07; a data certa é 30/06.
  const a = { start_date: '2026-07-01T00:30:00Z', utc_offset: -10800 };
  const iso = strava.inicioLocalIso(a);
  assert.strictEqual(iso, '2026-06-30T21:30:00Z');
  assert.strictEqual(iso.slice(0, 10), '2026-06-30');
});

test('sem offset devolve null — jamais o start_date cru', () => {
  for (const a of [
    { start_date: '2026-06-30T22:33:20Z' },
    { start_date: '2026-06-30T22:33:20Z', utc_offset: null },
    { start_date: '2026-06-30T22:33:20Z', utc_offset: 'xx' },
    { start_date: 'nao-e-data', utc_offset: -10800 },
    {},
    null,
  ]) {
    assert.strictEqual(strava.inicioLocalIso(a), null, JSON.stringify(a));
  }
});

test('offset zero é offset válido (UTC de verdade), não ausência', () => {
  const a = { start_date: '2026-06-30T22:33:20Z', utc_offset: 0 };
  assert.strictEqual(strava.inicioLocalIso(a), '2026-06-30T22:33:20Z');
});

// ── Guardas estáticas: o fallback não pode voltar ─────────────────────

for (const rel of ['server/routes/strava.js', 'server/scheduler.js']) {
  test(`${rel} não grava start_date na coluna de hora local`, () => {
    const src = fs.readFileSync(path.join(RAIZ, rel), 'utf8');
    assert.ok(
      !/start_date_local\s*\|\|\s*a\.start_date/.test(src),
      'o fallback de dois fusos voltou ao bind de inicio_iso (#355)'
    );
    assert.ok(
      /strava\.inicioLocalIso\(a\)/.test(src),
      'a hora local tem de vir da função única de services/strava.js (#355)'
    );
  });
}
