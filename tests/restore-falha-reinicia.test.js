'use strict';
/* Restore que falha no swap TAMBÉM reinicia o serviço (#344).
 *
 * O defeito: a etapa 5 fecha o banco (`fastify.db.close()`) e, se o swap
 * lançasse, o catch restaurava o ARQUIVO, respondia 500 dizendo "Serviço será
 * reiniciado." e deixava o processo vivo com o handle fechado. O
 * `scheduleRestart` só era chamado no caminho de sucesso — a frase da resposta
 * era a única parte que não se cumpria.
 *
 * ⚠️ O estado resultante é pior de diagnosticar do que parece, e a revisão que
 * abriu esta issue errou aqui: `requireAuth` **continua passando**. Medido em
 * 23/12/2026 — o `lastLogoutAt()` de `middleware/auth.js:19-23` tem catch que
 * devolve `0`, então a revogação de sessão degrada em silêncio e o login segue
 * funcionando. Quebram só as rotas que tocam o banco
 * ("The database connection is not open"), o que dá a aparência de um app no
 * ar com tudo dentro dele falhando.
 *
 * ⚠️ PROCESSO FILHO porque o conserto sai com `process.exit(1)` depois de
 * 600 ms — no runner, mataria a suíte. É o mesmo motivo de
 * `tests/db-migracao-falha-aborta.test.js`.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');
const { spawnSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const ROTA = path.join(RAIZ, 'server', 'routes', 'backup.js');

/* Roteiro do filho: gera um ZIP válido pela própria rota de snapshot, trava a
   escrita no `training.db` e então manda restaurar. O swap falha em
   `copyFileSync` com EACCES — exatamente o caminho que não reiniciava. */
const ROTEIRO = `
const fs = require('fs'), path = require('path');
const { buildTestApp } = require(${JSON.stringify(path.join(__dirname, 'app-harness.js'))});
(async () => {
  const h = buildTestApp();
  const cookie = h.authCookie();

  const snap = await h.app.inject({ method: 'POST', url: '/api/backup/snapshot', headers: { cookie } });
  if (snap.statusCode !== 200) { console.log('FALHA_SETUP ' + snap.body); process.exit(9); }
  const zip = fs.readFileSync(path.join(h.dir, 'backups', snap.json().file));

  // Trava a escrita no banco: o copyFileSync do swap passa a dar EACCES.
  fs.chmodSync(h.dbPath, 0o444);

  const res = await h.app.inject({
    method: 'POST', url: '/api/backup/restore',
    headers: { cookie, 'content-type': 'application/zip' },
    payload: zip,
  });
  console.log('HTTP ' + res.statusCode + ' ' + res.body);
  // Nada de process.exit aqui: quem decide a saída é o scheduleRestart do
  // catch. Se ele NÃO for chamado, o processo fica vivo e o teste estoura por
  // timeout -- que é o próprio defeito.
})();
`;

const dirRot = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-restore-'));
const arqRot = path.join(dirRot, 'roteiro.js');
fs.writeFileSync(arqRot, ROTEIRO);

const r = spawnSync(process.execPath, [arqRot], {
  env: { ...process.env, TZ: 'America/Sao_Paulo' },
  encoding: 'utf8',
  timeout: 30_000,
});

test.after(() => { try { fs.rmSync(dirRot, { recursive: true, force: true }); } catch (_) {} });

test('o swap que falha responde 500 E derruba o processo para o systemd reiniciar', () => {
  assert.notEqual(r.signal, 'SIGTERM', `o processo não saiu sozinho — scheduleRestart não foi chamado no catch. stdout: ${r.stdout} stderr: ${r.stderr}`);
  assert.match(r.stdout, /HTTP 500/, `esperado 500 do swap. stdout: ${r.stdout} stderr: ${r.stderr}`);
  assert.match(r.stdout, /rollback aplicado/, 'a resposta tem de dizer que o rollback foi aplicado');
  assert.equal(r.status, 1,
    `o processo tem de sair 1 para o Restart=on-failure agir; saiu ${r.status}`);
});

/* ── Guardas estáticas: a forma do defeito, não só o sintoma ───────────── */

function blocoDoSwap() {
  const src = fs.readFileSync(ROTA, 'utf8');
  const i = src.indexOf('5. Fecha o banco vivo');
  assert.notEqual(i, -1, 'a etapa 5 do restore tem de existir');
  const fim = src.indexOf('6. Sucesso', i);
  assert.notEqual(fim, -1, 'a etapa 6 tem de existir');
  // Zera comentários SEM perder o comprimento: eles citam a forma defeituosa.
  return src.slice(i, fim)
    .replace(/\/\*[\s\S]*?\*\//g, (m) => ' '.repeat(m.length))
    .replace(/^([ \t]*)\/\/.*$/gm, (m, ind) => ind + ' '.repeat(m.length - ind.length));
}

test('TODA saída do bloco do swap passa por scheduleRestart', () => {
  const bloco = blocoDoSwap();
  assert.match(bloco, /fastify\.db\.close\(\)/, 'premissa: é aqui que o banco fecha');
  assert.match(bloco, /scheduleRestart\(/,
    'o catch do swap tem de reiniciar: depois do db.close() não há volta dentro do processo');
  // E o caminho feliz segue com a sua própria chamada.
  const src = fs.readFileSync(ROTA, 'utf8');
  const chamadas = (src.match(/scheduleRestart\(req\.log\)/g) || []).length;
  assert.equal(chamadas, 2, `sucesso e falha, cada um com a sua; achei ${chamadas}`);
});

test('os avatares são postos DE LADO, não apagados antes da cópia', () => {
  const bloco = blocoDoSwap();
  assert.ok(!/rmrf\(AVATARS_DIR\);\s*\n\s*fs\.cpSync/.test(bloco),
    'apagar antes de copiar torna o passo irreversível: um erro no cpSync levava os avatares junto, '
    + 'e o rollback só restaurava o banco');
  assert.match(bloco, /renameSync\(AVATARS_DIR/, 'o diretório antigo tem de ser renomeado para dar rollback');
  assert.match(bloco, /avatarsRollback/, 'o catch precisa saber o que desfazer');
});
