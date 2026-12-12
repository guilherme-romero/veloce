'use strict';
/* As rotas de /api/calendar — e, por tabela, a MIGRAÇÃO da fatia 1 da #240.
 *
 * Este arquivo sobe o app REAL contra um banco novo, então ele é o único
 * lugar que prova três coisas que os testes de unidade não alcançam:
 *
 *   1. `db/init.js` cria `calendar_links` e as colunas novas de
 *      `calendar_sync_meta` e de `rides` — se um ALTER TABLE estiver errado,
 *      o boot morre aqui e não em produção;
 *   2. as três rotas exigem sessão (o hook de arquivo, que é por-arquivo
 *      neste projeto e já foi esquecido antes);
 *   3. `POST /api/rides` carimba `updated_at`, que é o que decide conflito.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

let h, cookie;
test.before(() => { h = buildTestApp(); cookie = h.authCookie(); });
test.after(() => cleanup(h));

const comSessao = (method, url) => h.app.inject({ method, url, headers: { cookie } });

/* ── A migração ─────────────────────────────────────────────────────── */

test('o boot cria calendar_links e as colunas novas', () => {
  const cols = (t) => h.app.db.prepare(`PRAGMA table_info(${t})`).all().map((c) => c.name);

  assert.deepEqual(cols('calendar_links').sort(),
    ['dia', 'event_id', 'marcador', 'origem', 'ride_id', 'span_dias', 'updated_at']);

  // ⚠️ A CHAVE é `ride_id` (#251): um evento multi-dia tem um passeio por dia,
  // e com `event_id` como PK o segundo dia era rejeitado. O invariante "um
  // passeio tem um evento" continua travado — agora pela própria PK.
  const pk = h.app.db.prepare("PRAGMA table_info(calendar_links)").all()
    .filter((c) => c.pk).map((c) => c.name);
  assert.deepEqual(pk, ['ride_id']);

  for (const c of ['sync_token', 'inbox_at', 'inbox_importados', 'inbox_atualizados',
    'inbox_ignorados', 'inbox_erro', 'inbox_excluidos', 'inbox_excluidos_total',
    'inbox_quarentena']) {
    assert.ok(cols('calendar_sync_meta').includes(c), `calendar_sync_meta.${c} faltando`);
  }
  assert.ok(cols('rides').includes('updated_at'), 'rides.updated_at faltando');

  /* #248: a tabela do soft delete espelha `rides`. Se alguém acrescentar
     coluna em `rides` e esquecer aqui, o dado se perde no caminho da exclusão
     — e só se descobre no dia em que precisar restaurar. */
  const emRides = cols('rides');
  const emExcluidos = cols('rides_excluidos');
  const faltando = emRides.filter((c) => !emExcluidos.includes(c));
  assert.deepEqual(faltando, [],
    `rides_excluidos não espelha rides — faltam: ${faltando.join(', ')}`);
  for (const c of ['excluido_em', 'motivo']) {
    assert.ok(emExcluidos.includes(c), `rides_excluidos.${c} faltando`);
  }

  // O índice por event_id é o que faz a leitura dos vínculos de um evento
  // multi-dia não varrer a tabela. O lado `ride_id` virou a PK, que já tem
  // índice próprio.
  const idx = h.app.db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'calendar_links'")
    .all().map((r) => r.name);
  assert.ok(idx.includes('idx_calendar_links_event'), `indices: ${idx}`);
});

test('rodar as migrações DUAS vezes não quebra (são idempotentes)', () => {
  // É o que acontece em todo restart do serviço. Um ALTER sem o catch de
  // "duplicate column" derrubaria o boot na segunda vez.
  const sqls = [
    'ALTER TABLE rides ADD COLUMN updated_at TEXT',
    'ALTER TABLE calendar_sync_meta ADD COLUMN sync_token TEXT',
  ];
  for (const sql of sqls) {
    assert.throws(() => h.app.db.exec(sql), /duplicate column/i,
      'a 2ª vez tem de falhar com "duplicate column", que é o erro que init.js engole');
  }
});

/* ── Autenticação ───────────────────────────────────────────────────── */

test('as três rotas de calendário exigem sessão', async () => {
  for (const [method, url] of [
    ['GET', '/api/calendar/status'],
    ['POST', '/api/calendar/resync'],
    ['POST', '/api/calendar/pull'],
  ]) {
    const r = await h.app.inject({ method, url });
    assert.ok(r.statusCode === 401 || r.statusCode === 403,
      `${method} ${url} sem cookie devolveu ${r.statusCode}`);
  }
});

/* ── Status ─────────────────────────────────────────────────────────── */

test('o status traz a IDA e a VOLTA separadas', async () => {
  // Achatar os dois num mapa só faria "parou de sincronizar" virar uma frase
  // ambígua: ida e volta têm toggle e modo de falha independentes.
  const r = await comSessao('GET', '/api/calendar/status');
  assert.equal(r.statusCode, 200);
  const s = r.json();
  assert.equal(typeof s.configurado, 'boolean');
  assert.equal(typeof s.pendentes, 'number');
  assert.ok(s.inbox, 'o sub-objeto inbox tem de existir');
  assert.equal(typeof s.inbox.ligado, 'boolean');
  assert.equal(s.inbox.janelaDias, 180);
  assert.equal(s.inbox.vinculos, 0);
  assert.equal(s.inbox.temSyncToken, false);
  // #248: sem exclusão nenhuma ainda, mas os campos existem — quarentena NULA
  // é "a última passada não recusou nada", e é o que a UI futura vai ler.
  assert.equal(s.inbox.quarentena, null);
  assert.ok('excluidosTotal' in s.inbox, 'o status tem de expor o acumulado de exclusões');
});

test('o pull devolve 503 enquanto a importação está desligada', async () => {
  // Opt-in: o perfil deste banco de teste nunca ligou `googleCalendarImport`.
  // 503 e não 400 — é configuração de servidor ausente, não erro do cliente
  // (o mesmo código que /api/push usa).
  const r = await comSessao('POST', '/api/calendar/pull');
  assert.equal(r.statusCode, 503);
  assert.match(r.json().error, /nao configurada|desligada/i);
});

/* ── O carimbo que decide conflito ──────────────────────────────────── */

test('POST e PUT em /api/rides carimbam updated_at', async () => {
  // ⚠️ Sem o carimbo, toda edição feita no Google passaria a ganhar o
  // conflito por falta de dado do nosso lado.
  const criado = await h.app.inject({
    method: 'POST', url: '/api/rides', headers: { cookie },
    payload: { id: 'ride_teste_carimbo', data: '2026-12-20', destino: 'Serra' },
  });
  assert.equal(criado.statusCode, 201);

  const lido = () => h.app.db.prepare('SELECT updated_at FROM rides WHERE id = ?')
    .get('ride_teste_carimbo').updated_at;
  const aoCriar = lido();
  assert.ok(aoCriar, 'o INSERT tem de carimbar');
  // ISO 8601 em UTC: o `updated` do Google também é UTC, e a comparação é
  // entre instantes do mesmo relógio.
  assert.match(aoCriar, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);

  await new Promise((r) => setTimeout(r, 5));
  const editado = await h.app.inject({
    method: 'PUT', url: '/api/rides/ride_teste_carimbo', headers: { cookie },
    payload: { destino: 'Outro' },
  });
  assert.equal(editado.statusCode, 200);
  assert.ok(lido() > aoCriar, 'o UPDATE tem de atualizar o carimbo');
});
