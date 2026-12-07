'use strict';
/* A fila de saída para o Google Calendar.
 *
 * Este arquivo existe porque a fila é onde moram os modos de falha que não
 * aparecem na tela: o burst de 53 POSTs da recorrência semanal, o passeio
 * com data podre que entupiria tudo atrás dele, e a linha que desaparece
 * numa falha (o erro do #194, de novo). Nada aqui toca rede — o cliente do
 * Google é injetado por `deps`.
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
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-cal-'));
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = 'x';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = DIR;
process.env.GOOGLE_CALENDAR_ID = 'veloce-test@group.calendar.google.com';
process.env.GOOGLE_SA_KEY_FILE = path.join(DIR, 'google-sa.json');

// Chave de service account FALSA, gerada aqui. Par RSA de verdade (o service
// assina com RS256 e um PEM inválido faria `lerChave` devolver null), mas
// descartável e sem valor nenhum fora deste processo.
const { privateKey } = crypto.generateKeyPairSync('rsa', {
  modulusLength: 2048,
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
});
fs.writeFileSync(process.env.GOOGLE_SA_KEY_FILE, JSON.stringify({
  client_email: 'veloce-bot@exemplo.iam.gserviceaccount.com',
  private_key: privateKey,
}), { mode: 0o600 });

const outbox = require('../server/services/calendar-outbox.js');
const CE = require('../server/services/calendar-event.js');

const log = { info() {}, warn() {}, error() {} };
const hoje = require('../server/utils/datas.js').diaLocalKey(new Date());
const amanha = CE.somaDias(hoje, 1);

/* ── Banco temporário com o schema real ──────────────────────────────── */

function novoDb({ ligado = true } = {}) {
  const db = new Database(path.join(DIR, `t-${Math.random().toString(36).slice(2)}.db`));
  db.exec(fs.readFileSync(path.join(SERVER_DIR, 'db', 'schema-training.sql'), 'utf8'));
  db.prepare('INSERT INTO user_profile (id, payload) VALUES (1, ?)')
    .run(JSON.stringify({ googleCalendarSync: ligado }));
  outbox._reset();
  return db;
}

function inserirRide(db, over = {}) {
  const r = {
    id: 'ride_' + Math.random().toString(36).slice(2), data: amanha,
    destino: 'Serra', distancia: 40, altitude: 500,
    hora_inicio: '07:00', tempo_estimado: '2h', dificuldade: 'media', notas: '',
    ...over,
  };
  db.prepare(`INSERT INTO rides (id, data, destino, distancia, altitude, hora_inicio,
      tempo_estimado, dificuldade, notas) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(r.id, r.data, r.destino, r.distancia, r.altitude, r.hora_inicio,
      r.tempo_estimado, r.dificuldade, r.notas);
  return outbox._rowToRide(db.prepare('SELECT * FROM rides WHERE id = ?').get(r.id));
}

/** Cliente do Google falso: conta chamadas e pode falhar com status. */
function stubCal({ falharCom = null, corpo = '' } = {}) {
  const chamadas = { upsert: [], delete: [] };
  const talvezFalhar = () => {
    if (falharCom == null) return Promise.resolve(true);
    const e = new Error(`HTTP ${falharCom}: ${corpo}`);
    e.upstreamStatus = falharCom;
    e.upstreamBody = corpo;
    return Promise.reject(e);
  };
  return {
    chamadas,
    upsertEvent(ev) { chamadas.upsert.push(ev); return talvezFalhar(); },
    deleteEvent(id) { chamadas.delete.push(id); return talvezFalhar(); },
  };
}

const fila = (db) => db.prepare('SELECT * FROM calendar_outbox').all();

/* ── Coalescência: a razão de ride_id ser PRIMARY KEY ────────────────── */

test('criar + excluir antes de drenar deixa UMA linha delete e zero upsert', () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  db.prepare('DELETE FROM rides WHERE id = ?').run(ride.id);
  outbox.enfileirar(db, { rideId: ride.id, op: 'delete' });

  const linhas = fila(db);
  assert.equal(linhas.length, 1, 'duas operações no mesmo passeio = uma linha');
  assert.equal(linhas[0].op, 'delete');
});

test('três edições seguidas viram UMA chamada, com o estado FINAL', async () => {
  const db = novoDb();
  const ride = inserirRide(db, { destino: 'primeiro' });
  for (const destino of ['segundo', 'terceiro', 'final']) {
    db.prepare('UPDATE rides SET destino = ? WHERE id = ?').run(destino, ride.id);
    const atual = outbox._rowToRide(db.prepare('SELECT * FROM rides WHERE id = ?').get(ride.id));
    outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride: atual });
  }
  assert.equal(fila(db).length, 1);

  const cal = stubCal();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.upsert.length, 1, 'uma escrita, não três');
  // A fila não guarda payload: o drenador leu `rides` na hora, então pegou o
  // estado final e não o do primeiro enqueue.
  assert.match(cal.chamadas.upsert[0].summary, /final/);
  assert.equal(fila(db).length, 0, 'sucesso remove a linha');
});

test('o evento vai com o id derivado do passeio — idempotente por construção', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  const cal = stubCal();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.upsert[0].id, CE.eventIdDeRide(ride.id));
});

/* ── O que entra na fila ─────────────────────────────────────────────── */

test('passeio no PASSADO não entra — o import de backup traz histórico', () => {
  const db = novoDb();
  const velho = inserirRide(db, { data: '2025-03-01' });
  const r = outbox.enfileirar(db, { rideId: velho.id, op: 'upsert', ride: velho });
  assert.equal(r.enfileirado, false);
  assert.match(r.motivo, /escopo/);
  assert.equal(fila(db).length, 0);
});

test('passeio de HOJE entra', () => {
  const db = novoDb();
  const r = inserirRide(db, { data: hoje });
  assert.equal(outbox.enfileirar(db, { rideId: r.id, op: 'upsert', ride: r }).enfileirado, true);
});

test('passeio com data podre não entra na fila nem gasta rede', async () => {
  const db = novoDb();
  // A rota NÃO valida o formato de `data` (routes/rides.js:29-43), então
  // isto existe no banco de verdade.
  const r = inserirRide(db, { data: '10/01/2026' });
  assert.equal(outbox.enfileirar(db, { rideId: r.id, op: 'upsert', ride: r }).enfileirado, false);
  const cal = stubCal();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.upsert.length, 0);
});

test('com o toggle DESLIGADO nada é enfileirado nem drenado', async () => {
  const db = novoDb({ ligado: false });
  const ride = inserirRide(db);
  assert.equal(outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride }).enfileirado, false);
  assert.equal(fila(db).length, 0);
  const cal = stubCal();
  const r = await outbox.drenar(db, log, { calendar: cal });
  assert.equal(r.pulado, 'desligado');
});

test('perfil ausente conta como DESLIGADO — opt-in nao liga por acidente', () => {
  const db = novoDb();
  db.prepare('DELETE FROM user_profile').run();
  const ride = inserirRide(db);
  assert.equal(outbox.habilitado(db), false);
  assert.equal(outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride }).enfileirado, false);
});

/* ── Falha: a linha NÃO pode desaparecer ─────────────────────────────── */

test('erro transitório MANTÉM a linha, incrementa e agenda o backoff', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });

  await outbox.drenar(db, log, { calendar: stubCal({ falharCom: 503 }) });
  const [linha] = fila(db);
  assert.ok(linha, 'a linha some = a retentativa morre em silêncio (a lição do #194)');
  assert.equal(linha.status, 'pendente');
  assert.equal(linha.tentativas, 1);
  assert.ok(linha.next_at > new Date().toISOString(), 'backoff no futuro');
  assert.match(linha.ultimo_erro, /503/);
});

test('item em backoff não é tentado de novo na passada seguinte', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  await outbox.drenar(db, log, { calendar: stubCal({ falharCom: 503 }) });

  const cal = stubCal();
  outbox._reset();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.upsert.length, 0, 'o next_at ainda não venceu');
  assert.equal(fila(db)[0].tentativas, 1, 'e a contagem não inflou');
});

test('400 do Google vira morto e NÃO bloqueia os demais da mesma passada', async () => {
  const db = novoDb();
  const ruim = inserirRide(db, { destino: 'ruim' });
  const bons = [inserirRide(db), inserirRide(db)];
  outbox.enfileirar(db, { rideId: ruim.id, op: 'upsert', ride: ruim });
  for (const b of bons) outbox.enfileirar(db, { rideId: b.id, op: 'upsert', ride: b });

  // Só o primeiro falha: o stub falha por chamada, então usamos um que
  // reprova apenas o evento do passeio 'ruim'.
  const chamadas = [];
  const cal = {
    chamadas: { upsert: chamadas },
    upsertEvent(ev) {
      chamadas.push(ev);
      if (/ruim/.test(ev.summary)) {
        const e = new Error('HTTP 400: Invalid value'); e.upstreamStatus = 400; e.upstreamBody = 'Invalid value';
        return Promise.reject(e);
      }
      return Promise.resolve(true);
    },
    deleteEvent() { return Promise.resolve(true); },
  };
  await outbox.drenar(db, log, { calendar: cal });

  const linhas = fila(db);
  assert.equal(linhas.length, 1, 'os dois bons saíram da fila');
  assert.equal(linhas[0].ride_id, ruim.id);
  assert.equal(linhas[0].status, 'morto');
  assert.equal(chamadas.length, 3, 'a poison pill não impediu os outros de rodarem');
});

test('morto sai do conjunto drenável', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  await outbox.drenar(db, log, { calendar: stubCal({ falharCom: 400, corpo: 'Invalid' }) });
  assert.equal(fila(db)[0].status, 'morto');

  const cal = stubCal();
  outbox._reset();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.upsert.length, 0);
});

test('depois de MAX_TENTATIVAS transitórias a linha vira morta', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  // Empurra a contagem para a borda e zera o backoff para a passada rodar.
  db.prepare('UPDATE calendar_outbox SET tentativas = ?, next_at = NULL WHERE ride_id = ?')
    .run(outbox.MAX_TENTATIVAS - 1, ride.id);
  await outbox.drenar(db, log, { calendar: stubCal({ falharCom: 503 }) });
  assert.equal(fila(db)[0].status, 'morto', 'não pode bater no Google para sempre');
});

test('credencial quebrada NÃO mata a fila — 400 da fase de token retenta', async () => {
  // ⚠️ O caso que o revisor pegou e que eu não tinha coberto. O endpoint de
  // token responde **400** `invalid_grant` quando o relógio da LXC está
  // adiantado ou a chave foi girada. Como 400 é o único status que a fila
  // trata como permanente, sem a marca de fase isto mataria todo o lote na
  // PRIMEIRA tentativa — e nada voltaria a funcionar quando o problema
  // externo fosse consertado, que é exatamente o que a fila existe para
  // evitar.
  const db = novoDb();
  const rides = [inserirRide(db), inserirRide(db), inserirRide(db)];
  for (const r of rides) outbox.enfileirar(db, { rideId: r.id, op: 'upsert', ride: r });

  const falhaToken = () => {
    const e = new Error('HTTP 400: {"error":"invalid_grant"}');
    e.upstreamStatus = 400;
    e.upstreamBody = '{"error":"invalid_grant"}';
    e.tokenPhase = true;
    return Promise.reject(e);
  };
  await outbox.drenar(db, log, {
    calendar: { upsertEvent: falhaToken, deleteEvent: falhaToken },
  });

  const linhas = fila(db);
  assert.equal(linhas.length, 3, 'nada foi perdido');
  for (const l of linhas) {
    assert.equal(l.status, 'pendente', 'credencial quebrada é conserto EXTERNO: tem de retentar');
    assert.equal(l.tentativas, 1);
  }

  // E depois do conserto, a passada seguinte entrega.
  db.prepare('UPDATE calendar_outbox SET next_at = NULL').run();
  const cal = stubCal();
  outbox._reset();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.upsert.length, 3);
  assert.equal(fila(db).length, 0);
});

test('400 de ESCRITA segue permanente — a distinção é a fase, não o status', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  await outbox.drenar(db, log, { calendar: stubCal({ falharCom: 400, corpo: 'Invalid value for: end' }) });
  assert.equal(fila(db)[0].status, 'morto', 'dado que o Google recusa sempre não pode retentar para sempre');
});

/* ── Burst e concorrência ────────────────────────────────────────────── */

test('mil pendentes respeitam DRAIN_MAX_OPS por passada', async () => {
  const db = novoDb();
  const ins = db.prepare(`INSERT INTO calendar_outbox
    (ride_id, op, event_id, status, tentativas, updated_at)
    VALUES (?, 'delete', ?, 'pendente', 0, ?)`);
  db.transaction(() => {
    for (let i = 0; i < 1000; i++) ins.run(`r${i}`, CE.eventIdDeRide(`r${i}`), new Date().toISOString());
  })();

  const cal = stubCal();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.delete.length, outbox.DRAIN_MAX_OPS,
    'o import de 1000 não pode virar 1000 chamadas de uma vez');
  assert.equal(fila(db).length, 1000 - outbox.DRAIN_MAX_OPS, 'o resto fica para as próximas');
});

test('50 drenagens concorrentes entregam cada evento UMA vez (single-flight)', async () => {
  const db = novoDb();
  const rides = [];
  for (let i = 0; i < 5; i++) rides.push(inserirRide(db));
  for (const r of rides) outbox.enfileirar(db, { rideId: r.id, op: 'upsert', ride: r });

  // É o cenário do clique em "repetir 52 semanas": os mutators do Storage são
  // fire-and-forget, e os POSTs chegam todos juntos.
  const cal = stubCal();
  await Promise.all(Array.from({ length: 50 }, () => outbox.drenar(db, log, { calendar: cal })));
  assert.equal(cal.chamadas.upsert.length, 5, 'uma entrega por passeio, não 250');
  assert.equal(fila(db).length, 0);
});

/* ── Corridas com a tabela de passeios ───────────────────────────────── */

test('upsert de passeio que já foi apagado vira delete, não erro', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  // A drenagem leu a fila e o DELETE da rota chegou depois.
  db.prepare('DELETE FROM rides WHERE id = ?').run(ride.id);

  const cal = stubCal();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.upsert.length, 0);
  assert.equal(cal.chamadas.delete.length, 1, 'o estado desejado passou a ser "não existir"');
  assert.equal(fila(db).length, 0);
});

/* ── Edição que tira o passeio do escopo ─────────────────────────────── */

test("editar um passeio para o PASSADO apaga o evento, não deixa órfão", async () => {
  const db = novoDb();
  const ride = inserirRide(db, { data: amanha });
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  await outbox.drenar(db, log, { calendar: stubCal() });

  // Agora o usuário move o passeio para o mês passado.
  db.prepare('UPDATE rides SET data = ? WHERE id = ?').run('2025-05-01', ride.id);
  const movido = outbox._rowToRide(db.prepare('SELECT * FROM rides WHERE id = ?').get(ride.id));
  const r = outbox.enfileirar(db, { rideId: ride.id, op: 'sync', ride: movido });

  assert.equal(r.enfileirado, true, 'sair do escopo é justamente o que precisa limpar');
  assert.equal(fila(db)[0].op, 'delete');

  const cal = stubCal();
  outbox._reset();
  await outbox.drenar(db, log, { calendar: cal });
  assert.equal(cal.chamadas.delete.length, 1);
  assert.equal(cal.chamadas.upsert.length, 0);
});

test("editar a data para algo ilegível também apaga o evento", async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  const r = outbox.enfileirar(db, { rideId: ride.id, op: 'sync', ride: { ...ride, data: 'sei la' } });
  assert.equal(r.enfileirado, true);
  assert.equal(fila(db)[0].op, 'delete');
});

test("CRIAÇÃO fora do escopo não enfileira delete — não há evento para apagar", () => {
  const db = novoDb();
  const velho = inserirRide(db, { data: '2025-03-01' });
  // É o caminho do import de backup: 1000 passeios antigos não podem virar
  // 1000 deletes inócuos.
  assert.equal(outbox.enfileirar(db, { rideId: velho.id, op: 'upsert', ride: velho }).enfileirado, false);
  assert.equal(fila(db).length, 0);
});

/* ── Resync ──────────────────────────────────────────────────────────── */

test('resync enfileira só os futuros e carimba', () => {
  const db = novoDb();
  inserirRide(db, { data: '2025-01-01' });
  inserirRide(db, { data: '2025-06-15' });
  const f1 = inserirRide(db, { data: amanha });
  const f2 = inserirRide(db, { data: CE.somaDias(hoje, 30) });

  const r = outbox.resync(db, log);
  assert.equal(r.enfileirados, 2);
  const ids = fila(db).map((l) => l.ride_id).sort();
  assert.deepEqual(ids, [f1.id, f2.id].sort());
  assert.ok(db.prepare('SELECT resync_at FROM calendar_sync_meta WHERE id = 1').get().resync_at);
});

test('resync sem passeios futuros CARIMBA — lista vazia não é falha', () => {
  const db = novoDb();
  inserirRide(db, { data: '2025-01-01' });
  const r = outbox.resync(db, log);
  assert.equal(r.enfileirados, 0);
  assert.ok(db.prepare('SELECT resync_at FROM calendar_sync_meta WHERE id = 1').get().resync_at,
    'carimbar aqui é certo: a rodada terminou, só não havia o que fazer');
});

test('resync ressuscita linha morta — é a saída manual depois de consertar', () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  db.prepare("UPDATE calendar_outbox SET status = 'morto', tentativas = 8 WHERE ride_id = ?").run(ride.id);

  outbox.resync(db, log);
  const [linha] = fila(db);
  assert.equal(linha.status, 'pendente');
  assert.equal(linha.tentativas, 0);
  assert.equal(linha.next_at, null);
});

/* ── Status: é o que torna uma fila travada visível ──────────────────── */

test('o status conta pendentes e mortos e não vaza texto do Google', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  await outbox.drenar(db, log, { calendar: stubCal({ falharCom: 503 }) });

  const s = outbox.status(db);
  assert.equal(s.configurado, true);
  assert.equal(s.ligado, true);
  assert.equal(s.pendentes, 1);
  assert.equal(s.mortos, 0);
  assert.match(s.contaDeServico, /@exemplo\.iam\.gserviceaccount\.com$/);
  assert.ok(s.ultimoErro.length <= 300, 'erro truncado antes de virar telemetria');
});

test('sucesso carimba last_ok_at', async () => {
  const db = novoDb();
  const ride = inserirRide(db);
  outbox.enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
  await outbox.drenar(db, log, { calendar: stubCal() });
  assert.ok(outbox.status(db).lastOkAt);
});

test('fila vazia é no-op barato — roda em todo tick do scheduler', async () => {
  const db = novoDb();
  const cal = stubCal();
  const r = await outbox.drenar(db, log, { calendar: cal });
  assert.equal(r.vazio, true);
  assert.equal(cal.chamadas.upsert.length + cal.chamadas.delete.length, 0);
});

test.after(() => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} });
