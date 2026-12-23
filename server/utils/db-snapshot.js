'use strict';
/* ═══════════════════════════════════════════════════════════════════════
   SNAPSHOT TRANSACIONAL DO BANCO — fonte única dos três pontos que arquivam
   o `training.db` (#354).

   ⚠️ POR QUE NÃO SE ARQUIVA O `training.db` DIRETO. O `archive.file()` lê o
   arquivo em chunks, de forma ASSÍNCRONA, e o `wal_checkpoint(TRUNCATE)` que
   o precedia não congelava nada. Dois defeitos saíam disso, e o segundo é
   DETERMINÍSTICO, não corrida:

   1. entre dois chunks o scheduler grava e dispara auto-checkpoint,
      reescrevendo páginas que o archiver ainda não leu — arquivo rasgado;
   2. o ZIP não inclui o `-wal`, então TODA escrita comitada depois do
      checkpoint fica de fora. Medido: uma linha comitada após o TRUNCATE vive
      no `-wal` (4.152 bytes) e some do backup.

   O que torna isso grave é o `integrity_check` responder **`ok`** nos dois
   casos — o banco é válido, só está velho. O `assertValidDb()` do restore
   passa feliz, e a perda só aparece quando alguém procura um dado que não
   está lá. A retenção guarda 8 cópias semanais, todas com o mesmo buraco.

   `VACUUM INTO` resolve os dois de uma vez: é um snapshot transacional, lê a
   base por uma transação de leitura (enxerga o WAL comitado) e escreve um
   arquivo pronto e compactado. Medido em 23/12/2026, SQLite 3.49.2: 4 ms num
   banco de 4,3 MB, `integrity: ok`, com uma SEGUNDA conexão escrevendo.

   ⚠️ E não exige lock exclusivo, ao contrário do `wal_checkpoint(TRUNCATE)` —
   que era o problema específico do `scripts/snapshot.js`, rodando em outro
   processo com o `veloce-api` segurando o banco: o TRUNCATE podia voltar
   `SQLITE_BUSY`, a função engolia num `console.warn` e arquivava assim mesmo.
═══════════════════════════════════════════════════════════════════════ */
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');

const MODO_SEGREDO = 0o600;

/* Snapshot transacional do banco aberto em `db`, gravado dentro de `dir`.

   ⚠️ O arquivo nasce em `dir` — que é `data/backups/`, modo 700 — e NÃO em
   os.tmpdir(). É cópia integral do banco: dado pessoal. A regra do projeto é
   concentrar segredo em `data/`, que é o que torna um único `deny ^~ /data`
   suficiente; um arquivo em /tmp depende de o `PrivateTmp` do unit continuar
   ligado para não ser o incidente de 2026-12-08 por outra porta.

   Devolve o caminho. Quem chama APAGA depois de arquivar. */
function criarSnapshot(db, dir) {
  const destino = path.join(dir, `.snap-${process.pid}-${Date.now()}.db`);
  // VACUUM INTO recusa destino existente, então um resto de execução anterior
  // abortada derrubaria o backup seguinte para sempre.
  try { fs.unlinkSync(destino); } catch (_) { /* não existia, que é o normal */ }
  db.exec(`VACUUM INTO '${destino.replace(/'/g, "''")}'`);
  try { fs.chmodSync(destino, MODO_SEGREDO); } catch (_) { /* não fatal */ }
  return destino;
}

/* Verifica que o arquivo é um banco do Veloce íntegro. É a mesma checagem que
   o restore faz no ZIP recebido — agora também no que a gente PRODUZ, porque
   descobrir no restore é descobrir no pior momento possível.

   Devolve o resultado do integrity_check para ir ao METADATA.json. */
function verificarBanco(dbPath) {
  if (!fs.existsSync(dbPath)) throw new Error('training.db ausente no ZIP');
  let probe;
  try {
    probe = new Database(dbPath, { readonly: true, fileMustExist: true });
    const rows = probe.pragma('integrity_check', { simple: false });
    const ok = Array.isArray(rows) && rows.length === 1 && rows[0]?.integrity_check === 'ok';
    if (!ok) throw new Error('integrity_check falhou no banco do ZIP');
    // Sanidade do schema: tabela singleton do perfil deve existir.
    const t = probe.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='user_profile'"
    ).get();
    if (!t) throw new Error('estrutura inesperada (user_profile ausente)');
    return 'ok';
  } finally {
    try { probe && probe.close(); } catch (e) { /* ignora */ }
  }
}

/* Apaga o snapshot temporário. Nunca lança: falhar em limpar não pode
   derrubar um backup que já foi gerado com sucesso. */
function descartarSnapshot(caminho) {
  try { fs.unlinkSync(caminho); } catch (_) { /* já não estava lá */ }
}

module.exports = { criarSnapshot, verificarBanco, descartarSnapshot, MODO_SEGREDO };
