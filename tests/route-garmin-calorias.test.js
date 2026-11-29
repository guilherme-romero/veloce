'use strict';
// Teste de integração de GET /api/garmin/calorias-mensal (#182) — a agregação
// que alimenta o bloco de gasto calórico em Insights.
//
// Molde de tests/route-garmin-vo2max.test.js: app real por app-harness.js,
// SQLite temporário isolado (nunca o banco de produção), cookie de sessão
// forjado com o mesmo segredo do requireAuth.
//
// A agregação é SQL, e erro de agregação não aparece em teste de unidade: foi
// assim que a #186 quase gravou distância de passos no lugar da distância do
// dia. Aqui as somas são conferidas contra valores calculados à mão.
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

let h, cookie;

// Datas relativas ao mês corrente, para o teste não envelhecer quando o
// calendário virar. mesOffset(0) = mês atual, mesOffset(1) = mês passado.
function mesOffset(n) {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - n);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

test.before(() => {
  h = buildTestApp();
  cookie = h.authCookie();
  const ins = h.app.db.prepare(`INSERT INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, distancia_m, tempo_mov_s, calorias)
    VALUES (?, ?, 'road_biking', ?, ?, ?, ?, ?)`);

  // Mês atual: duas rides, para provar que agrupa e soma.
  //   900 kcal / 3600s + 600 kcal / 1800s = 1500 kcal em 5400s → 1000 kcal/h
  ins.run(1, 'r1', `${mesOffset(0)}-05`, `${mesOffset(0)}-05 07:00:00`, 30000, 3600, 900);
  ins.run(2, 'r2', `${mesOffset(0)}-18`, `${mesOffset(0)}-18 07:00:00`, 20000, 1800, 600);

  // Mês passado: uma ride com calorias e outra com calorias NULL. A NULL não
  // pode somar nada nem derrubar o mês.
  ins.run(3, 'r3', `${mesOffset(1)}-10`, `${mesOffset(1)}-10 07:00:00`, 40000, 7200, 1200);
  ins.run(4, 'r4', `${mesOffset(1)}-11`, `${mesOffset(1)}-11 07:00:00`, 10000, 1800, null);

  // Dois meses atrás: ride com tempo ZERO — a taxa é indefinida, não zero.
  ins.run(5, 'r5', `${mesOffset(2)}-20`, `${mesOffset(2)}-20 07:00:00`, 0, 0, 500);

  // Três meses atrás NÃO recebe nada: é o mês-lacuna, que não deve aparecer.

  // Muito antigo (40 meses), para provar o corte da janela.
  ins.run(6, 'antiga', `${mesOffset(40)}-01`, `${mesOffset(40)}-01 07:00:00`, 50000, 3600, 999);
});
test.after(() => cleanup(h));

const get = (url) => h.app.inject({ method: 'GET', url, headers: { cookie } });
const porMes = (body) => Object.fromEntries(body.items.map((i) => [i.mes, i]));

test('sem autenticação → 401', async () => {
  // O webroot do nginx é público (BUG-072): toda rota de dado precisa do gate.
  const res = await h.app.inject({ method: 'GET', url: '/api/garmin/calorias-mensal' });
  assert.equal(res.statusCode, 401);
});

test('agrupa por mês e soma kcal e segundos', async () => {
  const res = await get('/api/garmin/calorias-mensal?months=12');
  assert.equal(res.statusCode, 200);
  const m = porMes(res.json())[mesOffset(0)];
  assert.equal(m.atividades, 2, 'as duas rides do mês viram UMA linha');
  assert.equal(m.kcal, 1500, '900 + 600');
  assert.equal(m.segundos, 5400, '3600 + 1800');
});

test('kcalPorHora = kcal ÷ horas, arredondado', async () => {
  const m = porMes((await get('/api/garmin/calorias-mensal?months=12')).json());
  assert.equal(m[mesOffset(0)].kcalPorHora, 1000, '1500 kcal em 1,5h');
  assert.equal(m[mesOffset(1)].kcalPorHora, 480, '1200 kcal em 2,5h (7200+1800s)');
});

test('calorias NULL não soma, mas não derruba o mês', async () => {
  const m = porMes((await get('/api/garmin/calorias-mensal?months=12')).json())[mesOffset(1)];
  assert.equal(m.atividades, 2, 'a ride sem calorias conta como atividade');
  assert.equal(m.kcal, 1200, 'só a que tem dado soma — COALESCE, não NULL propagado');
  // O tempo dela entra no denominador: ela foi pedalada, o Garmin só não
  // devolveu kcal. É o comportamento esperado, e está afirmado aqui para não
  // mudar por acidente.
  assert.equal(m.segundos, 9000);
});

test('mês sem tempo em movimento → kcalPorHora null, nunca 0 nem Infinity', async () => {
  const m = porMes((await get('/api/garmin/calorias-mensal?months=12')).json())[mesOffset(2)];
  assert.equal(m.kcal, 500);
  assert.equal(m.segundos, 0);
  assert.equal(m.kcalPorHora, null, 'taxa indefinida ≠ taxa zero');
  assert.notEqual(m.kcalPorHora, 0);
});

test('mês sem nenhuma ride NÃO aparece no payload', async () => {
  // Quem preenche o eixo de 12 meses é o cliente; o servidor não inventa linha.
  const m = porMes((await get('/api/garmin/calorias-mensal?months=12')).json());
  assert.equal(m[mesOffset(3)], undefined, `${mesOffset(3)} não deveria constar`);
});

test('months limita a janela', async () => {
  const curta = porMes((await get('/api/garmin/calorias-mensal?months=1')).json());
  assert.ok(curta[mesOffset(0)], 'o mês corrente está na janela de 1 mês');

  const longa = porMes((await get('/api/garmin/calorias-mensal?months=60')).json());
  assert.ok(longa[mesOffset(40)], 'a ride de 40 meses atrás aparece na janela de 60');

  const doze = porMes((await get('/api/garmin/calorias-mensal?months=12')).json());
  assert.equal(doze[mesOffset(40)], undefined, 'e NÃO aparece na de 12');
});

test('months inválido ou extremo cai no default/teto, sem 500', async () => {
  for (const q of ['', '?months=abc', '?months=0', '?months=-5', '?months=9999']) {
    const res = await get('/api/garmin/calorias-mensal' + q);
    assert.equal(res.statusCode, 200, `months=${q}`);
    assert.ok(Array.isArray(res.json().items));
  }
});

test('a ordem é cronológica crescente', async () => {
  const itens = (await get('/api/garmin/calorias-mensal?months=60')).json().items;
  const meses = itens.map((i) => i.mes);
  assert.deepEqual(meses, [...meses].sort(), 'o cliente desenha na ordem recebida');
});

/* ── Decisão de produto afirmada em teste ────────────────────────────── */

test('calorias implausíveis ENTRAM na soma — é decisão de produto, não bug', async () => {
  // Produção tem duas atividades de fev/2026 com 2.364 e 2.098 kcal/h, que não
  // vêm do esforço: vieram erradas do Garmin. A decisão da #182 foi NÃO
  // filtrar, porque a linha de kcal/h faz o dado ruim se autodenunciar em vez
  // de inflar a barra em silêncio.
  //
  // Este teste existe para que ninguém "conserte" isso com um teto de
  // plausibilidade sem decidir de novo — se alguém adicionar o filtro, ele
  // quebra e força a conversa.
  const ins = h.app.db.prepare(`INSERT INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, distancia_m, tempo_mov_s, calorias)
    VALUES (?, ?, 'cycling', ?, ?, ?, ?, ?)`);
  ins.run(7, 'implausivel', `${mesOffset(4)}-15`, `${mesOffset(4)}-15 07:00:00`, 12700, 3000, 1970);
  ins.run(8, 'implausivel2', `${mesOffset(4)}-19`, `${mesOffset(4)}-19 07:00:00`, 26000, 4980, 2903);

  const m = porMes((await get('/api/garmin/calorias-mensal?months=12')).json())[mesOffset(4)];
  assert.equal(m.kcal, 4873, 'as duas somam inteiras, sem teto');
  assert.ok(m.kcalPorHora > 2000, `taxa de ${m.kcalPorHora} kcal/h — fisicamente impossível, e visível no gráfico`);
});
