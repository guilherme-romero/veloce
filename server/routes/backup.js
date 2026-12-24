/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/backup
   GET  /api/backup/data-zip       → baixa training.db + avatars/ em ZIP (download direto)
   POST /api/backup/snapshot       → escreve snapshot em data/backups/ (Fase 13.1.1)
   GET  /api/backup/list           → lista snapshots disponíveis  (Fase 13.1.2)
   GET  /api/backup/file/:name     → download de snapshot específico (Fase 13.1.2)
   POST /api/backup/restore        → restaura training.db a partir de um ZIP (Fase 15.1)
═══════════════════════════════════════════════════════════════════════ */
const path = require('path');
const config = require('../config');
const fs = require('fs');
const { execFileSync } = require('child_process');
const archiver = require('archiver');
const { requireAuth } = require('../middleware/auth');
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
const RESTORE_TMP = path.join(DATA_DIR, 'restore-tmp');
const RETENTION   = 8;  // mantém últimos 8 snapshots (≈ 2 meses semanais)
const RESTORE_MAX = 50 * 1024 * 1024;  // 50 MB — limite do upload de restore
// ⚠️ RESTORE_MAX limita o upload COMPRIMIDO. Um ZIP de 50 MB de zeros expande
// para dezenas de GB em restore-tmp/, no mesmo filesystem do training.db — o
// `timeout` do unzip limita o tempo, não o disco já escrito. Este teto é sobre
// o tamanho DESCOMPRIMIDO, conferido no diretório central do ZIP antes de
// extrair um único byte. 500 MB é folga larga: um backup real tem ~2 MB.
const RESTORE_MAX_DESCOMPRIMIDO = 500 * 1024 * 1024;

// ⚠️ Backup é SEGREDO: cada ZIP leva o `training.db` inteiro. Em 2026-12-08
// descobriu-se que os 8 snapshots e um `pre-restore` estavam **644** num
// diretório que o nginx servia — e o nome não era aleatório: o prefixo
// `veloce-data-` e este diretório estão neste arquivo, num repositório
// PÚBLICO, com snapshot semanal de domingo. A URL era, na prática, publicada.
// O `deny ^~ /data` fechou a porta; isto garante que arquivo novo já nasça
// fechado, sem depender da config de borda nem do umask de quem rodar.
const MODO_SEGREDO = 0o600;   // arquivos
const MODO_DIR     = 0o700;   // o diretório: sem +x, ninguém sequer atravessa

// Transição treino-bike → veloce (#16): gera snapshots com o prefixo/app NOVOS,
// mas list/restore aceitam também os LEGADOS para não perder os backups que já
// existem em produção nem travar o restore de um ZIP antigo.
const SNAP_PREFIX   = 'veloce-data-';
const SNAP_NAME_RE  = /^(?:veloce|treino-bike)-data-\d{4}-\d{2}-\d{2}\.zip$/;  // whitelist de download
const SNAP_LIST_RE  = /^(?:veloce|treino-bike)-data-.+\.zip$/;                 // filtro da listagem
const BACKUP_APP          = 'veloce';                 // gravado no METADATA dos novos
const BACKUP_APP_ACCEPTED = ['veloce', 'treino-bike']; // aceitos no restore

function todayISO() {
  return new Date().toISOString().slice(0, 10);
}

// Cria pasta backups/ se não existir (idempotente)
/**
 * Soma declarada do conteúdo descomprimido do ZIP, sem extrair (#243 A6).
 *
 * `unzip -Z -t` lê só o diretório central e imprime
 * "N files, M bytes uncompressed, ...". É declaração do próprio ZIP, não
 * medição — mas o `unzip` recusa na extração quando o tamanho real divergir,
 * então mentir no cabeçalho não contorna o teto.
 *
 * FAIL-CLOSED: se não der para determinar o tamanho, devolve null e o chamador
 * recusa. Preferir recusar um restore legítimo a extrair uma bomba.
 */
function tamanhoDescomprimido(zipPath) {
  try {
    const saida = String(execFileSync('unzip', ['-Z', '-t', zipPath], { timeout: 15000 }));
    const m = saida.match(/([\d,.]+)\s+bytes\s+uncompressed/i);
    if (!m) return null;
    const n = parseInt(m[1].replace(/[,.]/g, ''), 10);
    return Number.isFinite(n) ? n : null;
  } catch (_) {
    return null;
  }
}

/**
 * Recusa qualquer entrada que não seja arquivo regular ou diretório (#243 A1).
 *
 * O `unzip` do Info-ZIP já bloqueia zip-slip (`../` e caminho absoluto), mas
 * **restaura symlink normalmente** — e o `fs.cpSync` preserva o link, porque
 * `dereference` é false por default. O resultado, medido: um ZIP com
 * `avatars/avatar.jpg -> server/.env` fazia `GET /api/user/avatar` entregar o
 * `.env` com `Content-Type: image/jpeg`, ou seja, JWT_SECRET, ADMIN_PASS_HASH e
 * todos os tokens. Transformava "cookie de sessão roubado" em "todas as chaves
 * do servidor".
 *
 * Roda ANTES do swap do banco, de propósito: validar na hora de copiar os
 * avatares cairia no catch de rollback, que responderia 500 e desfaria um
 * restore legítimo por causa de uma entrada ruim.
 */
function entradaProibida(dir) {
  let itens;
  try { itens = fs.readdirSync(dir, { withFileTypes: true }); }
  catch (e) { return `nao foi possivel ler ${path.basename(dir)}`; }
  for (const it of itens) {
    // withFileTypes usa lstat: symlink aparece como symlink, não como o alvo.
    if (it.isSymbolicLink()) return `link simbolico: ${it.name}`;
    if (!it.isFile() && !it.isDirectory()) return `entrada especial: ${it.name}`;
    if (it.isDirectory()) {
      const dentro = entradaProibida(path.join(dir, it.name));
      if (dentro) return dentro;
    }
  }
  return null;
}

function ensureBackupsDir() {
  if (!fs.existsSync(BACKUPS_DIR)) fs.mkdirSync(BACKUPS_DIR, { recursive: true, mode: MODO_DIR });
  // Também aperta um diretório que já exista frouxo (o de produção era 775).
  try { fs.chmodSync(BACKUPS_DIR, MODO_DIR); } catch (_) { /* não fatal */ }
}

// Lista snapshots ordenados do mais novo para o mais antigo.
// Ordem primária por nome (que começa com YYYY-MM-DD — estável e robusto
// contra cliques no mesmo segundo); mtime apenas como desempate.
function listSnapshots() {
  ensureBackupsDir();
  return fs.readdirSync(BACKUPS_DIR)
    .filter(n => SNAP_LIST_RE.test(n))
    .map(n => {
      const full = path.join(BACKUPS_DIR, n);
      const st = fs.statSync(full);
      return { name: n, size: st.size, mtime: st.mtime.toISOString() };
    })
    .sort((a, b) => {
      const byName = b.name.localeCompare(a.name);
      return byName !== 0 ? byName : b.mtime.localeCompare(a.mtime);
    });
}

// Gera um ZIP no caminho informado (usado por snapshot CLI e endpoint POST)
function buildZipToFile(destPath, fastify) {
  return new Promise((resolve, reject) => {
    /* Snapshot transacional em vez de arquivar o `training.db` vivo (#354).
       O `wal_checkpoint(TRUNCATE)` que ficava aqui não congelava nada e o ZIP
       não levava o `-wal`; ver o cabeçalho de utils/db-snapshot.js. */
    let snap;
    try {
      snap = criarSnapshot(fastify.db, BACKUPS_DIR);
      // Confere o que estamos entregando, não só o que recebemos num restore.
      verificarBanco(snap);
    } catch (e) {
      if (snap) descartarSnapshot(snap);
      return reject(e);
    }

    const out = fs.createWriteStream(destPath);
    const archive = archiver('zip', { zlib: { level: 9 } });

    out.on('close', () => {
      descartarSnapshot(snap);
      // Fecha a permissão ANTES de resolver: quem chama já pode listar o
      // arquivo, e não deve existir instante em que ele esteja legível.
      try { fs.chmodSync(destPath, MODO_SEGREDO); } catch (_) { /* não fatal */ }
      resolve({ path: destPath, size: archive.pointer() });
    });
    archive.on('warning', (err) => { if (err.code !== 'ENOENT') console.warn('[snapshot] warn', err); });
    archive.on('error', (err) => { descartarSnapshot(snap); reject(err); });

    archive.pipe(out);
    archive.file(snap, { name: 'training.db' });
    if (fs.existsSync(AVATARS_DIR)) archive.directory(AVATARS_DIR, 'avatars');
    archive.append(JSON.stringify({
      app: BACKUP_APP,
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
}

// Apaga snapshots além dos mais recentes (mantém RETENTION).
// Guard: nunca apaga o snapshot do dia atual, mesmo se algum sort
// embaralhar a ordem (BUG-010).
function pruneSnapshots() {
  const list = listSnapshots();
  if (list.length <= RETENTION) return [];
  const todaySnap = `${SNAP_PREFIX}${todayISO()}.zip`;
  const toDelete = list.slice(RETENTION).filter(f => f.name !== todaySnap);
  for (const f of toDelete) {
    try { fs.unlinkSync(path.join(BACKUPS_DIR, f.name)); }
    catch (e) { console.warn('[snapshot/prune]', f.name, e); }
  }
  return toDelete.map(f => f.name);
}

// Remove recursivamente um diretório (idempotente, tolera ausência).
function rmrf(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* ignora */ }
}

// Valida que um arquivo é um SQLite íntegro e tem o schema esperado.
// Abre numa conexão readonly separada (não toca o banco vivo). Lança em erro.
/* Mantido como nome local do restore; o corpo mora em utils/db-snapshot.js
   desde a #354, porque agora a MESMA checagem roda no que a gente produz. */
const assertValidDb = verificarBanco;

/* Reinicia o serviço para que o `db/init.js` reabra o banco trocado.

   ⚠️ SAI COM CÓDIGO 1 e deixa o `Restart=on-failure` do unit reiniciar. NÃO
   chama `sudo systemctl restart`, e isso não é preferência de estilo:

   Até a v2.12.54 esta função fazia `spawn('sudo', ['-n', 'systemctl',
   'restart', 'veloce-api'])`. O `NoNewPrivileges=yes` que entrou no unit com
   o hardening da #243 A4 (PR #255) **impede o sudo de elevar** — medido na
   própria LXC, com a diretiva ligada:

     sudo: The "no new privileges" flag is set, which prevents sudo from
           running as root.

   E o modo de falha era silencioso: o `sudo` existe, então o evento `error`
   do spawn nunca disparava; ele apenas saía com código ≠ 0, que este código
   não olhava (processo destacado, `stdio: 'ignore'`). O restore respondia
   200, o banco ia trocado para o disco e o serviço seguia com o handle do
   banco ANTIGO aberto.

   A correção é tirar o privilégio da conta, não a proteção do unit: trocar o
   `NoNewPrivileges` por uma chamada privilegiada cujo único fim é reiniciar o
   próprio processo é o negócio errado — o systemd já sabe reiniciar o que
   morre. `Restart=on-failure` + `RestartSec=5` estão em veloce-api.service, e
   `tests/seguranca-243.test.js` trava os dois como par.

   Os 600 ms continuam: são o que garante a resposta HTTP já enviada. */
function scheduleRestart(log) {
  setTimeout(() => {
    // Log ANTES de sair: "o serviço morreu" sem explicação no journal é pior
    // que o bug que isto conserta.
    log && log.warn('[backup] restore aplicado — saindo com código 1 para o systemd reiniciar (5 s)');
    process.exit(1);
  }, 600);
}

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  // Parser de corpo bruto para o upload do ZIP de restore. Escopo do plugin
  // backup apenas — não interfere nas demais rotas. bodyLimit dedicado (50MB).
  fastify.addContentTypeParser(
    'application/zip',
    { parseAs: 'buffer', bodyLimit: RESTORE_MAX },
    (req, body, done) => done(null, body)
  );

  // Download imediato (já existia)
  /* Teto (#360): `VACUUM INTO` + ZIP nível 9 do banco inteiro, num processo
     ÚNICO compartilhado com o scheduler. Sem limite, um laço no front satura o
     event loop e cala o sync. */
  fastify.get('/api/backup/data-zip', { config: { rateLimit: { max: 3, timeWindow: '1 minute' } } }, async (req, reply) => {
    /* Mesmo snapshot transacional do snapshot em disco (#354) — este caminho
       tinha o defeito idêntico. ⚠️ O diretório precisa existir: aqui ninguém
       chamava `ensureBackupsDir`, porque nada era escrito em disco. */
    ensureBackupsDir();
    let snap;
    try {
      snap = criarSnapshot(fastify.db, BACKUPS_DIR);
      verificarBanco(snap);
    } catch (e) {
      if (snap) descartarSnapshot(snap);
      req.log.error({ err: e }, 'snapshot do data-zip falhou');
      return reply.code(500).send({ error: 'falha ao preparar o backup' });
    }

    const filename = `${SNAP_PREFIX}${todayISO()}.zip`;
    const archive = archiver('zip', { zlib: { level: 9 } });

    /* ⚠️ O temporário é apagado quando o stream TERMINA, não antes do `send`:
       o archiver ainda vai lê-lo enquanto o Fastify envia o corpo. O `end`
       cobre o sucesso; o `close` do destino não existe aqui, porque o destino
       é a resposta HTTP. */
    const limpar = () => descartarSnapshot(snap);
    archive.on('end', limpar);
    archive.on('warning', (err) => { if (err.code !== 'ENOENT') req.log.warn({ err }, 'archiver warning'); });
    archive.on('error', (err) => { limpar(); req.log.error({ err }, 'archiver error'); });

    archive.file(snap, { name: 'training.db' });
    if (fs.existsSync(AVATARS_DIR)) archive.directory(AVATARS_DIR, 'avatars');
    archive.append(JSON.stringify({
      app: BACKUP_APP,
      version: require('../package.json').version,
      exportedAt: new Date().toISOString(),
      contents: ['training.db', 'avatars/'],
      excluded: ['garmin_session/ (tokens sensiveis)'],
      integrityCheck: 'ok',
      snapshot: 'VACUUM INTO',
    }, null, 2), { name: 'METADATA.json' });
    archive.finalize();

    return reply
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .send(archive);
  });

  // Cria snapshot no filesystem (chamado por timer ou via UI manualmente)
  // Rate-limit: zip nivel 9 e' caro; o limite e' opt-in no server/index.js.
  fastify.post('/api/backup/snapshot', {
    config: { rateLimit: { max: 5, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    ensureBackupsDir();
    const filename = `${SNAP_PREFIX}${todayISO()}.zip`;
    const fullPath = path.join(BACKUPS_DIR, filename);
    try {
      const result = await buildZipToFile(fullPath, fastify);
      const removed = pruneSnapshots();
      return { ok: true, file: filename, size: result.size, removed };
    } catch (err) {
      req.log.error({ err }, 'snapshot error');
      return reply.code(500).send({ ok: false, error: 'Não foi possível gerar o backup agora. Tente novamente em alguns minutos.' });
    }
  });

  // Lista snapshots disponíveis
  fastify.get('/api/backup/list', async () => ({ items: listSnapshots() }));

  // Download de snapshot por nome (com proteção contra path traversal)
  fastify.get('/api/backup/file/:name', async (req, reply) => {
    const name = String(req.params.name || '');
    // Whitelist estrita: veloce-data- (novo) ou treino-bike-data- (legado).
    if (!SNAP_NAME_RE.test(name)) {
      return reply.code(400).send({ error: 'nome inválido' });
    }
    const full = path.join(BACKUPS_DIR, name);
    // Segurança extra: confirma que resolve dentro de BACKUPS_DIR
    if (!full.startsWith(BACKUPS_DIR + path.sep)) {
      return reply.code(400).send({ error: 'path traversal' });
    }
    /* `lstatSync().isFile()` e não `existsSync` (#381): o `existsSync` SEGUE
       symlink, então um link em `data/backups/` cujo nome casasse com
       `SNAP_NAME_RE` (ex.: `veloce-data-2026-12-21.zip → ../../server/.env`)
       seria entregue como `application/zip`.
       A #243 A1 fez exatamente esta troca no avatar (`profile.js:144-152`) e não
       propagou para o irmão; o JSDoc de lá descreve o ataque em detalhe.
       ⚠️ Não há caminho conhecido para plantar o link hoje — o restore recusa
       symlink e o diretório nasce 0700 —, então isto é defesa em profundidade.
       É barata, e o custo de não ter é entregar o `.env` pela internet. */
    let st;
    try { st = fs.lstatSync(full); } catch (_) {
      return reply.code(404).send({ error: 'não encontrado' });
    }
    if (!st.isFile()) {
      req.log.warn({ name }, 'backup/file: caminho não é arquivo comum (symlink?) — recusado');
      return reply.code(404).send({ error: 'não encontrado' });
    }
    return reply
      .type('application/zip')
      .header('Content-Disposition', `attachment; filename="${name}"`)
      .send(fs.createReadStream(full));
  });

  // Restaura training.db (e avatars) a partir de um ZIP enviado.
  // Fluxo: valida → backup pré-restore → fecha banco → swap → reinicia.
  // Rate-limit apertado: a rota troca o banco e REINICIA o servico. Em laco
  // (ex.: via XSS autenticado) deixaria a API em ciclo de restart.
  fastify.post('/api/backup/restore', {
    config: { rateLimit: { max: 2, timeWindow: '5 minutes' } },
  }, async (req, reply) => {
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || buf.length === 0) {
      return reply.code(400).send({ error: 'corpo vazio — envie um .zip' });
    }
    // Assinatura ZIP ("PK\x03\x04")
    if (buf[0] !== 0x50 || buf[1] !== 0x4b) {
      return reply.code(400).send({ error: 'arquivo não é um ZIP válido' });
    }

    ensureBackupsDir();
    rmrf(RESTORE_TMP);
    fs.mkdirSync(RESTORE_TMP, { recursive: true });
    const zipPath     = path.join(RESTORE_TMP, 'upload.zip');
    const extractDir  = path.join(RESTORE_TMP, 'extracted');

    try {
      // 1. Grava e extrai (unzip CLI, sem shell)
      fs.writeFileSync(zipPath, buf);
      fs.mkdirSync(extractDir, { recursive: true });

      // 1a. Teto do tamanho DESCOMPRIMIDO, antes de extrair um byte (#243 A6).
      const descomprimido = tamanhoDescomprimido(zipPath);
      if (descomprimido === null) {
        req.log.warn('nao foi possivel ler o diretorio central do ZIP');
        return reply.code(400).send({ error: 'nao foi possivel inspecionar o ZIP' });
      }
      if (descomprimido > RESTORE_MAX_DESCOMPRIMIDO) {
        req.log.warn({ descomprimido }, 'ZIP descomprimido acima do teto');
        return reply.code(413).send({
          error: `conteudo descomprimido de ${Math.round(descomprimido / 1048576)} MB excede o limite de ${RESTORE_MAX_DESCOMPRIMIDO / 1048576} MB`,
        });
      }

      try {
        execFileSync('unzip', ['-o', '-q', zipPath, '-d', extractDir], { timeout: 30000 });
      } catch (e) {
        req.log.error({ err: e }, 'unzip falhou');
        return reply.code(400).send({ error: 'falha ao extrair o ZIP' });
      }

      // 1b. Nenhum symlink ou arquivo especial passa (#243 A1).
      const proibida = entradaProibida(extractDir);
      if (proibida) {
        req.log.warn({ proibida }, 'ZIP com entrada proibida — restore recusado');
        return reply.code(400).send({ error: `o ZIP contem uma entrada nao permitida (${proibida})` });
      }

      // 2. Valida METADATA (backup do veloce; aceita também o legado treino-bike)
      const metaPath = path.join(extractDir, 'METADATA.json');
      if (!fs.existsSync(metaPath)) {
        return reply.code(400).send({ error: 'METADATA.json ausente — não parece um backup do Veloce' });
      }
      let meta;
      try { meta = JSON.parse(fs.readFileSync(metaPath, 'utf8')); }
      catch { return reply.code(400).send({ error: 'METADATA.json corrompido' }); }
      if (!BACKUP_APP_ACCEPTED.includes(meta.app)) {
        return reply.code(400).send({ error: `backup de outro app (${meta.app || '?'})` });
      }

      // 3. Valida o training.db do ZIP (conexão readonly isolada)
      const newDbPath = path.join(extractDir, 'training.db');
      try {
        assertValidDb(newDbPath);
      } catch (e) {
        req.log.warn({ err: e }, 'db do ZIP inválido');
        return reply.code(400).send({ error: 'Banco de dados inválido no arquivo de backup.' });
      }

      // 4. Backup pré-restore do banco atual (segurança / rollback manual)
      const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const preRestore = path.join(BACKUPS_DIR, `pre-restore-${ts}.db`);
      /* Snapshot transacional, não `copyFileSync` do banco vivo (#354).

         ⚠️ Aqui o `wal_checkpoint(TRUNCATE)` tinha catch MUDO: falhando ele,
         a cópia saía sem o conteúdo do WAL. E esta é a cópia de ROLLBACK — a
         que alguém procura justamente quando o restore deu errado. Stale em
         silêncio aqui é tão ruim quanto nos snapshots. */
      try {
        const snap = criarSnapshot(fastify.db, BACKUPS_DIR);
        verificarBanco(snap);
        fs.renameSync(snap, preRestore);
        try { fs.chmodSync(preRestore, MODO_SEGREDO); } catch (_) { /* não fatal */ }
      } catch (e) {
        req.log.error({ err: e }, 'falha ao criar backup pré-restore');
        return reply.code(500).send({ error: 'não foi possível salvar backup de segurança; restore abortado' });
      }

      /* 5. Fecha o banco vivo e faz o swap do arquivo.

         ⚠️ A PARTIR DAQUI NÃO HÁ CAMINHO DE VOLTA DENTRO DO PROCESSO (#344).
         O `fastify.db.close()` abaixo é definitivo: o módulo `db/init.js` é um
         singleton e ninguém o reabre em runtime. Qualquer saída deste bloco —
         sucesso OU falha — tem de passar por `scheduleRestart`, e é isso que
         o `catch` não fazia: ele restaurava o ARQUIVO, respondia 500 dizendo
         "Serviço será reiniciado." e deixava o processo vivo com o handle
         fechado. A frase era a única parte do restore que se cumpria sozinha.

         ⚠️ O que acontece nesse estado é pior de diagnosticar do que parece:
         o `requireAuth` CONTINUA PASSANDO. O `lastLogoutAt()` de
         `middleware/auth.js:19-23` tem catch que devolve `0`, então a
         revogação de sessão degrada em silêncio e o login segue funcionando —
         medido em 23/12/2026. Só as rotas que tocam o banco quebram
         ("The database connection is not open"), o que dá a aparência de um
         app no ar com tudo dentro dele falhando. */
      let avatarsRollback = null;
      try { fastify.db.close(); } catch (e) { req.log.warn({ err: e }, 'db.close pré-swap'); }
      try {
        fs.copyFileSync(newDbPath, DB_FILE);
        // Remove WAL/SHM antigos para não misturar com o banco restaurado.
        for (const ext of ['-wal', '-shm']) {
          try { fs.unlinkSync(DB_FILE + ext); } catch (e) { /* pode não existir */ }
        }
        // Avatars (opcional) — substitui o diretório se presente no ZIP.
        const newAvatars = path.join(extractDir, 'avatars');
        // lstatSync, não statSync: `avatars` sendo um symlink para `/` passaria
        // no statSync (que segue o link) e viraria um AVATARS_DIR apontando
        // para fora. O entradaProibida() acima já recusaria, e isto é a
        // segunda barreira no ponto exato da cópia.
        if (fs.existsSync(newAvatars) && fs.lstatSync(newAvatars).isDirectory()) {
          /* ⚠️ RENOMEIA em vez de apagar. Antes era `rmrf(AVATARS_DIR)` e só
             então o `cpSync`: um erro no meio da cópia deixava o rollback
             restaurando o banco e NÃO os avatares, que já tinham sido
             apagados. Renomear torna o passo reversível, e a pasta de lado só
             é removida quando a cópia inteira deu certo. */
          if (fs.existsSync(AVATARS_DIR)) {
            avatarsRollback = `${AVATARS_DIR}.rollback-${ts}`;
            rmrf(avatarsRollback);
            fs.renameSync(AVATARS_DIR, avatarsRollback);
          }
          fs.cpSync(newAvatars, AVATARS_DIR, { recursive: true });
          if (avatarsRollback) { rmrf(avatarsRollback); avatarsRollback = null; }
        }
      } catch (e) {
        // Rollback: restaura o banco a partir do backup pré-restore.
        req.log.error({ err: e }, 'swap do banco falhou — tentando rollback');
        try { fs.copyFileSync(preRestore, DB_FILE); } catch (e2) { req.log.error({ err: e2 }, 'ROLLBACK FALHOU'); }
        // ... e os avatares junto, que o rollback antigo esquecia.
        if (avatarsRollback) {
          try { rmrf(AVATARS_DIR); fs.renameSync(avatarsRollback, AVATARS_DIR); }
          catch (e3) { req.log.error({ err: e3, avatarsRollback }, 'ROLLBACK DOS AVATARES FALHOU'); }
        }
        /* O banco está fechado: só um restart devolve o app. Mesma saída do
           caminho feliz — `exit(1)` e o `Restart=on-failure` do unit. */
        scheduleRestart(req.log);
        return reply.code(500).send({ error: 'falha no swap do banco; rollback aplicado. Serviço será reiniciado.' });
      }

      // 6. Sucesso — responde e agenda reinício (banco reabre limpo no boot).
      req.log.info({ meta, preRestore: path.basename(preRestore) }, 'restore aplicado; reiniciando');
      scheduleRestart(req.log);
      return {
        ok: true,
        restart: true,
        preRestore: path.basename(preRestore),
        restoredFrom: { version: meta.version || null, exportedAt: meta.exportedAt || null },
      };
    } finally {
      // Limpeza do tmp (não falha o restore se der erro aqui)
      rmrf(RESTORE_TMP);
    }
  });
}

// Exporta helpers para o script CLI standalone usar
module.exports = routes;
module.exports.buildZipToFile = buildZipToFile;
module.exports.pruneSnapshots = pruneSnapshots;
module.exports.listSnapshots  = listSnapshots;
module.exports.BACKUPS_DIR    = BACKUPS_DIR;
