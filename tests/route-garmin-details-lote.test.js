'use strict';
/* GET /api/garmin/activities/details?ids= — lote de polyline + zonas (#212).
 *
 * Por que existe: o card das últimas 5 atividades fazia DUAS requisições por
 * atividade (polyline e hr-zones), e a mais recente tinha a polyline pedida
 * duas vezes, porque o mapa da última e o card são caminhos independentes.
 * Medido em 02/12/2026: 11 das 14 requisições da seção Histórico.
 *
 * O invariante que mais importa aqui é o do CACHE: a rota lê do banco e só vai
 * à Garmin pelo que falta. Se alguém "simplificar" isso para buscar sempre,
 * cada abertura da seção passa a custar 2×N chamadas à API externa — e é a
 * terceira vez nesta base que uma chamada por item passa despercebida (a 1ª foi
 * a idade fitness da #186, a 2ª o hill-score da #194). Sem teste, a regressão é
 * invisível: a tela continua certa.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

let h, cookie;

test.before(() => {
  h = buildTestApp();
  cookie = h.authCookie();
  const ins = h.app.db.prepare(`INSERT INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, polyline, hr_zones)
    VALUES (?, ?, 'road_biking', ?, ?, ?, ?)`);
  // 101: polyline E zonas em cache → não toca na Garmin.
  ins.run(101, 'Com tudo', '2026-11-01', '2026-11-01 07:00:00', '_abc', JSON.stringify([10, 20, 30, 40, 50]));
  // 102: zonas em cache, polyline ausente.
  ins.run(102, 'Sem polyline', '2026-11-02', '2026-11-02 07:00:00', null, JSON.stringify([1, 2, 3, 4, 5]));
  // 103: polyline em cache, zonas ausentes.
  ins.run(103, 'Sem zonas', '2026-11-03', '2026-11-03 07:00:00', '_xyz', null);
});
test.after(() => cleanup(h));

const get = (url) => h.app.inject({ method: 'GET', url, headers: { cookie } });

test('sem autenticação → 401 (webroot é público — BUG-072)', async () => {
  const r = await h.app.inject({ method: 'GET', url: '/api/garmin/activities/details?ids=101' });
  assert.equal(r.statusCode, 401);
});

test('valida a lista de ids ANTES de tocar no banco ou na Garmin', async () => {
  assert.equal((await get('/api/garmin/activities/details')).statusCode, 400, 'ids ausente');
  assert.equal((await get('/api/garmin/activities/details?ids=')).statusCode, 400, 'ids vazio');
  assert.equal((await get('/api/garmin/activities/details?ids=abc')).statusCode, 400, 'id não numérico');
  const muitos = Array.from({ length: 21 }, (_, i) => i + 1).join(',');
  const r = await get(`/api/garmin/activities/details?ids=${muitos}`);
  assert.equal(r.statusCode, 400, '21 ids passa do teto de 20');
  assert.match(r.json().error, /20/, 'a mensagem diz o teto');
});

test('devolve do CACHE sem ir à Garmin quando o banco já tem tudo', async () => {
  const r = await get('/api/garmin/activities/details?ids=101');
  assert.equal(r.statusCode, 200);
  const [it] = r.json().items;
  assert.equal(it.id, 101);
  assert.equal(it.polyline, '_abc');
  assert.deepEqual(it.zones, [10, 20, 30, 40, 50]);
  assert.equal(it.cached, true, 'cached=true é o que prova que não houve ida à Garmin');
});

test('um lote de N ids devolve N itens, na mesma chamada', async () => {
  const r = await get('/api/garmin/activities/details?ids=101,103');
  assert.equal(r.statusCode, 200);
  const items = r.json().items;
  assert.equal(items.length, 2);
  const porId = new Map(items.map((i) => [i.id, i]));
  assert.equal(porId.get(101).polyline, '_abc');
  assert.equal(porId.get(103).polyline, '_xyz');
});

test('id repetido no ids= não gera item repetido', async () => {
  // O cliente monta o `ids=` a partir da página do card; um id repetido ali não
  // pode virar duas linhas no resultado nem duas idas à Garmin.
  const r = await get('/api/garmin/activities/details?ids=101,101,101');
  assert.equal(r.json().items.length, 1);
});

test('id inexistente volta marcado, sem derrubar o lote inteiro', async () => {
  // Tolerância por item: uma atividade que saiu do banco não pode apagar o
  // mapa das outras quatro.
  const r = await get('/api/garmin/activities/details?ids=101,99999');
  assert.equal(r.statusCode, 200);
  const porId = new Map(r.json().items.map((i) => [i.id, i]));
  assert.equal(porId.get(101).polyline, '_abc', 'a boa veio inteira');
  assert.equal(porId.get(99999).error, 'not_found');
  assert.deepEqual(porId.get(99999).zones, [], 'formato estável mesmo no erro');
});

test('falha na ida à Garmin devolve error: fetch_failed — não se confunde com "sem GPS"', async () => {
  /* #299: até a v2.12.72 este item saía com `polyline: null` e mais nada —
     o MESMO corpo de uma atividade que a Garmin respondeu não ter GPS. O
     front não tinha como distinguir, então o mapa sumia calado tanto numa
     pedalada de esteira quanto numa rota morta da Garmin (#298).

     O harness não tem credenciais da Garmin, então a busca falha de
     verdade: é o cenário exato que se quer travar. */
  const r = await get('/api/garmin/activities/details?ids=102');
  assert.equal(r.statusCode, 200, 'falha por item não derruba a requisição');
  const [it] = r.json().items;
  assert.equal(it.polyline, null);
  assert.equal(it.error, 'fetch_failed', 'sem isto, o front afirma "sem GPS" sem ter medido');
  assert.equal(it.cached, false);
  assert.deepEqual(it.zones, [1, 2, 3, 4, 5], 'as zonas em cache vêm inteiras mesmo assim');
});

test('o que vem do cache NÃO carrega error — ausência de error é uma afirmação', async () => {
  const r = await get('/api/garmin/activities/details?ids=101');
  const [it] = r.json().items;
  assert.equal(it.cached, true);
  assert.equal(it.error, undefined);
});

test('zonas com JSON corrompido no banco não quebram a resposta', async () => {
  h.app.db.prepare('UPDATE garmin_activities SET hr_zones = ? WHERE id_garmin = ?').run('{nao-e-json', 101);
  const r = await get('/api/garmin/activities/details?ids=101');
  assert.equal(r.statusCode, 200, 'JSON.parse de cache corrompido não pode virar 500');
  // Sem credenciais da Garmin no harness, a busca do que falta falha e cai no
  // fallback — o que importa é o contrato: array, nunca `undefined`.
  assert.ok(Array.isArray(r.json().items[0].zones));
  h.app.db.prepare('UPDATE garmin_activities SET hr_zones = ? WHERE id_garmin = ?')
    .run(JSON.stringify([10, 20, 30, 40, 50]), 101);
});
