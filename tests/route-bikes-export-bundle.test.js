'use strict';
/* GET /api/bikes/export-bundle — a garagem inteira numa ida (#211).
 *
 * Por que existe: o export do cliente (js/storage.js) fazia `1 + 3N`
 * requisições — componentes, manutenções e retirados POR bike. Com 4 bikes,
 * 13 requisições para montar um bloco do JSON. E a de componentes já era
 * redundante desde a #44, porque `GET /api/bikes` embute `components`.
 *
 * Dois invariantes que valem teste, e não revisão de olho:
 *
 * 1. A rota ESTÁTICA não pode ser engolida pela paramétrica `/api/bikes/:id`.
 *    Se a ordem de registro mudar e o Fastify casar `:id = "export-bundle"`,
 *    o export volta 404 e o backup do usuário sai sem a garagem — em silêncio,
 *    porque o `catch` do exportJSON só escreve um warn no console.
 * 2. Bike sem componente, sem log e sem retirado precisa vir com os três
 *    campos como ARRAY VAZIO, não ausentes: o cliente mapeia com `(x || [])`,
 *    mas o JSON exportado é lido por humanos e por `importJSON`.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

let h, cookie;

test.before(() => {
  h = buildTestApp();
  cookie = h.authCookie();
  const db = h.app.db;
  db.prepare(`INSERT INTO bikes (id, nome, marca, modelo, tipo, peso_kg, ano, km_inicial, active_since, active)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('b-cheia', 'Bike Cheia', 'Specialized', 'Epic', 'MTB', 11.2, 2024, 1200, '2026-01-10', 1);
  db.prepare(`INSERT INTO bikes (id, nome, marca, modelo, tipo, peso_kg, ano, km_inicial, active_since, active)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('b-vazia', 'Bike Vazia', null, null, 'Speed', null, null, 0, null, 0);

  db.prepare(`INSERT INTO bike_components (id, bike_id, tipo, vida_util_km, km_at_install, tem_limpeza)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run('c1', 'b-cheia', 'corrente', 4000, 0, 1);
  db.prepare(`INSERT INTO bike_components (id, bike_id, tipo, vida_util_km, km_at_install, tem_limpeza)
              VALUES (?, ?, ?, ?, ?, ?)`)
    .run('c2', 'b-cheia', 'pneu_dianteiro', 5000, 200, 0);

  db.prepare(`INSERT INTO bike_maintenance_log (id, bike_id, component_id, tipo_evento, data, km_bike, notas)
              VALUES (?, ?, ?, ?, ?, ?, ?)`)
    .run('l1', 'b-cheia', 'c1', 'limpeza', '2026-11-20', 2400, 'desengraxante');

  db.prepare(`INSERT INTO bike_retired_components
              (id, bike_id, component_id, tipo, marca, modelo, vida_util_km, km_rodado, dias_uso, data_install, data_substituicao, rating, review)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run('r1', 'b-cheia', 'c1', 'corrente', 'KMC', 'X11', 4000, 3800, 300, '2026-01-10', '2026-11-05', 4, 'durou bem');
});
test.after(() => cleanup(h));

const bundle = () => h.app.inject({ method: 'GET', url: '/api/bikes/export-bundle', headers: { cookie } });

test('sem autenticação → 401 (webroot é público — BUG-072)', async () => {
  const r = await h.app.inject({ method: 'GET', url: '/api/bikes/export-bundle' });
  assert.equal(r.statusCode, 401);
});

test('a rota estática não é engolida pela paramétrica /api/bikes/:id', async () => {
  const r = await bundle();
  assert.equal(r.statusCode, 200, 'se casar com :id="export-bundle", isto vira 404 e o backup sai sem garagem');
  assert.ok(Array.isArray(r.json()), 'devolve a lista de bikes, não um objeto de erro');
});

test('uma ida traz bike + componentes + log + retirados', async () => {
  const lista = (await bundle()).json();
  const cheia = lista.find((b) => b.id === 'b-cheia');
  assert.ok(cheia, 'a bike está na lista');
  assert.equal(cheia.nome, 'Bike Cheia');
  assert.equal(cheia.components.length, 2, 'os dois componentes vieram embutidos');
  assert.equal(cheia.maintenanceLog.length, 1);
  assert.equal(cheia.maintenanceLog[0].tipoEvento, 'limpeza');
  assert.equal(cheia.retiredComponents.length, 1);
  assert.equal(cheia.retiredComponents[0].marca, 'KMC');
  assert.equal(cheia.retiredComponents[0].rating, 4);
});

test('bike sem nada traz os três campos como array vazio, não ausentes', async () => {
  const vazia = (await bundle()).json().find((b) => b.id === 'b-vazia');
  assert.ok(vazia);
  for (const campo of ['components', 'maintenanceLog', 'retiredComponents']) {
    assert.ok(Array.isArray(vazia[campo]), `${campo} tem de ser array`);
    assert.equal(vazia[campo].length, 0);
  }
});

test('traz as estatísticas calculadas, como o GET /api/bikes', async () => {
  // O export guarda kmTotal e atividades; se o bundle não os calculasse, o JSON
  // sairia com os campos vazios e ninguém perceberia até alguém ler o backup.
  const cheia = (await bundle()).json().find((b) => b.id === 'b-cheia');
  assert.ok('kmTotal' in cheia, 'kmTotal presente');
  assert.ok('atividades' in cheia, 'atividades presente');
  assert.equal(typeof cheia.kmTotal, 'number');
});

test('as rotas por bike continuam existindo — o corte é reversível', async () => {
  // Enquanto houver chamador das rotas unitárias, elas ficam. O bundle é
  // adição, não substituição.
  for (const url of ['/api/bikes/b-cheia/components',
                     '/api/bikes/b-cheia/maintenance-log',
                     '/api/bikes/b-cheia/retired-components']) {
    const r = await h.app.inject({ method: 'GET', url, headers: { cookie } });
    assert.equal(r.statusCode, 200, url);
  }
});
