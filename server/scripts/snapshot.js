#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════════════════════
   SNAPSHOT CLI — gera ZIP da base em data/backups/ sem passar por HTTP.
   Executado por systemd timer (veloce-backup.timer) semanalmente.

   Uso: node server/scripts/snapshot.js
═══════════════════════════════════════════════════════════════════════ */
require('./_env');   // fixa o .env pelo caminho do arquivo, nao pelo CWD (BUG-097)
const path = require('path');
// '../config', nao '../../config': o script mora em server/scripts/ e o config
// e server/config.js. Com dois niveis o require apontava para a RAIZ do repo,
// onde nao existe config nenhum -- o snapshot semanal morria no boot com
// MODULE_NOT_FOUND (BUG-097, introduzido no PR #244 junto com o DATA_DIR).
const config = require('../config');
const fs   = require('fs');
const archiver = require('archiver');
const Database = require('better-sqlite3');
const { criarSnapshot, verificarBanco, descartarSnapshot } = require('../utils/db-snapshot');

// DATA_DIR vem do config, nao de path.resolve(__dirname, ...): o comentario em
// config.js:27-29 promete que DATA_DIR permite uma 2a instancia (demo) isolada,
// mas ate 2026-12-08 SO o banco (db/init.js) respeitava a variavel -- avatares,
// snapshots e o token do Strava iam para o data/ de producao de qualquer jeito.
// Em producao o valor e' identico (o default do config aponta para o mesmo
// diretorio), entao isto nao muda nada la; muda o isolamento de testes e da
// demo, e permite testar o fail-closed do avatar (#243 A1).
const DATA_DIR    = config.DATA_DIR;
const DB_FILE     = path.join(DATA_DIR, 'training.db');
const AVATARS_DIR = path.join(DATA_DIR, 'avatars');
const BACKUPS_DIR = path.join(DATA_DIR, 'backups');
const RETENTION   = 8;

function todayISO() { return new Date().toISOString().slice(0, 10); }

function ensureBackupsDir() {
  if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true });
}

function pruneSnapshots() {
  const files = fs.readdirSync(BACKUPS_DIR)
    .filter(n => /^(?:veloce|treino-bike)-data-.+\.zip$/.test(n))  // compat na transição (#16)
    .map(n => ({ name: n, mtime: fs.statSync(path.join(BACKUPS_DIR, n)).mtime }))
    .sort((a, b) => b.mtime - a.mtime);
  if (files.length <= RETENTION) return [];
  const removed = [];
  for (const f of files.slice(RETENTION)) {
    try { fs.unlinkSync(path.join(BACKUPS_DIR, f.name)); removed.push(f.name); }
    catch (e) { console.warn('prune', f.name, e.message); }
  }
  return removed;
}

/* Snapshot transacional do banco (#354).

   ⚠️ Aqui estava o pior dos tres pontos. Rodava `wal_checkpoint(TRUNCATE)`
   numa conexao propria -- outro PROCESSO, o timer de domingo 03:00 -- e o
   TRUNCATE exige lock exclusivo: com o `veloce-api` segurando o banco ele
   podia voltar SQLITE_BUSY, o catch engolia num `console.warn` e o ZIP era
   gerado assim mesmo, com o `.db` vivo e sem o `-wal`.

   `VACUUM INTO` nao precisa de lock exclusivo e enxerga o WAL comitado, entao
   convive com o servico rodando. E a FALHA AGORA E FATAL: backup que nao pode
   ser gerado corretamente nao deve ser gerado -- um ZIP incompleto em
   `data/backups/` e pior que ZIP nenhum, porque ocupa uma das 8 vagas da
   retencao e parece bom (o integrity_check responde `ok`: o banco e valido,
   so esta velho). */
function prepararSnapshot() {
  const db = new Database(DB_FILE, { readonly: true, fileMustExist: true });
  try {
    const snap = criarSnapshot(db, BACKUPS_DIR);
    verificarBanco(snap);
    return snap;
  } finally {
    try { db.close(); } catch (_) { /* ignora */ }
  }
}

async function main() {
  ensureBackupsDir();
  const snap = prepararSnapshot();

  const filename = `veloce-data-${todayISO()}.zip`;
  const dest     = path.join(BACKUPS_DIR, filename);
  if (fs.existsSync(dest)) {
    // Mesmo dia → sobrescreve (snapshot semanal, idempotente)
    fs.unlinkSync(dest);
  }

  try {
    await new Promise((resolve, reject) => {
      const out = fs.createWriteStream(dest);
      const archive = archiver('zip', { zlib: { level: 9 } });
      out.on('close', resolve);
      archive.on('warning', e => { if (e.code !== 'ENOENT') console.warn(e); });
      archive.on('error', reject);
      archive.pipe(out);
      archive.file(snap, { name: 'training.db' });
      if (fs.existsSync(AVATARS_DIR)) archive.directory(AVATARS_DIR, 'avatars');
      archive.append(JSON.stringify({
        app: 'veloce',
        version: require('../package.json').version,
        exportedAt: new Date().toISOString(),
        kind: 'snapshot',
        contents: ['training.db', 'avatars/'],
        excluded: ['garmin_session/ (tokens sensiveis)'],
        integrityCheck: 'ok',
        snapshot: 'VACUUM INTO',
      }, null, 2), { name: 'METADATA.json' });
      archive.finalize();
    });
  } finally {
    descartarSnapshot(snap);
  }

  try { fs.chmodSync(dest, 0o600); } catch (_) { /* nao fatal */ }
  const size = fs.statSync(dest).size;
  const removed = pruneSnapshots();
  console.log(JSON.stringify({ ok: true, file: filename, size, removed }, null, 2));
}

main().catch(err => {
  console.error('[snapshot] FALHOU:', err);
  process.exit(1);
});
