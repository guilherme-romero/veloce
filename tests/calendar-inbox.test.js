'use strict';
/* A VOLTA do Google Calendar — `calendar-inbox` (#240 fatia 1).
 *
 * O caso que justifica este arquivo existir é o PRIMEIRO teste: um full sync
 * sobre o calendário como ele está HOJE em produção — 26 eventos que a
 * v2.12.45 escreveu SEM a marca de origem — não pode criar nenhum passeio.
 * Esse defeito só apareceria na primeira execução em produção, e é
 * exatamente o tipo de erro que dado sintético não pega se o caso certo não
 * estiver escrito.
 *
 * Nada aqui toca rede: o cliente do Google é injetado por `deps`.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SERVER_DIR = path.join(__dirname, '..', 'server');
const Database = require(require.resolve('better-sqlite3', { paths: [SERVER_DIR] }));

// Env ANTES dos requires: server/config.js é singleton e aborta sem estas.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-inbox-'));
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = 'x';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = DIR;
process.env.GOOGLE_CALENDAR_ID = 'veloce-test@group.calendar.google.com';
process.env.GOOGLE_SA_KEY_FILE = path.join(DIR, 'google-sa.json');

const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
fs.writeFileSync(process.env.GOOGLE_SA_KEY_FILE, JSON.stringify({
  client_email: 'veloce-bot@exemplo.iam.gserviceaccount.com',
  private_key: privateKey,
}), { mode: 0o600 });

const inbox = require('../server/services/calendar-inbox.js');
const outbox = require('../server/services/calendar-outbox.js');
const CE = require('../server/services/calendar-event.js');

const log = { info() {}, warn() {}, error() {}, debug() {} };
const TZ = { timeZone: 'America/Sao_Paulo' };
// ⚠️ "Hoje" TEM de ser lido no fuso do CALENDÁRIO, a mesma fonte que o código
// usa (calendar-inbox.js:694 — e o comentário ali explica por que não é o fuso
// do processo). Isto era `diaLocalKey(new Date())`, o dia local de QUEM RODA o
// teste: num runner em UTC, das 00:00 às 03:00, os dois divergem um dia e os
// três casos de borda "passado/futuro" falhavam — foi assim que a CI reprovou
// um PR que passava na máquina de desenvolvimento, às 23h em São Paulo.
const hoje = CE.instanteNoFuso(new Date().toISOString(), TZ.timeZone).data;
const amanha = CE.somaDias(hoje, 1);
const ontem = CE.somaDias(hoje, -1);

/* ── Banco temporário com o schema real ──────────────────────────────── */

function novoDb({ ida = true, volta = true } = {}) {
  const db = new Database(path.join(DIR, `t-${Math.random().toString(36).slice(2)}.db`));
  db.exec(fs.readFileSync(path.join(SERVER_DIR, 'db', 'schema-training.sql'), 'utf8'));
  db.prepare('INSERT INTO user_profile (id, payload) VALUES (1, ?)')
    .run(JSON.stringify({ googleCalendarSync: ida, googleCalendarImport: volta }));
  inbox._reset();
  outbox._reset();
  return db;
}

function inserirRide(db, over = {}) {
  const r = {
    id: 'ride_' + Math.random().toString(36).slice(2), data: amanha,
    destino: 'Serra', distancia: 40, altitude: 500, hora_inicio: '07:00',
    tempo_estimado: '2h 00min', dificuldade: 'media', notas: '', updated_at: null,
    ...over,
  };
  db.prepare(`INSERT INTO rides (id, data, destino, distancia, altitude, hora_inicio,
      tempo_estimado, dificuldade, notas, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.id, r.data, r.destino, r.distancia, r.altitude, r.hora_inicio,
      r.tempo_estimado, r.dificuldade, r.notas, r.updated_at);
  return db.prepare('SELECT * FROM rides WHERE id = ?').get(r.id);
}

/** O evento como o Google o devolveria para um passeio nosso. */
function eventoDoRide(row, { comMarca = true, updated = '2026-01-01T00:00:00.000Z' } = {}) {
  const ev = CE.montarEvento(outbox._rowToRide(row), TZ).event;
  const google = { ...ev, updated, status: 'confirmed' };
  // O Google devolve `dateTime` com offset, não com `timeZone` separada.
  if (ev.start.dateTime) {
    google.start = { dateTime: `${ev.start.dateTime}-03:00`, timeZone: 'America/Sao_Paulo' };
    google.end = { dateTime: `${ev.end.dateTime}-03:00`, timeZone: 'America/Sao_Paulo' };
  }
  // ⚠️ Os 26 eventos que existem HOJE no calendário nasceram sem esta marca.
  if (!comMarca) delete google.extendedProperties;
  return google;
}

/** Evento criado por uma pessoa no Google: id aleatório, nenhuma marca nossa. */
function eventoDoGoogle(over = {}) {
  return {
    id: 'g' + crypto.randomBytes(8).toString('hex'),
    status: 'confirmed',
    summary: 'Pedal com a turma',
    start: { dateTime: `${amanha}T06:00:00-03:00`, timeZone: 'America/Sao_Paulo' },
    end: { dateTime: `${amanha}T09:30:00-03:00`, timeZone: 'America/Sao_Paulo' },
    updated: new Date().toISOString(),
    ...over,
  };
}

/**
 * Cliente do Google falso. `paginas` é uma lista de respostas; cada chamada
 * consome a próxima, para poder encenar 410 → full sync.
 */
function stubCal(respostas) {
  const lista = Array.isArray(respostas) ? respostas.slice() : [respostas];
  const chamadas = [];
  return {
    chamadas,
    listarEventos(opts) {
      chamadas.push(opts || {});
      const r = lista.length > 1 ? lista.shift() : lista[0];
      if (r instanceof Error) return Promise.reject(r);
      return Promise.resolve({
        eventos: r.eventos || [], nextSyncToken: r.nextSyncToken || null,
        expirado: !!r.expirado, full: !(opts && opts.syncToken),
      });
    },
    upsertEvent() { return Promise.resolve(true); },
    deleteEvent() { return Promise.resolve(true); },
    patchEvent() { return Promise.resolve(true); },
  };
}

/** Marca o full sync como recém-feito, para o pull usar o caminho incremental. */
function fullRecente(db, token) {
  db.prepare(`INSERT INTO calendar_sync_meta (id, sync_token, inbox_full_at)
      VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET
      sync_token = excluded.sync_token, inbox_full_at = excluded.inbox_full_at`)
    .run(token, new Date().toISOString());
}

const rides = (db) => db.prepare('SELECT * FROM rides ORDER BY data, id').all();
const vinculos = (db) => db.prepare('SELECT * FROM calendar_links').all();
const meta = (db) => db.prepare('SELECT * FROM calendar_sync_meta WHERE id = 1').get() || {};

/* ═══════════════════════════════════════════════════════════════════════
   1. A ARMADILHA PRINCIPAL — o eco dos nossos próprios eventos
═══════════════════════════════════════════════════════════════════════ */

test('o PRIMEIRO full sync sobre os 26 eventos SEM MARCA não cria nenhum passeio', async () => {
  // Estado real do calendário em 09/12/2026: a v2.12.45 exportou 26 passeios
  // ANTES de `extendedProperties` existir. Sem a rede de segurança do id
  // derivado (`sha1(ride_id)`), a supressão de eco não reconheceria nenhum e
  // os 26 voltariam DUPLICADOS.
  const db = novoDb();
  const nossos = [];
  for (let i = 0; i < 26; i++) {
    nossos.push(inserirRide(db, { data: CE.somaDias(hoje, i + 1), destino: `Destino ${i}` }));
  }
  const eventos = nossos.map((r) => eventoDoRide(r, { comMarca: false }));

  const cal = stubCal({ eventos, nextSyncToken: 'tok-1' });
  const c = await inbox.puxar(db, log, { calendar: cal });

  assert.equal(c.importados, 0, 'NENHUM passeio novo — eles já estão aqui');
  assert.equal(rides(db).length, 26, 'e nada duplicado');
  assert.equal(c.adotados, 26, 'os 26 viram vínculo adotado, sem tocar no passeio');
  assert.equal(c.atualizados, 0, 'nem contam como edição alheia');
  assert.equal(vinculos(db).length, 26);
  assert.equal(meta(db).sync_token, 'tok-1');
});

test('o eco do nosso próprio upsert não importa nada', async () => {
  // Fluxo completo: o outbox escreve no Google (e grava o marcador), o pull
  // seguinte lê o evento que acabamos de escrever.
  const db = novoDb();
  const ride = inserirRide(db);
  const escritos = [];
  const calIda = {
    upsertEvent(ev) { escritos.push(ev); return Promise.resolve(true); },
    deleteEvent() { return Promise.resolve(true); },
  };
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride: outbox._rowToRide(ride) });
  await outbox.drenar(db, log, { calendar: calIda });
  assert.equal(escritos.length, 1);
  assert.equal(vinculos(db).length, 1, 'o upsert bem-sucedido grava o vínculo e o marcador');

  const comoVolta = { ...escritos[0], updated: new Date().toISOString() };
  comoVolta.start = { dateTime: `${escritos[0].start.dateTime}-03:00`, timeZone: 'America/Sao_Paulo' };
  comoVolta.end = { dateTime: `${escritos[0].end.dateTime}-03:00`, timeZone: 'America/Sao_Paulo' };

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [comoVolta] }) });
  assert.equal(c.importados, 0);
  assert.equal(c.atualizados, 0);
  assert.equal(c.ignorados, 1, 'hash igual = ninguém tocou');
});

test('round-trip não acumula 🚲 nem muda o destino', async () => {
  const db = novoDb();
  const ride = inserirRide(db, { destino: 'Serra do Japi' });
  const ev = eventoDoRide(ride);
  // Duas passadas: se o destino mudasse, mudaria na primeira.
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(db.prepare('SELECT destino FROM rides WHERE id = ?').get(ride.id).destino,
    'Serra do Japi');
});

/* ═══════════════════════════════════════════════════════════════════════
   2. Importação de evento nascido no Google
═══════════════════════════════════════════════════════════════════════ */

test('evento criado no Google vira passeio, com os defaults do importado', async () => {
  const db = novoDb();
  const ev = eventoDoGoogle({ summary: 'Pedal com a turma', description: 'levar câmara' });
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });

  assert.equal(c.importados, 1);
  const r = rides(db);
  assert.equal(r.length, 1);
  assert.equal(r[0].data, amanha);
  assert.equal(r[0].hora_inicio, '06:00');
  assert.equal(r[0].tempo_estimado, '3h 30min');
  assert.equal(r[0].destino, 'Pedal com a turma');
  assert.equal(r[0].notas, 'levar câmara');
  // Defaults: o evento não tem como saber estes números.
  assert.equal(r[0].distancia, 0);
  assert.equal(r[0].altitude, 0);
  assert.equal(r[0].dificuldade, 'media', 'tem CHECK no schema');
  assert.equal(r[0].updated_at, ev.updated);

  const v = vinculos(db);
  assert.equal(v.length, 1);
  assert.equal(v[0].origem, 'google', 'é o que depois distingue "0 porque importado" de "0 digitado"');
  assert.equal(v[0].event_id, ev.id);
});

test('importar DUAS vezes o mesmo evento não duplica o passeio', async () => {
  const db = novoDb();
  const ev = eventoDoGoogle();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.importados, 0);
  assert.equal(rides(db).length, 1);
});

test('o passeio importado NÃO é reescrito no Google logo depois', async () => {
  // Enfileirar upsert aqui jogaria o nosso `🚲` e o rodapé "— Veloce" em cima
  // do evento que o usuário acabou de criar na interface dele.
  const db = novoDb();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [eventoDoGoogle()] }) });
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM calendar_outbox').get().n, 0);
});

test('editar no Veloce um passeio IMPORTADO usa o id do Google, sem duplicar', async () => {
  // ⚠️ O defeito que isto impede: o upsert usaria `sha1(ride_id)`, criaria um
  // SEGUNDO evento e deixaria o original intocado — passeio duplicado no
  // calendário, para sempre.
  const db = novoDb();
  const ev = eventoDoGoogle();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  const ride = rides(db)[0];

  db.prepare('UPDATE rides SET destino = ? WHERE id = ?').run('Outro lugar', ride.id);
  const atual = db.prepare('SELECT * FROM rides WHERE id = ?').get(ride.id);
  outbox.enfileirar(db, { rideId: ride.id, op: 'sync', ride: outbox._rowToRide(atual) });

  const puts = []; const patches = [];
  await outbox.drenar(db, log, {
    calendar: {
      upsertEvent(e) { puts.push(e); return Promise.resolve(true); },
      patchEvent(id, campos) { patches.push({ id, campos }); return Promise.resolve(true); },
      deleteEvent() { return Promise.resolve(true); },
    },
  });
  // ⚠️ PATCH, não PUT: o PUT substitui o recurso inteiro e apagaria
  // convidados, local e cor do evento que o USUÁRIO criou no Google.
  assert.equal(puts.length, 0, 'evento nascido no Google não leva PUT');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].id, ev.id, 'o id do evento vem do VÍNCULO, não do sha1');
  assert.notEqual(patches[0].id, CE.eventIdDeRide(ride.id));
  assert.deepEqual(Object.keys(patches[0].campos).sort(),
    ['description', 'end', 'start', 'summary'], 'só os campos que são nossos');
});

test('passeio nascido AQUI continua levando PUT (é o que ressuscita cancelado)', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride: outbox._rowToRide(ride) });
  const puts = []; const patches = [];
  await outbox.drenar(db, log, {
    calendar: {
      upsertEvent(e) { puts.push(e); return Promise.resolve(true); },
      patchEvent(id, c) { patches.push(id); return Promise.resolve(true); },
      deleteEvent() { return Promise.resolve(true); },
    },
  });
  assert.equal(puts.length, 1);
  assert.equal(patches.length, 0);
});

test('PATCH em evento que o usuário apagou no Google (404) recria', async () => {
  const db = novoDb();
  const ev = eventoDoGoogle();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  const ride = rides(db)[0];
  outbox.enfileirar(db, { rideId: ride.id, op: 'sync', ride: outbox._rowToRide(ride) });

  const puts = [];
  await outbox.drenar(db, log, {
    calendar: {
      patchEvent() { return Promise.resolve(false); },   // 404
      upsertEvent(e) { puts.push(e); return Promise.resolve(true); },
      deleteEvent() { return Promise.resolve(true); },
    },
  });
  assert.equal(puts.length, 1, 'o passeio existe aqui, então o evento é recriado');
  assert.equal(puts[0].id, ev.id);
});

/* ═══════════════════════════════════════════════════════════════════════
   3. Conflito — editado nos dois lados antes do pull
═══════════════════════════════════════════════════════════════════════ */

test('edição do Google mais NOVA que a do Veloce é aplicada, só nos 5 campos', async () => {
  const db = novoDb();
  const ride = inserirRide(db, {
    destino: 'Serra', distancia: 40, altitude: 500, dificuldade: 'alta',
    updated_at: '2026-01-01T10:00:00.000Z',
  });
  // Primeiro pull adota o marcador (o evento é nosso, sem histórico).
  const ev = eventoDoRide(ride);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();

  // Agora o usuário mexe NO GOOGLE: muda o título e a hora.
  const editado = {
    ...ev, summary: '🚲 Pico do Jaraguá', updated: '2026-06-01T10:00:00.000Z',
    start: { dateTime: `${amanha}T05:15:00-03:00`, timeZone: 'America/Sao_Paulo' },
    end: { dateTime: `${amanha}T08:15:00-03:00`, timeZone: 'America/Sao_Paulo' },
  };
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [editado] }) });
  assert.equal(c.atualizados, 1);

  const r = db.prepare('SELECT * FROM rides WHERE id = ?').get(ride.id);
  assert.equal(r.destino, 'Pico do Jaraguá');
  assert.equal(r.hora_inicio, '05:15');
  assert.equal(r.tempo_estimado, '3h 00min');
  // ⚠️ A LISTA FECHADA. Importar os defaults aqui apagaria o que o usuário
  // digitou no Veloce a cada edição feita no calendário.
  assert.equal(r.distancia, 40, 'distancia NUNCA volta do Google');
  assert.equal(r.altitude, 500, 'altitude NUNCA volta do Google');
  assert.equal(r.dificuldade, 'alta', 'dificuldade NUNCA volta do Google');
});

test('o Veloce ganha quando a edição dele é mais nova — e volta para o Google', async () => {
  const db = novoDb();
  const ride = inserirRide(db, { destino: 'Serra', updated_at: '2026-06-02T00:00:00.000Z' });
  const ev = eventoDoRide(ride);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();

  const editadoAntes = { ...ev, summary: '🚲 Versao do Google', updated: '2026-06-01T00:00:00.000Z' };
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [editadoAntes] }) });

  assert.equal(c.conflitos, 1);
  assert.equal(c.atualizados, 0);
  assert.equal(db.prepare('SELECT destino FROM rides WHERE id = ?').get(ride.id).destino, 'Serra');
  // Sem reenfileirar, o calendário ficaria divergente para sempre e o pull
  // seguinte veria a mesma diferença.
  const f = db.prepare('SELECT * FROM calendar_outbox WHERE ride_id = ?').get(ride.id);
  assert.ok(f, 'o estado do Veloce tem de voltar para o Google');
  assert.equal(f.op, 'upsert');
});

test('empate no relógio vai para o Veloce (a decisão registrada)', async () => {
  const db = novoDb();
  const quando = '2026-06-01T12:00:00.000Z';
  const ride = inserirRide(db, { destino: 'Serra', updated_at: quando });
  const ev = eventoDoRide(ride);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();

  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [{ ...ev, summary: '🚲 Empate', updated: quando }] }),
  });
  assert.equal(c.conflitos, 1);
  assert.equal(db.prepare('SELECT destino FROM rides WHERE id = ?').get(ride.id).destino, 'Serra');
});

test('passeio com updated_at NULO perde para a edição do Google', async () => {
  // Passeio anterior a esta versão: nunca foi tocado desde que a coluna
  // existe, então a edição do Google é, por definição, a mais recente.
  const db = novoDb();
  const ride = inserirRide(db, { destino: 'Serra', updated_at: null });
  const ev = eventoDoRide(ride);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [{ ...ev, summary: '🚲 Novo', updated: new Date().toISOString() }] }),
  });
  assert.equal(c.atualizados, 1);
  assert.equal(db.prepare('SELECT destino FROM rides WHERE id = ?').get(ride.id).destino, 'Novo');
});

/* ═══════════════════════════════════════════════════════════════════════
   4. O que a fatia 1 DELIBERADAMENTE não faz
═══════════════════════════════════════════════════════════════════════ */

test('lápide de evento SEM VÍNCULO não exclui nada', async () => {
  /* O que identifica "qual passeio é este evento?" na exclusão é o VÍNCULO, e
     só ele — a lápide não traz os campos do evento, então não há projeção para
     comparar, nem marca, nem nada. Sem vínculo, a lápide é o eco de uma
     exclusão nossa (o Veloce apagou, o outbox apagou no Google) ou um evento
     que nunca virou passeio aqui. Nos dois casos: não mexer.

     É deliberadamente conservador. Um evento legado da v2.12.45 que tenha
     perdido o vínculo não será excluído pelo Google — e "deixa de apagar" é o
     lado certo para errar numa feature que destrói dado de treino. */
  const db = novoDb();
  const ride = inserirRide(db);
  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [{ ...eventoDoRide(ride), status: 'cancelled' }] }),
  });
  assert.equal(c.cancelados, 1, 'a lápide é vista e contada');
  assert.equal(c.excluidos, 0);
  assert.equal(rides(db).length, 1);
});

test('as lápides somam no acumulado — a medição que decide a fatia 2 (#248)', async () => {
  /* O por-passada NÃO serve para decidir: uma lápide chega num pull e o
     `syncToken` nunca mais a devolve, então `cancelados` volta a 0 na passada
     seguinte. É o total que responde "a fatia 2 tem demanda real?". */
  const db = novoDb();
  const a = inserirRide(db, { destino: 'Serra' });
  const b = inserirRide(db, { destino: 'Litoral' });

  await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [{ ...eventoDoRide(a), status: 'cancelled' }] }),
  });
  assert.equal(inbox.status(db).canceladosTotal, 1);

  inbox._reset();
  await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [{ ...eventoDoRide(b), status: 'cancelled' }] }),
  });
  const s = inbox.status(db);
  assert.equal(s.cancelados, 1, 'o campo da última passada continua sendo da última passada');
  assert.equal(s.canceladosTotal, 2, 'o acumulado é o que cresce');

  inbox._reset();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [] }) });
  const z = inbox.status(db);
  assert.equal(z.cancelados, 0, 'passada sem lápide zera o por-passada');
  assert.equal(z.canceladosTotal, 2, 'e não derruba o acumulado');
  assert.equal(rides(db).length, 2, 'nenhuma passada destruiu passeio');
});

test('passeio excluído no Veloce NÃO ressuscita pelo evento que sobrou', async () => {
  // ⚠️ O pior defeito possível numa sincronização de ida e volta. O vínculo
  // existe, o passeio não — criar aqui traria de volta o que o usuário
  // apagou.
  const db = novoDb();
  const ride = inserirRide(db);
  const ev = eventoDoRide(ride);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  db.prepare('DELETE FROM rides WHERE id = ?').run(ride.id);

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.importados, 0, 'nada de ressurreição');
  assert.equal(rides(db).length, 0);
  assert.equal(vinculos(db).length, 0, 'o vínculo órfão sai de cena');
});

test('evento nosso sem vínculo cujo passeio já não existe também não ressuscita', async () => {
  // Mesmo caso, pela via do id derivado: nenhum vínculo registrado, mas o
  // sha1 do evento não bate com passeio nenhum → viraria criação se não
  // fosse o `rideIdMarcado` da própria marca de origem.
  const db = novoDb();
  const ride = inserirRide(db);
  const ev = eventoDoRide(ride);
  db.prepare('DELETE FROM rides WHERE id = ?').run(ride.id);
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.importados, 0);
  assert.equal(rides(db).length, 0);
});

/* ═══════════════════════════════════════════════════════════════════════
   5. Janela, recorrência e o teto de 180 dias
═══════════════════════════════════════════════════════════════════════ */

test('evento além do teto de 180 dias é ignorado', async () => {
  const db = novoDb();
  const longe = CE.somaDias(hoje, inbox.JANELA_DIAS + 1);
  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [eventoDoGoogle({ start: { date: longe }, end: { date: CE.somaDias(longe, 1) } })] }),
  });
  assert.equal(c.foraDaJanela, 1);
  assert.equal(rides(db).length, 0);
});

test('evento no PASSADO é ignorado — o escopo acordado é só o futuro', async () => {
  const db = novoDb();
  const ontem = CE.somaDias(hoje, -1);
  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [eventoDoGoogle({ start: { date: ontem }, end: { date: hoje } })] }),
  });
  assert.equal(c.foraDaJanela, 1);
  assert.equal(rides(db).length, 0);
});

test('recorrência EXPANDIDA cria N passeios, e o teto corta o resto', async () => {
  // `singleEvents=true` devolve instâncias. Uma recorrência semanal sem data
  // final é infinita no Google; o teto de janela é o que a torna finita aqui.
  const db = novoDb();
  const eventos = [];
  for (let semana = 0; semana < 60; semana++) {
    const dia = CE.somaDias(hoje, 7 * semana + 1);
    eventos.push(eventoDoGoogle({
      id: `mestre_${semana}`, recurringEventId: 'mestre',
      summary: 'Treino de terça',
      start: { dateTime: `${dia}T20:00:00-03:00` },
      end: { dateTime: `${dia}T21:30:00-03:00` },
    }));
  }
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos }) });

  // 60 semanas = 420 dias; só as que caem dentro de 180 entram.
  assert.ok(c.importados > 0 && c.importados < 60, `importou ${c.importados}`);
  assert.equal(c.importados + c.foraDaJanela, 60, 'nenhuma instância se perde sem ser contada');
  for (const r of rides(db)) {
    assert.ok(r.data <= CE.somaDias(hoje, inbox.JANELA_DIAS), `${r.data} passou do teto`);
    assert.equal(r.hora_inicio, '20:00');
    assert.equal(r.tempo_estimado, '1h 30min');
  }
});

/* ═══════════════════════════════════════════════════════════════════════
   6. syncToken, 410 e falha de rede
═══════════════════════════════════════════════════════════════════════ */

test('syncToken é guardado e reusado na passada seguinte', async () => {
  const db = novoDb();
  const cal = stubCal({ eventos: [], nextSyncToken: 'tok-A' });
  await inbox.puxar(db, log, { calendar: cal });
  assert.equal(meta(db).sync_token, 'tok-A');
  assert.equal(cal.chamadas[0].syncToken, null, 'a primeira é full');

  assert.ok(meta(db).inbox_full_at, 'o full carimba inbox_full_at');

  inbox._reset();
  const cal2 = stubCal({ eventos: [], nextSyncToken: 'tok-B' });
  await inbox.puxar(db, log, { calendar: cal2 });
  assert.equal(cal2.chamadas[0].syncToken, 'tok-A', 'a segunda é incremental');
  assert.equal(meta(db).sync_token, 'tok-B');
});

test('410 vira FULL SYNC automático, sem perder evento', async () => {
  // O Google invalida o token quando passa tempo demais. Tratar como falha
  // transitória repetiria o mesmo token morto para sempre, em silêncio.
  const db = novoDb();
  fullRecente(db, 'tok-velho');
  const ev = eventoDoGoogle();
  const cal = stubCal([
    { expirado: true },
    { eventos: [ev], nextSyncToken: 'tok-novo' },
  ]);

  const c = await inbox.puxar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.length, 2);
  assert.equal(cal.chamadas[0].syncToken, 'tok-velho');
  assert.equal(cal.chamadas[1].syncToken, null, 'a segunda chamada é full');
  assert.equal(c.importados, 1, 'o evento não se perde no recomeço');
  assert.equal(meta(db).sync_token, 'tok-novo');
});

test('falha de rede NÃO avança o cursor — a próxima passada relê o mesmo', async () => {
  // É o que dispensa uma tabela de entrada: nada se perde numa falha.
  const db = novoDb();
  fullRecente(db, 'tok-X');
  const c = await inbox.puxar(db, log, { calendar: stubCal(new Error('socket hang up')) });
  assert.ok(c.erro, 'o erro é devolvido, não engolido');
  assert.equal(meta(db).sync_token, 'tok-X', 'o cursor fica onde estava');
  assert.match(meta(db).inbox_erro, /socket hang up/, 'e a falha FALA (a lição do #194)');
});

test('o diagnóstico do status mostra a última passada', async () => {
  const db = novoDb();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [eventoDoGoogle()], nextSyncToken: 't' }) });
  const s = inbox.status(db);
  assert.equal(s.ligado, true);
  assert.equal(s.temSyncToken, true);
  assert.equal(s.importados, 1);
  assert.equal(s.vinculos, 1);
  assert.equal(s.janelaDias, inbox.JANELA_DIAS);
  assert.ok(s.ultimoPullAt);
  assert.equal(s.erro, null);
});

/* ═══════════════════════════════════════════════════════════════════════
   7. Gates
═══════════════════════════════════════════════════════════════════════ */

test('toggle da VOLTA desligado não lê nada, mesmo com a ida ligada', async () => {
  // Opt-in próprio: quem aceitou escrever no Google não aceitou
  // automaticamente que o Google crie passeio aqui.
  const db = novoDb({ ida: true, volta: false });
  assert.equal(inbox.habilitado(db), false);
  const cal = stubCal({ eventos: [eventoDoGoogle()] });
  const c = await inbox.puxar(db, log, { calendar: cal });
  assert.equal(c.pulado, 'desligado');
  assert.equal(cal.chamadas.length, 0, 'nem chega a chamar o Google');
  assert.equal(rides(db).length, 0);
});

test('perfil ilegível não LIGA a importação por acidente', () => {
  const db = novoDb();
  db.prepare('UPDATE user_profile SET payload = ? WHERE id = 1').run('{ isto nao e json');
  assert.equal(inbox.toggleLigado(db), false);
});

test('ids gerados no mesmo milissegundo não colidem', () => {
  // Recorrência expandida cria dezenas de passeios na mesma passada; os 3
  // caracteres base36 do cliente deixariam de ser folgados, e colisão viraria
  // INSERT recusado e evento perdido em silêncio.
  const vistos = new Set();
  for (let i = 0; i < 5000; i++) vistos.add(inbox.novoRideId());
  assert.equal(vistos.size, 5000);
  assert.match(inbox.novoRideId(), /^ride_[0-9a-z]+_[0-9a-f]{8}$/);
});

/* ═══════════════════════════════════════════════════════════════════════
   8. Os consertos da revisão — cada um com o caso que o provocou
═══════════════════════════════════════════════════════════════════════ */

test('editar o TÍTULO no Google não apaga o tempo estimado do passeio', async () => {
  // ⚠️ O defeito medido: passeio sem `horaInicio` sai como evento de DIA
  // INTEIRO, cuja projeção de volta tem `tempoEstimado` vazio (o `end.date`
  // do dia inteiro é exclusivo e não carrega duração). Aplicar os cinco
  // campos de uma vez zerava a duração a cada edição de título.
  const db = novoDb();
  const ride = inserirRide(db, { hora_inicio: '', tempo_estimado: '2h', destino: 'Serra' });
  const ev = eventoDoRide(ride);
  assert.ok(ev.start.date, 'o evento tem de ser de dia inteiro para o caso valer');

  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [{ ...ev, summary: '🚲 Outro nome', updated: new Date().toISOString() }] }),
  });

  assert.equal(c.atualizados, 1);
  const r = db.prepare('SELECT * FROM rides WHERE id = ?').get(ride.id);
  assert.equal(r.destino, 'Outro nome', 'o título muda');
  assert.equal(r.tempo_estimado, '2h', 'e a duração FICA — o Google não a tocou');
});

test('tempo estimado em texto livre sobrevive a uma edição de título', async () => {
  // "tarde toda" não é parseável, então o evento sai com a duração padrão e a
  // projeção de volta devolve "1h 30min". Sem o delta, o texto do usuário
  // seria substituído por esse default.
  const db = novoDb();
  const ride = inserirRide(db, { hora_inicio: '07:00', tempo_estimado: 'tarde toda' });
  const ev = eventoDoRide(ride);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [{ ...ev, summary: '🚲 Z', updated: new Date().toISOString() }] }),
  });
  assert.equal(db.prepare('SELECT tempo_estimado FROM rides WHERE id = ?').get(ride.id).tempo_estimado,
    'tarde toda');
});

test('marca de passeio DISPUTADA não sequestra o passeio', async () => {
  // Cadeia: quem escreve no calendário cria um evento NOVO (id do Google) com
  // `veloceRideId` apontando para um passeio que já tem evento. Sem a
  // conferência cruzada, o pull adotaria a marca e, na passada seguinte,
  // aplicaria no passeio legítimo os cinco campos do evento intruso.
  const db = novoDb();
  const ride = inserirRide(db, { destino: 'Serra' });
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [eventoDoRide(ride)] }) });
  inbox._reset();

  const intruso = eventoDoGoogle({
    summary: 'sequestro',
    extendedProperties: { private: { veloce: '1', veloceRideId: ride.id } },
  });
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [intruso] }) });

  assert.equal(c.ignorados, 1, 'marca disputada = não adivinha');
  assert.equal(c.importados, 0);
  assert.equal(db.prepare('SELECT destino FROM rides WHERE id = ?').get(ride.id).destino, 'Serra');
  assert.equal(vinculos(db).length, 1, 'e o passeio continua com UM vínculo só');
});

test('evento órfão NOSSO (id de 40 hex, sem passeio) não é importado', async () => {
  // Órfão da v2.12.45: nasceu sem a marca de origem, e o passeio foi apagado.
  // Sem vínculo e sem marca, só a FORMA do id distingue "nosso" de "do
  // Google" — o id do Google medido em produção tem 26 caracteres com letras
  // fora do hexadecimal.
  const db = novoDb();
  const orfao = eventoDoGoogle({ id: CE.eventIdDeRide('ride_que_nao_existe_mais') });
  delete orfao.extendedProperties;
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [orfao] }) });
  assert.equal(c.importados, 0, 'importar seria ressurreição pela porta de trás');
  assert.equal(rides(db).length, 0);
});

test('o vínculo NÃO sai enquanto a exclusão está pendente na fila', async () => {
  // ⚠️ Apagar o vínculo antes de o Google confirmar a exclusão tiraria a
  // própria proteção: o evento voltaria no pull seguinte sem vínculo e
  // viraria passeio novo. A drenagem tem teto por passada e backoff, então a
  // janela existe de verdade.
  const db = novoDb();
  const ride = inserirRide(db);
  const ev = eventoDoRide(ride);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();

  db.prepare('DELETE FROM rides WHERE id = ?').run(ride.id);
  outbox.enfileirar(db, { rideId: ride.id, op: 'delete' });   // ainda não drenou

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.importados, 0);
  assert.equal(vinculos(db).length, 1, 'o vínculo fica até o delete confirmar');

  // Depois de drenar, a próxima passada pode limpar.
  await outbox.drenar(db, log, { calendar: stubCal({ eventos: [] }) });
  inbox._reset();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(rides(db).length, 0, 'e nunca ressuscita');
});

test('uma linha que explode não aborta a passada inteira', async () => {
  // Sem try/catch por evento, uma exceção fazia `_carimbar` nunca rodar: o
  // diagnóstico ficava mudo e a falha aparecia só no log — o #194 de novo.
  const db = novoDb();
  const bom1 = eventoDoGoogle({ summary: 'primeiro' });
  const bom2 = eventoDoGoogle({ summary: 'terceiro' });
  // `start` é um getter que lança: quebra no meio do laço, não na borda.
  const ruim = eventoDoGoogle({ summary: 'segundo' });
  Object.defineProperty(ruim, 'start', { get() { throw new Error('boom'); } });

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [bom1, ruim, bom2], nextSyncToken: 'tk' }) });
  assert.equal(c.erros, 1);
  assert.equal(c.importados, 2, 'os dois bons entram');
  assert.ok(meta(db).inbox_at, 'e o diagnóstico é carimbado de qualquer jeito');
  assert.equal(meta(db).sync_token, null, 'cursor NÃO avança com evento não aplicado');
});

test('leitura PARCIAL não avança o cursor', async () => {
  // `truncado` vem do teto de páginas ou do orçamento de tempo. Salvar o
  // cursor numa parcial engoliria o que ficou de fora, para sempre.
  const db = novoDb();
  const cal = {
    chamadas: [],
    listarEventos(o) {
      cal.chamadas.push(o);
      return Promise.resolve({ eventos: [], nextSyncToken: 'tk-parcial', expirado: false, full: true, truncado: true });
    },
  };
  const c = await inbox.puxar(db, log, { calendar: cal });
  assert.equal(c.truncado, true);
  assert.equal(meta(db).sync_token, null);
  assert.equal(meta(db).inbox_full_at, null, 'nem o carimbo de full');
  assert.match(meta(db).inbox_erro, /parcial/);
});

test('o teto de importações por passada segura o burst e não engole o resto', async () => {
  const db = novoDb();
  const eventos = [];
  const quantos = inbox.MAX_IMPORTADOS_POR_PASSADA + 20;
  for (let i = 0; i < quantos; i++) {
    const dia = CE.somaDias(hoje, (i % 170) + 1);
    eventos.push(eventoDoGoogle({
      summary: `evento ${i}`,
      start: { dateTime: `${dia}T06:00:00-03:00` }, end: { dateTime: `${dia}T07:00:00-03:00` },
    }));
  }
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos, nextSyncToken: 'tk' }) });

  assert.equal(c.importados, inbox.MAX_IMPORTADOS_POR_PASSADA);
  assert.equal(c.tetoAtingido, true);
  assert.equal(meta(db).sync_token, null, 'o cursor espera: o resto vem na passada seguinte');
  assert.match(meta(db).inbox_erro, /teto/);
});

test('o full sync é refeito toda semana — senão o horizonte para de andar', async () => {
  // ⚠️ Medido contra a API real: `syncToken` + `timeMin` devolve 400
  // `syncTokenWithRequestRestrictions`, o que significa que o token carrega
  // congeladas as restrições do pedido que o originou. Logo o
  // `timeMax = hoje + 180d` do primeiro full valeria para sempre.
  const db = novoDb();
  const velho = new Date(Date.now() - (inbox.FULL_MAX_DIAS + 1) * 24 * 3600e3).toISOString();
  db.prepare('INSERT INTO calendar_sync_meta (id, sync_token, inbox_full_at) VALUES (1, ?, ?)')
    .run('tok-antigo', velho);

  const cal = stubCal({ eventos: [], nextSyncToken: 'tok-fresco' });
  await inbox.puxar(db, log, { calendar: cal });
  assert.equal(cal.chamadas[0].syncToken, null, 'full forçado, apesar de haver token');
  assert.notEqual(meta(db).inbox_full_at, velho, 'e o carimbo é renovado');
});

test('texto gigante vindo do Google é truncado antes de entrar no banco', async () => {
  const db = novoDb();
  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [eventoDoGoogle({
      summary: 'A'.repeat(5000), description: 'B'.repeat(50000),
    })] }),
  });
  assert.equal(c.importados, 1);
  const r = rides(db)[0];
  assert.equal(r.destino.length, CE.MAX_DESTINO);
  assert.equal(r.notas.length, CE.MAX_NOTAS);
});

test('texto truncado dá marcador ESTÁVEL (não vira "editado" a cada pull)', async () => {
  // O corte mora na projeção justamente por isto: truncar depois do hash
  // faria o passeio aparecer editado em todo pull, para sempre.
  const db = novoDb();
  const ev = eventoDoGoogle({ summary: 'A'.repeat(5000) });
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.atualizados, 0);
  assert.equal(c.ignorados, 1, 'hash igual na segunda passada');
});

/* ═══════════════════════════════════════════════════════════════════════
   8. Evento de dia inteiro que cruza vários dias (#251)

   Achado na validação da volta em produção: "Rapha 500 (60km/dia)", de 24/12
   a 31/12 no Google, virava UM passeio no dia 24. O `end.date` era descartado
   inteiro — correto quanto a duração dentro do dia, e é o que fazia o
   intervalo entre dias passar calado.
═══════════════════════════════════════════════════════════════════════ */

/** Evento de dia inteiro de `dias` dias a partir de amanhã. `end` é EXCLUSIVO. */
function eventoDeSpan(dias, over = {}) {
  return {
    id: 'g' + crypto.randomBytes(8).toString('hex'),
    status: 'confirmed',
    summary: 'Rapha 500 (60km/dia)',
    start: { date: amanha },
    end: { date: CE.somaDias(amanha, dias) },
    updated: new Date().toISOString(),
    ...over,
  };
}

test('evento de dia inteiro de 8 dias vira OITO passeios, um por dia', async () => {
  const db = novoDb();
  const ev = eventoDeSpan(8);
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });

  assert.equal(c.importados, 8);
  const r = rides(db);
  assert.equal(r.length, 8);
  assert.deepEqual(r.map((x) => x.data),
    Array.from({ length: 8 }, (_, i) => CE.somaDias(amanha, i)));
  for (const x of r) assert.equal(x.destino, 'Rapha 500 (60km/dia)');

  // Um vínculo por dia, todos no MESMO evento — o que a PK por `event_id`
  // impedia antes do #251.
  const v = vinculos(db);
  assert.equal(v.length, 8);
  assert.equal(new Set(v.map((l) => l.event_id)).size, 1);
  assert.deepEqual(v.map((l) => l.span_dias), Array(8).fill(8));
  assert.deepEqual(v.map((l) => l.dia).sort(), r.map((x) => x.data));
});

test('a 2ª passada não duplica nada (o eco do span é suprimido)', async () => {
  const db = novoDb();
  const ev = eventoDeSpan(5);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.importados, 0);
  assert.equal(c.ignorados, 5, 'os cinco dias são eco');
  assert.equal(rides(db).length, 5);
});

test('o dia que JÁ tinha passeio é adotado, e só os outros nascem', async () => {
  /* É o estado de produção em 10/12/2026: a v2.12.51 importou só o dia 24 do
     "Rapha 500", com vínculo e marcador gravados. Depois do conserto a passada
     seguinte tem de criar 25–31 e NÃO tocar no de 24. */
  const db = novoDb();
  const ev = eventoDeSpan(8);
  // Primeira passada com o código ANTIGO, simulada: um passeio só, no 1º dia.
  const proj = CE.eventoParaRide(ev, TZ);
  const rideId = 'ride_do_dia_1';
  db.prepare(`INSERT INTO rides (id, data, destino, distancia, altitude, hora_inicio,
      tempo_estimado, dificuldade, notas, updated_at)
      VALUES (?, ?, ?, 0, 0, '', '', 'media', '', ?)`)
    .run(rideId, proj.campos.data, proj.campos.destino, ev.updated);
  db.prepare(`INSERT INTO calendar_links (ride_id, event_id, origem, marcador, dia, span_dias, updated_at)
      VALUES (?, ?, 'google', ?, ?, 1, ?)`)
    .run(rideId, ev.id, CE.marcadorDeCampos(proj.campos), proj.campos.data, ev.updated);

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.importados, 7, 'nascem os sete dias que faltavam');
  assert.equal(rides(db).length, 8, 'e NÃO um nono passeio para o dia 1');
  assert.ok(db.prepare('SELECT 1 FROM rides WHERE id = ?').get(rideId), 'o passeio do dia 1 ficou');

  // O span do vínculo antigo é realinhado — é ele que impede a ida de
  // colapsar o evento.
  assert.equal(db.prepare('SELECT span_dias FROM calendar_links WHERE ride_id = ?').get(rideId).span_dias, 8);
});

test('passeio APAGADO no Veloce não ressuscita, mesmo com o dia ainda no intervalo', async () => {
  /* ⚠️ O pior defeito possível aqui, e ele viria de graça: o dia continua no
     intervalo do evento, então "dia sem passeio" pareceria "dia novo". O que
     distingue os dois é o vínculo, que FICA. */
  const db = novoDb();
  const ev = eventoDeSpan(4);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  const alvo = rides(db)[2];
  db.prepare('DELETE FROM rides WHERE id = ?').run(alvo.id);

  inbox._reset();
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.importados, 0, 'nada de ressurreição');
  assert.equal(rides(db).length, 3);
  assert.ok(db.prepare('SELECT 1 FROM calendar_links WHERE ride_id = ?').get(alvo.id),
    'o vínculo é a memória do dia apagado — sem ele a passada seguinte recria');
});

test('intervalo ENCURTADO preserva os passeios dos dias que saíram', async () => {
  // Arrastar a borda de um evento no Google não pode varrer uma semana de
  // planejamento: apagar passeio por causa do Google é a #248.
  const db = novoDb();
  const ev = eventoDeSpan(8);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(rides(db).length, 8);

  inbox._reset();
  const curto = { ...ev, end: { date: CE.somaDias(amanha, 3) }, updated: new Date().toISOString() };
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [curto] }) });
  assert.equal(c.importados, 0);
  assert.equal(rides(db).length, 8, 'os cinco dias que saíram do intervalo FICAM');
});

test('intervalo ESTENDIDO cria só os dias novos', async () => {
  const db = novoDb();
  const ev = eventoDeSpan(3);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();
  const longo = { ...ev, end: { date: CE.somaDias(amanha, 6) }, updated: new Date().toISOString() };
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [longo] }) });
  assert.equal(c.importados, 3);
  assert.equal(rides(db).length, 6);
});

test(`evento de mais de ${CE.MAX_DIAS_SPAN} dias não é importado`, async () => {
  // Férias de um mês e meio, ou um "ano sabático" no calendário, não viram
  // 365 passeios: recusar é reversível, desfazer 365 à mão não é.
  const db = novoDb();
  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [eventoDeSpan(CE.MAX_DIAS_SPAN + 1)] }),
  });
  assert.equal(c.importados, 0);
  assert.equal(c.ignorados, 1, 'contado como ilegível, não como 46 dias fora da janela');
  assert.equal(rides(db).length, 0);
});

test(`o teto de ${CE.MAX_DIAS_SPAN} dias é inclusivo — um mês cheio entra`, async () => {
  const db = novoDb();
  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [eventoDeSpan(CE.MAX_DIAS_SPAN)] }),
  });
  assert.equal(c.importados, CE.MAX_DIAS_SPAN);
});

test('dia do intervalo que cai no passado fica de fora, o resto entra', async () => {
  // Evento que começou ANTES de hoje: o escopo acordado é "só os futuros", e
  // importar histórico do Google não serve a ninguém.
  const db = novoDb();
  const ev = eventoDeSpan(1, {
    start: { date: CE.somaDias(hoje, -3) },
    end: { date: CE.somaDias(hoje, 2) },   // -3,-2,-1, hoje, +1
  });
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  assert.equal(c.foraDaJanela, 3, 'os três dias passados');
  assert.equal(c.importados, 2, 'hoje e amanhã');
  assert.deepEqual(rides(db).map((r) => r.data), [hoje, amanha]);
});

test('edição no Google de um evento multi-dia alcança TODOS os dias', async () => {
  const db = novoDb();
  const ev = eventoDeSpan(3);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  inbox._reset();

  // `updated` um minuto à frente, não `new Date()`: no EMPATE o Veloce ganha
  // (decisão registrada no refino), e os passeios nasceram com o `updated` do
  // próprio evento — dois `new Date()` no mesmo milissegundo empatariam, e o
  // teste reprovaria ao acaso.
  const editado = { ...ev, summary: '🚲 Festive 500', updated: new Date(Date.now() + 60_000).toISOString() };
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [editado] }) });
  assert.equal(c.atualizados, 3);
  for (const r of rides(db)) assert.equal(r.destino, 'Festive 500');
});

test('edição LOCAL num dia de span não enfileira a ida — o evento não colapsa', async () => {
  /* O evento tem UM título e UM intervalo. Escrever o dia 2 de volta diria ao
     Google "este evento é do dia 2", e o evento de três dias viraria de um.
     Então o passeio de span é somente leitura em direção ao Google: a fila
     recusa na origem, e o conflito só se registra. */
  const db = novoDb();
  const ev = eventoDeSpan(3);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [ev] }) });
  const alvo = rides(db)[1];

  // O Veloce fica mais novo que o evento: no caminho de um dia só isto
  // enfileiraria o upsert de volta.
  db.prepare('UPDATE rides SET destino = ?, updated_at = ? WHERE id = ?')
    .run('Serra do Mar', new Date(Date.now() + 60_000).toISOString(), alvo.id);
  const r = outbox.enfileirar(db, { rideId: alvo.id, op: 'upsert', ride: outbox._rowToRide(
    db.prepare('SELECT * FROM rides WHERE id = ?').get(alvo.id)) });
  assert.equal(r.enfileirado, false);
  assert.match(r.motivo, /multi-dia/);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM calendar_outbox').get().n, 0, 'a fila fica vazia');

  /* E o pull seguinte, com o evento TAMBÉM editado no Google, registra o
     conflito sem mandar nada para lá. Os dois lados mexidos é o que faz um
     conflito: edição só local não muda o marcador do evento e é eco. O Veloce
     está mais novo (`updated_at` 60 s à frente), então ele ganha — e no
     caminho de um dia só o estado dele voltaria pela fila. */
  inbox._reset();
  /* ⚠️ `+30s`, e não `new Date()`: o `updated_at` dos passeios foi carimbado
     pela importação, isto é, "agora". Um `updated` do Google também em "agora"
     cai no MESMO milissegundo e o Veloce ganha o empate — aí os três dias
     conflitariam e o teste reprovaria sem nada estar errado no código. A janela
     tem de ser explícita: o Google mais novo que a importação (30 s) e mais
     velho que a edição local (60 s). */
  const tambemNoGoogle = {
    ...ev, summary: '🚲 Outro nome', updated: new Date(Date.now() + 30_000).toISOString(),
  };
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [tambemNoGoogle] }) });
  assert.equal(c.conflitos, 1, 'só o dia editado dos dois lados conflita');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM calendar_outbox').get().n, 0,
    'nem na resolução de conflito: escrever de volta colapsaria o evento');
  assert.equal(db.prepare('SELECT destino FROM rides WHERE id = ?').get(alvo.id).destino,
    'Serra do Mar', 'e a edição local fica de pé');
});

test('exclusão no Veloce de um passeio de span NÃO apaga o evento do Google', async () => {
  // Seria o pior: um dos oito dias sai daqui e o evento inteiro — com os
  // outros sete — desaparece do calendário do usuário.
  const db = novoDb();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [eventoDeSpan(4)] }) });
  const alvo = rides(db)[0];
  const r = outbox.enfileirar(db, { rideId: alvo.id, op: 'delete' });
  assert.equal(r.enfileirado, false);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM calendar_outbox').get().n, 0);
});

test('passeio de evento de UM dia continua indo para o Google', async () => {
  // A recusa acima é só para span: sem isto o conserto do #251 teria desligado
  // a ida inteira para tudo que vem do Google.
  const db = novoDb();
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [eventoDoGoogle()] }) });
  const alvo = rides(db)[0];
  const r = outbox.enfileirar(db, {
    rideId: alvo.id, op: 'upsert',
    ride: outbox._rowToRide(db.prepare('SELECT * FROM rides WHERE id = ?').get(alvo.id)),
  });
  assert.equal(r.enfileirado, true);
});

/* ═══════════════════════════════════════════════════════════════════════
   9. EXCLUSÃO VINDA DO GOOGLE — a fatia 2 (#248)

   A única parte desta feature que destrói dado de treino. Cada teste aqui
   corresponde a uma das travas da issue: soft delete, só futuro, teto POR
   CAUSA, e quarentena que não engole a lápide.
═══════════════════════════════════════════════════════════════════════ */

/** Passeio + vínculo, como fica depois de um pull que o importou. */
function rideVinculado(db, { dia = amanha, destino = 'Serra', eventId, span = 1 } = {}) {
  const ride = inserirRide(db, { data: dia, destino });
  const ev = eventId || ('ev_' + Math.random().toString(36).slice(2));
  db.prepare(`INSERT INTO calendar_links (ride_id, event_id, origem, marcador, dia, span_dias, updated_at)
      VALUES (?, ?, 'google', 'marcador-qualquer', ?, ?, ?)`)
    .run(ride.id, ev, dia, span, new Date().toISOString());
  return { ride, eventId: ev };
}

/** A lápide como o Google a devolve: só id, status e (às vezes) a recorrência. */
const lapide = (eventId, over = {}) => ({ id: eventId, status: 'cancelled', ...over });

const excluidos = (db) => db.prepare('SELECT * FROM rides_excluidos ORDER BY id').all();

test('passeio FUTURO com vínculo é excluído: sai de rides, entra em rides_excluidos', async () => {
  const db = novoDb();
  const { ride, eventId } = rideVinculado(db, { destino: 'Litoral' });

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [lapide(eventId)] }) });

  assert.equal(c.excluidos, 1);
  assert.equal(rides(db).length, 0, 'saiu de rides');

  const ex = excluidos(db);
  assert.equal(ex.length, 1);
  assert.equal(ex[0].id, ride.id);
  assert.equal(ex[0].destino, 'Litoral', 'o dado vai inteiro, não só o id');
  assert.equal(ex[0].motivo, 'google-cancelled');
  assert.ok(ex[0].excluido_em, 'sem carimbo não há como expurgar em 90 dias');

  assert.equal(vinculos(db).length, 0, 'o vínculo vai com ele');
  assert.equal(inbox.status(db).excluidosTotal, 1);
});

test('exclusão vinda do Google NÃO enfileira nada na ida', async () => {
  /* O evento já não existe lá. Enfileirar um `delete` pediria ao Google que
     apagasse o que ele mesmo apagou, e o 404/410 na drenagem marcaria a fila
     como doente sem motivo. É também o teste que prova que a exclusão não
     passa por `routes/rides.js`, que é quem enfileira. */
  const db = novoDb();
  const { eventId } = rideVinculado(db);
  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [lapide(eventId)] }) });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM calendar_outbox').get().n, 0);
});

test('passeio PASSADO não é excluído, e o vínculo FICA', async () => {
  /* Passado é histórico de planejamento. E o vínculo tem de ficar: é a memória
     que impede o passeio de voltar como novidade no próximo full sync. */
  const db = novoDb();
  const { ride, eventId } = rideVinculado(db, { dia: ontem });

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [lapide(eventId)] }) });

  assert.equal(c.excluidos, 0);
  assert.equal(c.foraDaJanela, 1);
  assert.ok(db.prepare('SELECT 1 FROM rides WHERE id = ?').get(ride.id), 'o passeio passado fica');
  assert.equal(vinculos(db).length, 1, 'e o vínculo também');
});

test('recorrência: 5 lápides com o mesmo recurringEventId são UMA causa', async () => {
  // Editar "este e os seguintes" cancela N instâncias de uma vez. Legítimo.
  const db = novoDb();
  const alvos = [];
  for (let i = 0; i < 5; i++) {
    alvos.push(rideVinculado(db, { dia: CE.somaDias(amanha, i), destino: `Treino ${i}` }));
  }
  const eventos = alvos.map(a => lapide(a.eventId, { recurringEventId: 'rec_mestre' }));

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos }) });

  assert.equal(c.excluidos, 5, 'as cinco saem: é uma causa só');
  assert.equal(c.quarentena, null);
  assert.equal(rides(db).length, 0);
});

test('multi-dia: 8 lápides do MESMO event_id são UMA causa', async () => {
  // Apagar um evento de 8 dias (#251) produz 8 exclusões legítimas.
  const db = novoDb();
  const ev = 'ev_rapha_500';
  for (let i = 0; i < 8; i++) {
    rideVinculado(db, { dia: CE.somaDias(amanha, i), eventId: ev, span: 8, destino: 'Rapha 500' });
  }
  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [lapide(ev)] }) });

  assert.equal(c.excluidos, 8, 'os 8 dias saem juntos — mesmo event_id, uma causa');
  assert.equal(c.quarentena, null);
  assert.equal(excluidos(db).length, 8);
});

test('12 eventos avulsos estouram o teto: NADA é excluído e o cursor NÃO avança', async () => {
  const db = novoDb();
  fullRecente(db, 'token-antes');
  const alvos = [];
  for (let i = 0; i < 12; i++) {
    alvos.push(rideVinculado(db, { dia: CE.somaDias(amanha, i), destino: `Passeio ${i}` }));
  }
  const eventos = alvos.map(a => lapide(a.eventId));

  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos, nextSyncToken: 'token-depois' }),
  });

  assert.equal(c.excluidos, 0, 'nada excluído');
  assert.ok(c.quarentena, 'a passada entra em quarentena');
  assert.equal(c.quarentena.grupos, 12);
  assert.equal(c.quarentena.passeios, 12);
  assert.equal(rides(db).length, 12, 'os doze passeios continuam lá');

  /* ⚠️ O ponto que faz o teto funcionar: o `syncToken` devolve uma lápide UMA
     vez. Se o cursor avançasse, as 12 exclusões recusadas estariam perdidas
     para sempre — o teto trocaria "apaga demais" por "esquece em silêncio". */
  assert.equal(meta(db).sync_token, 'token-antes', 'o cursor não avançou');
  assert.ok(inbox.status(db).quarentena, 'e o status mostra que há exclusão pendente');
});

test('a passada seguinte vê as MESMAS lápides — nada se perdeu na quarentena', async () => {
  const db = novoDb();
  fullRecente(db, 'token-antes');
  const alvos = [];
  for (let i = 0; i < 12; i++) alvos.push(rideVinculado(db, { dia: CE.somaDias(amanha, i) }));
  const eventos = alvos.map(a => lapide(a.eventId));

  await inbox.puxar(db, log, { calendar: stubCal({ eventos }) });
  inbox._reset();

  // Mesmo token => o Google devolve o mesmo trecho. Agora com a confirmação.
  const c2 = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos }), confirmarExclusoes: true,
  });
  assert.equal(c2.excluidos, 12, 'liberado, exclui as doze');
  assert.equal(c2.quarentena, null);
  assert.equal(rides(db).length, 0);
});

test('o teto de PASSEIOS é backstop para causa única gigante', async () => {
  // Uma recorrência diária de um ano é uma causa só — e não deve varrer 365
  // passeios sem ninguém confirmar.
  const db = novoDb();
  const alvos = [];
  for (let i = 0; i < 25; i++) alvos.push(rideVinculado(db, { dia: CE.somaDias(amanha, i) }));
  const eventos = alvos.map(a => lapide(a.eventId, { recurringEventId: 'rec_diaria' }));

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos }) });
  assert.equal(c.excluidos, 0);
  assert.equal(c.quarentena.grupos, 1, 'uma causa só...');
  assert.equal(c.quarentena.passeios, 25, '...mas 25 passeios, acima do teto');
});

test('lápide de passeio que já não existe: desvincula e segue', async () => {
  const db = novoDb();
  const { ride, eventId } = rideVinculado(db);
  db.prepare('DELETE FROM rides WHERE id = ?').run(ride.id);   // apagado no Veloce

  const c = await inbox.puxar(db, log, { calendar: stubCal({ eventos: [lapide(eventId)] }) });

  assert.equal(c.excluidos, 0);
  assert.equal(excluidos(db).length, 0, 'não inventa linha de soft delete sem passeio');
  assert.equal(vinculos(db).length, 0, 'o vínculo mentiroso sai: o evento também já não existe');
});

test('o dedup do push sai junto com o passeio', async () => {
  const db = novoDb();
  const { ride, eventId } = rideVinculado(db);
  db.prepare("INSERT INTO push_sent (ride_id, dia) VALUES (?, ?)").run(ride.id, amanha);

  await inbox.puxar(db, log, { calendar: stubCal({ eventos: [lapide(eventId)] }) });
  assert.equal(db.prepare('SELECT COUNT(*) n FROM push_sent WHERE ride_id = ?').get(ride.id).n, 0);
});

test('exclusão e importação na MESMA passada convivem', async () => {
  const db = novoDb();
  const { eventId } = rideVinculado(db, { destino: 'Vai sair' });
  const novo = {
    id: 'ev_novinho', status: 'confirmed', summary: 'Vai entrar',
    start: { dateTime: `${amanha}T07:00:00-03:00` },
    end: { dateTime: `${amanha}T09:00:00-03:00` },
    updated: '2026-12-01T00:00:00.000Z',
  };

  const c = await inbox.puxar(db, log, {
    calendar: stubCal({ eventos: [lapide(eventId), novo] }),
  });

  assert.equal(c.excluidos, 1);
  assert.equal(c.importados, 1);
  assert.deepEqual(rides(db).map(r => r.destino), ['Vai entrar']);
});

test('`full: true` descarta o cursor e relê tudo', async () => {
  /* A lacuna operacional da v2.12.52: mudança no código de projeção só alcança
     o que o incremental devolve, e forçar um full exigia UPDATE à mão no banco
     de produção. */
  const db = novoDb();
  fullRecente(db, 'token-vivo');
  let tokenPedido = 'nao-chamado';
  const cal = {
    listarEventos: async ({ syncToken }) => {
      tokenPedido = syncToken;
      return { eventos: [], nextSyncToken: 'token-novo', full: !syncToken };
    },
  };

  await inbox.puxar(db, log, { calendar: cal, full: true });
  assert.equal(tokenPedido, null, 'o full ignora o cursor existente');
});

test('pedido com confirmação NÃO pega carona na passada em voo', async () => {
  /* O single-flight devolve a promessa de quem chegou primeiro — e a passada
     do scheduler não tem `confirmarExclusoes`. Devolvê-la faria a rota
     responder "ok" sobre uma passada que ignorou o pedido: a quarentena
     continuaria de pé e o usuário veria sucesso. */
  const db = novoDb();
  const alvos = [];
  for (let i = 0; i < 12; i++) alvos.push(rideVinculado(db, { dia: CE.somaDias(amanha, i) }));
  const eventos = alvos.map(a => lapide(a.eventId));

  let solta;
  const travado = new Promise((r) => { solta = r; });
  const calLento = { listarEventos: async () => { await travado; return { eventos }; } };
  const calRapido = { listarEventos: async () => ({ eventos }) };

  const doScheduler = inbox.puxar(db, log, { calendar: calLento });
  const daRota = inbox.puxar(db, log, { calendar: calRapido, confirmarExclusoes: true });
  assert.notEqual(doScheduler, daRota, 'têm de ser passadas diferentes');

  solta();
  const c1 = await doScheduler;
  const c2 = await daRota;
  assert.ok(c1.quarentena, 'a do scheduler recusa, como deve');
  assert.equal(c2.excluidos, 12, 'a da rota, com confirmação, exclui');
});
