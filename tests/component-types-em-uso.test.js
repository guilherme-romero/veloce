'use strict';
/* DELETE de tipo de componente EM USO responde 409 (#382, parte 3).
 *
 * Antes, apagar um tipo em uso deixava os componentes com a chave crua
 * `custom:<id>` na coluna `tipo`, e a UI passava a exibir o id em vez do nome —
 * o próprio `routes/report.js:114` registra esse sintoma. Medido em produção em
 * 23/12/2026: há 1 componente com tipo `custom:`, então o caso não é hipotético.
 *
 * 409 e não 400: o pedido está correto, o estado é que impede.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

const h = buildTestApp();
const cookie = h.authCookie();
test.after(() => cleanup(h));


test('DELETE de tipo EM USO responde 409 e não apaga', async () => {
  /* Sem isto o componente ficava com a chave crua `custom:<id>` na coluna
     `tipo`, e a UI passava a exibir o id em vez do nome — o próprio
     `routes/report.js:114` registra esse sintoma. Medido em produção: há 1
     componente com tipo `custom:`, então o caso não é hipotético. */
  {
    const criar = await h.app.inject({
      method: 'POST', url: '/api/component-types', headers: { cookie },
      payload: { id: 'corrente-xpto', nome: 'Corrente XPTO', vidaUtilKm: 5000 },
    });
    assert.strictEqual(criar.statusCode, 201, criar.body);

    // Uma bike e um componente usando o tipo.
    h.app.db.prepare("INSERT INTO bikes (id, nome, tipo) VALUES ('b1','Bike','Speed')").run();
    h.app.db.prepare(`INSERT INTO bike_components (id, bike_id, tipo, vida_util_km, km_at_install)
                      VALUES ('c1','b1','custom:corrente-xpto',5000,0)`).run();

    const del = await h.app.inject({ method: 'DELETE', url: '/api/component-types/corrente-xpto', headers: { cookie } });
    assert.strictEqual(del.statusCode, 409, del.body);
    assert.strictEqual(del.json().emUso, 1, 'a resposta diz QUANTOS usam, para a UI explicar');

    const resta = h.app.db.prepare("SELECT COUNT(*) c FROM custom_component_types WHERE id = 'corrente-xpto'").get().c;
    assert.strictEqual(resta, 1, 'o tipo não pode ter sido apagado');
  }
});

test('DELETE de tipo SEM uso continua funcionando', async () => {
  {
    await h.app.inject({
      method: 'POST', url: '/api/component-types', headers: { cookie },
      payload: { id: 'pneu-xpto', nome: 'Pneu XPTO', vidaUtilKm: 3000 },
    });
    const del = await h.app.inject({ method: 'DELETE', url: '/api/component-types/pneu-xpto', headers: { cookie } });
    assert.strictEqual(del.statusCode, 200, del.body);
    // E 404 continua sendo 404, não 409.
    const inexistente = await h.app.inject({ method: 'DELETE', url: '/api/component-types/nao-existe', headers: { cookie } });
    assert.strictEqual(inexistente.statusCode, 404);
  }
});
