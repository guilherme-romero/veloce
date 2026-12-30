'use strict';
/* Zonas de FC com `segundos` não-numérico — os 2 defeitos do SERVIDOR na #408.
 *
 * A classificação dos 44 `isFinite` de `server/` (30/12/2026) achou exatamente
 * dois pontos onde `null` é POSSÍVEL, porque o valor vem de `JSON.parse` e não
 * de coerção: `routes/garmin.js` (_parseHrZonesRow) e `services/calibration.js`.
 * As outras 42 ocorrências são coerção explícita (31, onde `parseFloat`/`Number`/
 * `Date.parse` já devolvem NaN) ou guarda de `null` presente (11).
 *
 * O estrago em _parseHrZonesRow é pior que somar zero: `isFinite(null)` é true,
 * então a zona marcava `usou = true` e a função devolvia `[0,0,0,0,0]` em vez de
 * `null` — contrariando o que o comentário dela promete três linhas acima ("ou
 * null se a linha não tiver dado de zona utilizável"). A atividade entrava na
 * contagem de /zone-distribution sem contribuir com um segundo sequer.
 *
 * ⚠️ LATENTE, como o do frontend. Medido em produção em 30/12/2026: 163 linhas
 * com `hr_zones`, 0 JSON inválido, 0 não-array, 0 zona com `segundos` nulo. E o
 * emissor blinda um lado — `garmin_cli.py:414` grava `round(secsInZone or 0)`.
 * O caso vale pelo que o parsing ACEITA, não pelo que a Garmin manda hoje.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { semComentarios } = require('./sem-comentarios.js');
const { buildTestApp, cleanup } = require('./app-harness.js');
const Database = require(require.resolve('better-sqlite3', { paths: [path.join(__dirname, '..', 'server')] }));

const h = buildTestApp();
test.after(() => cleanup(h));

const hoje = new Date().toISOString().slice(0, 10);

function semear(id, zonas) {
  const db = new Database(h.dbPath);
  db.prepare(`INSERT OR REPLACE INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, tempo_mov_s, fc_media, hr_zones)
    VALUES (?, 'Pedal', 'cycling', ?, ?, 3600, 140, ?)`)
    .run(id, hoje, `${hoje}T08:00:00`, JSON.stringify(zonas));
  db.close();
}

test('zona com segundos null NÃO conta como atividade com dado de zona', async () => {
  semear(900001, [{ zona: 1, segundos: null }, { zona: 2, segundos: null }]);
  semear(900002, [{ zona: 1, segundos: 600 }, { zona: 4, segundos: 300 }]);

  const r = await h.app.inject({
    method: 'GET', url: '/api/garmin/zone-distribution?days=7',
    headers: { cookie: h.authCookie() },
  });
  assert.strictEqual(r.statusCode, 200);
  const body = r.json();

  // Com `isFinite` cru a linha de nulos passava e `atividades` vinha 2.
  assert.strictEqual(body.atividades, 1, 'só a atividade com segundos numéricos conta');
  assert.strictEqual(body.totalSegundos, 900);
  assert.deepStrictEqual(body.segundosPorZona, [600, 0, 0, 300, 0]);
});

test('a atividade de zonas nulas some de zone-distribution-by-activity', async () => {
  const r = await h.app.inject({
    method: 'GET', url: '/api/garmin/zone-distribution-by-activity?days=7',
    headers: { cookie: h.authCookie() },
  });
  const ids = r.json().items.map((i) => i.id);
  assert.deepStrictEqual(ids, [900002],
    'uma linha de zonas nulas devolvia [0,0,0,0,0] e virava item do Comparativo');
});

test('segundos em string também é recusado (a soma viraria concatenação)', async () => {
  /* Não é o caso da #408, e é por isso que está aqui: a troca pega MAIS que
     `null`. `isFinite("600")` é true e `0 + "600"` é a string "0600" — o total
     de segundos saía de texto concatenado. Nenhum emissor manda string hoje
     (o CLI faz `round`), mas o parsing aceitava. */
  semear(900003, [{ zona: 3, segundos: '600' }]);
  const r = await h.app.inject({
    method: 'GET', url: '/api/garmin/zone-distribution?days=7',
    headers: { cookie: h.authCookie() },
  });
  const body = r.json();
  assert.strictEqual(body.atividades, 1, 'a de string não entra, só a de 900002');
  assert.strictEqual(typeof body.totalSegundos, 'number');
  assert.strictEqual(body.totalSegundos, 900);
});

test('os dois pontos de zona do servidor usam Number.isFinite', () => {
  /* Guarda estática para o lado do `calibration.js`, que não dá para separar por
     comportamento: lá o acumulador do dia é criado ANTES do laço de zonas, então
     `arr[idx] += null` e pular a zona dão o mesmo vetor zerado. A diferença só
     aparece com valor de outro tipo (o caso de string acima). A guarda trava a
     intenção: nenhum dos dois pode voltar a `isFinite` cru. */
  const RAIZ = path.join(__dirname, '..', 'server');
  for (const rel of [['routes', 'garmin.js'], ['services', 'calibration.js']]) {
    const src = semComentarios(fs.readFileSync(path.join(RAIZ, ...rel), 'utf8'));
    assert.match(src, /Number\.isFinite\(z\.segundos\)/,
      `${rel.join('/')} perdeu a guarda de z.segundos`);
    assert.ok(!/[^.\w]isFinite\(z\.segundos\)/.test(src),
      `${rel.join('/')} voltou ao isFinite cru — isFinite(null) é true`);
  }
});
