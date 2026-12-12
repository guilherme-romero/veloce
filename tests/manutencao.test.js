'use strict';
/* O expurgo periódico.
 *
 * Este arquivo existe porque o job mexe em duas coisas que não têm desfazer:
 * apaga arquivo do disco e reescreve o banco. Os testes que importam não são
 * os do caminho feliz — são os que garantem que ele NÃO apaga o que não devia:
 * o snapshot semanal, as duas cópias de rollback que precisam sobrar, as
 * imagens públicas do guia de terreno, e o histórico de saúde que alguém
 * poderia "limpar" por engano num refactor futuro.
 *
 * Nada aqui spawna Python: o único passo que sai do processo (a poda do cache
 * do Garmin) é injetado por `deps`.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const fs = require('fs');
const path = require('path');

const SERVER_DIR = path.join(__dirname, '..', 'server');
const Database = require(require.resolve('better-sqlite3', { paths: [SERVER_DIR] }));

// Env ANTES dos requires: server/config.js é singleton e aborta sem estas.
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-manut-'));
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = 'x';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = DIR;

const manutencao = require('../server/services/manutencao.js');

const log = { info() {}, warn() {}, error() {} };

function novoDb() {
  const db = new Database(path.join(fs.mkdtempSync(path.join(DIR, 'db-')), 'training.db'));
  db.pragma('journal_mode = WAL');
  db.exec(`
    CREATE TABLE push_sent (ride_id TEXT NOT NULL, dia TEXT NOT NULL, PRIMARY KEY (ride_id, dia));
    CREATE TABLE garmin_fitness_scores (data TEXT PRIMARY KEY, score REAL);
    CREATE TABLE garmin_daily_health (data TEXT PRIMARY KEY, passos INTEGER);
    CREATE TABLE lixo (id INTEGER PRIMARY KEY, bloco BLOB);
    CREATE TABLE rides_excluidos (
      id TEXT PRIMARY KEY, data TEXT NOT NULL, destino TEXT,
      excluido_em TEXT NOT NULL, motivo TEXT NOT NULL
    );
  `);
  return db;
}

function dirBackupsCom(arquivos) {
  const dir = fs.mkdtempSync(path.join(DIR, 'bk-'));
  for (const [nome, { bytes = 32, modo = 0o600 }] of Object.entries(arquivos)) {
    fs.writeFileSync(path.join(dir, nome), Buffer.alloc(bytes, 1), { mode: modo });
    fs.chmodSync(path.join(dir, nome), modo);   // writeFileSync respeita umask
  }
  return dir;
}

/* ── push_sent ──────────────────────────────────────────────────────── */

test('podarPushSent apaga o que passou de 30 dias e preserva o resto', () => {
  const db = novoDb();
  const ins = db.prepare('INSERT INTO push_sent (ride_id, dia) VALUES (?, ?)');
  const hoje = new Date('2026-12-08T10:00:00');
  ins.run('r1', manutencao.diasAtras(31, hoje));   // fora
  ins.run('r2', manutencao.diasAtras(90, hoje));   // fora
  ins.run('r3', manutencao.diasAtras(29, hoje));   // dentro
  ins.run('r4', manutencao.diasAtras(0, hoje));    // hoje

  const r = manutencao.podarPushSent(db, hoje);
  assert.equal(r.removidas, 2);
  const restantes = db.prepare('SELECT ride_id FROM push_sent ORDER BY ride_id').all().map(x => x.ride_id);
  assert.deepEqual(restantes, ['r3', 'r4']);
});

test('podarExcluidos apaga o soft delete que passou de 90 dias (#248)', () => {
  const db = novoDb();
  const hoje = new Date('2026-12-12T10:00:00');
  const ins = db.prepare(`INSERT INTO rides_excluidos
      (id, data, excluido_em, motivo) VALUES (?, ?, ?, 'google-cancelled')`);
  const emISO = (n) => `${manutencao.diasAtras(n, hoje)}T12:00:00.000Z`;
  ins.run('r_91', '2026-09-01', emISO(91));   // fora
  ins.run('r_200', '2026-05-01', emISO(200)); // fora
  ins.run('r_89', '2026-09-20', emISO(89));   // dentro
  ins.run('r_hoje', '2026-12-12', emISO(0));  // dentro

  const r = manutencao.podarExcluidos(db, hoje);
  assert.equal(r.removidos, 2);
  const restantes = db.prepare('SELECT id FROM rides_excluidos ORDER BY id').all().map(x => x.id);
  assert.deepEqual(restantes, ['r_89', 'r_hoje']);
});

test('podarExcluidos não explode em banco anterior à #248', () => {
  // A tabela nasce no schema, mas um banco que subiu antes dela não a tem — e
  // um passo do ciclo de manutenção não pode derrubar os outros.
  const db = new Database(':memory:');
  const r = manutencao.podarExcluidos(db);
  assert.ok(r.erro, 'devolve erro em vez de lançar');
  assert.equal(r.removidos, 0);
});

test('podarPushSent não explode se a tabela não existir', () => {
  const db = new Database(':memory:');
  const r = manutencao.podarPushSent(db);
  assert.ok(r.erro, 'devolve erro em vez de lançar');
  assert.equal(r.removidas, 0);
});

test('o corte do push_sent é data LOCAL, não UTC (BUG-#88)', () => {
  // 23h30 local de 08/12: em UTC-3 isso já é 09/12 em UTC. Um corte feito com
  // date('now') do SQLite erraria o dia.
  const quaseMeiaNoite = new Date('2026-12-08T23:30:00');
  const esperado = manutencao.diasAtras(0, quaseMeiaNoite);
  assert.equal(esperado, '2026-12-08', 'diaLocalKey mantém o dia local');
});

/* ── pre-restore ────────────────────────────────────────────────────── */

test('podarPreRestore mantém as 2 cópias mais recentes', () => {
  const dir = dirBackupsCom({
    'pre-restore-2026-08-31T12-00-16.db': { bytes: 100 },
    'pre-restore-2026-08-31T12-01-03.db': { bytes: 100 },
    'pre-restore-2026-11-01T09-00-00.db': { bytes: 100 },
    'pre-restore-2026-12-07T18-00-00.db': { bytes: 100 },
  });
  const r = manutencao.podarPreRestore({ dir });
  assert.equal(r.apagados.length, 2);
  assert.equal(r.mantidos, 2);
  assert.equal(r.bytes, 200);
  const sobrou = fs.readdirSync(dir).sort();
  assert.deepEqual(sobrou, [
    'pre-restore-2026-11-01T09-00-00.db',
    'pre-restore-2026-12-07T18-00-00.db',
  ], 'as duas MAIS NOVAS sobrevivem');
});

test('podarPreRestore não apaga nada quando há 2 ou menos', () => {
  const dir = dirBackupsCom({
    'pre-restore-2026-12-01T00-00-00.db': { bytes: 10 },
    'pre-restore-2026-12-02T00-00-00.db': { bytes: 10 },
  });
  const r = manutencao.podarPreRestore({ dir });
  assert.equal(r.apagados.length, 0);
  assert.equal(fs.readdirSync(dir).length, 2);
});

test('podarPreRestore NÃO toca nos snapshots semanais', () => {
  // A retenção dos .zip é do pruneSnapshots() em routes/backup.js, com teto 8.
  // Se este job encostar neles, a janela de recuperação de 8 semanas vira pó.
  const dir = dirBackupsCom({
    'veloce-data-2026-10-18.zip': { bytes: 50 },
    'veloce-data-2026-12-06.zip': { bytes: 50 },
    'treino-bike-data-2026-01-05.zip': { bytes: 50 },
    'pre-restore-2026-01-01T00-00-00.db': { bytes: 50 },
    'pre-restore-2026-02-01T00-00-00.db': { bytes: 50 },
    'pre-restore-2026-03-01T00-00-00.db': { bytes: 50 },
    '.gitkeep': { bytes: 0 },
  });
  manutencao.podarPreRestore({ dir });
  const sobrou = fs.readdirSync(dir).sort();
  assert.ok(sobrou.includes('veloce-data-2026-10-18.zip'));
  assert.ok(sobrou.includes('veloce-data-2026-12-06.zip'));
  assert.ok(sobrou.includes('treino-bike-data-2026-01-05.zip'));
  assert.ok(sobrou.includes('.gitkeep'));
  assert.equal(sobrou.filter(n => n.startsWith('pre-restore')).length, 2);
});

/* ── permissões ─────────────────────────────────────────────────────── */

test('fecharPermissoes aperta 644 para 600 e relata o que corrigiu', () => {
  const dir = dirBackupsCom({
    'veloce-data-2026-12-06.zip': { modo: 0o644 },          // o caso real de prod
    'pre-restore-2026-08-31T12-01-03.db': { modo: 0o644 },  // idem
    'veloce-data-2026-11-29.zip': { modo: 0o600 },          // já estava ok
  });
  const r = manutencao.fecharPermissoes({ dir });
  assert.equal(r.conferidos, 3);
  assert.equal(r.corrigidos.length, 2);
  assert.deepEqual(r.corrigidos.map(c => c.de).sort(), ['644', '644']);
  for (const nome of fs.readdirSync(dir)) {
    const modo = fs.statSync(path.join(dir, nome)).mode & 0o777;
    assert.equal(modo, 0o600, `${nome} deveria estar 600`);
  }
});

test('fecharPermissoes ignora arquivo que não é backup', () => {
  // O diretório pode ter um .gitkeep (tem, em prod). Mexer nele é ruído, e a
  // regra "varre data/ inteiro" quebraria data/pistas, que é público.
  const dir = dirBackupsCom({ '.gitkeep': { modo: 0o644 }, 'README.txt': { modo: 0o644 } });
  const r = manutencao.fecharPermissoes({ dir });
  assert.equal(r.conferidos, 0);
  assert.equal(r.corrigidos.length, 0);
  assert.equal(fs.statSync(path.join(dir, '.gitkeep')).mode & 0o777, 0o644, 'intocado');
});

/* ── VACUUM ─────────────────────────────────────────────────────────── */

test('vacuumBanco devolve espaço ao disco depois de um DELETE grande', () => {
  const db = novoDb();
  const dbPath = db.name;
  const ins = db.prepare('INSERT INTO lixo (bloco) VALUES (?)');
  const bloco = Buffer.alloc(16 * 1024, 7);
  db.transaction(() => { for (let i = 0; i < 400; i++) ins.run(bloco); })();
  db.pragma('wal_checkpoint(TRUNCATE)');
  const cheio = manutencao.tamanhoTotal(dbPath);
  assert.ok(cheio > 5 * 1024 * 1024, `esperava banco gordo, veio ${cheio}`);

  db.exec('DELETE FROM lixo');
  const r = manutencao.vacuumBanco(db, { dbPath });
  assert.ok(!r.erro, `vacuum falhou: ${r.erro}`);
  assert.ok(r.liberados > 4 * 1024 * 1024,
    `VACUUM devia liberar MBs, liberou ${r.liberados}`);
  assert.ok(r.depois < cheio / 2);
});

test('vacuumBanco mede o -wal, senão reportaria 0 liberado', () => {
  // A armadilha medida em 08/12: logo após o VACUUM as páginas novas ainda
  // estão no -wal, e medir só o .db faz o relatório mentir "0 bytes".
  const db = novoDb();
  const dbPath = db.name;
  db.prepare('INSERT INTO lixo (bloco) VALUES (?)').run(Buffer.alloc(64 * 1024, 3));
  const comWal = manutencao.tamanhoTotal(dbPath);
  const soDb = fs.statSync(dbPath).size;
  assert.ok(comWal > soDb, 'tamanhoTotal precisa somar o -wal');
});

/* ── o ciclo inteiro ────────────────────────────────────────────────── */

function garminFake({ falhar = false } = {}) {
  const chamadas = [];
  return {
    chamadas,
    async podarCache() {
      chamadas.push('podarCache');
      if (falhar) throw new Error('venv do Python sumiu');
      return { ok: true, removidas: 4703, bytes_antes: 48271360, bytes_depois: 16384,
               bytes_liberados: 48254976 };
    },
  };
}

test('rodar executa os cinco passos e soma o espaço liberado', async () => {
  const db = novoDb();
  db.prepare('INSERT INTO push_sent (ride_id, dia) VALUES (?, ?)').run('velho', '2020-01-01');
  const dir = dirBackupsCom({
    'pre-restore-2026-01-01T00-00-00.db': { bytes: 1000, modo: 0o644 },
    'pre-restore-2026-02-01T00-00-00.db': { bytes: 1000 },
    'pre-restore-2026-03-01T00-00-00.db': { bytes: 1000 },
    'veloce-data-2026-12-06.zip': { bytes: 10, modo: 0o644 },
  });
  const g = garminFake();

  const r = await manutencao.rodar(db, log, { dirBackups: dir, dbPath: db.name, garmin: g });

  assert.deepEqual(g.chamadas, ['podarCache']);
  assert.equal(r.pushSent.removidas, 1);
  assert.equal(r.preRestore.apagados.length, 1);
  assert.equal(r.garminCache.removidas, 4703);
  assert.ok(!r.vacuum.erro);
  // o zip 644 tinha de ser fechado; o pre-restore 644 foi apagado antes
  assert.ok(r.permissoes.corrigidos.some(c => c.nome === 'veloce-data-2026-12-06.zip'));
  assert.ok(r.bytesLiberados >= 48254976 + 1000, 'soma cache + arquivos + vacuum');
});

test('um passo que falha não impede os outros, e rodar nunca lança', async () => {
  const db = novoDb();
  db.prepare('INSERT INTO push_sent (ride_id, dia) VALUES (?, ?)').run('velho', '2020-01-01');
  const g = garminFake({ falhar: true });

  const r = await manutencao.rodar(db, log, {
    dirBackups: path.join(DIR, 'nao-existe-este-diretorio'),
    dbPath: db.name,
    garmin: g,
  });

  assert.ok(r.garminCache.erro, 'a falha do Python é capturada');
  assert.ok(r.preRestore.erro, 'o diretório ausente também');
  assert.equal(r.pushSent.removidas, 1, 'e o banco foi podado mesmo assim');
  assert.ok(!r.vacuum.erro, 'e o VACUUM rodou');
});

test('rodar NÃO apaga histórico de saúde — é decisão, não esquecimento', async () => {
  // Guarda contra refactor futuro: as séries diárias da Garmin crescem ~365
  // linhas/ano a ~200 B, e são o que sustenta CTL/ATL/TSB. Se alguém "otimizar"
  // pondo teto nelas, este teste cai.
  const db = novoDb();
  const f = db.prepare('INSERT INTO garmin_fitness_scores (data, score) VALUES (?, ?)');
  const h = db.prepare('INSERT INTO garmin_daily_health (data, passos) VALUES (?, ?)');
  for (let i = 0; i < 50; i++) {
    f.run(`202${i % 5}-01-${String((i % 28) + 1).padStart(2, '0')}`, 40 + i);
    h.run(`201${i % 5}-06-${String((i % 28) + 1).padStart(2, '0')}`, 1000 + i);
  }
  const antesF = db.prepare('SELECT COUNT(*) c FROM garmin_fitness_scores').get().c;
  const antesH = db.prepare('SELECT COUNT(*) c FROM garmin_daily_health').get().c;

  await manutencao.rodar(db, log, {
    dirBackups: dirBackupsCom({}), dbPath: db.name, garmin: garminFake(),
  });

  assert.equal(db.prepare('SELECT COUNT(*) c FROM garmin_fitness_scores').get().c, antesF);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM garmin_daily_health').get().c, antesH);
});

test('rodar é idempotente: a segunda passada não acha mais nada', async () => {
  // É o que dispensa guard de dedup no scheduler.
  const db = novoDb();
  db.prepare('INSERT INTO push_sent (ride_id, dia) VALUES (?, ?)').run('velho', '2020-01-01');
  const dir = dirBackupsCom({
    'pre-restore-2026-01-01T00-00-00.db': { bytes: 10 },
    'pre-restore-2026-02-01T00-00-00.db': { bytes: 10 },
    'pre-restore-2026-03-01T00-00-00.db': { bytes: 10 },
  });
  const deps = { dirBackups: dir, dbPath: db.name, garmin: garminFake() };

  const um = await manutencao.rodar(db, log, deps);
  const dois = await manutencao.rodar(db, log, deps);

  assert.equal(um.preRestore.apagados.length, 1);
  assert.equal(dois.preRestore.apagados.length, 0);
  assert.equal(um.pushSent.removidas, 1);
  assert.equal(dois.pushSent.removidas, 0);
  assert.equal(dois.permissoes.corrigidos.length, 0);
});

test.after(() => { try { fs.rmSync(DIR, { recursive: true, force: true }); } catch (_) {} });
