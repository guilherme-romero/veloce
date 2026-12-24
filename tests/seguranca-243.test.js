'use strict';
/* As correções da revisão de segurança #243.
 *
 * Cada teste aqui corresponde a uma cadeia de ataque medida, não a uma
 * hipótese. O caso A1 é o que importa mais: ele monta um ZIP com symlink de
 * verdade, manda no restore real, e verifica que o conteúdo do arquivo
 * apontado NÃO sai por `GET /api/user/avatar` — era assim que um cookie de
 * sessão roubado virava todos os segredos do servidor.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { buildTestApp, cleanup } = require('./app-harness.js');

/* ⚠️ Quatro casos aqui precisam do binário `zip` para montar os ZIPs de ataque
   (o `-y`, que preserva o symlink COMO symlink, é o ponto do caso A1).
   A LXC de produção não tem o `zip` instalado — medido em 24/12/2026 —, então
   esses casos FALHAVAM com `spawnSync zip ENOENT` ao rodar a suíte lá depois do
   deploy. Falha ambiental lida como falha de código estraga justamente a
   verificação que importa: quatro vermelhos permanentes treinam o olho a ignorar
   vermelho. Pular é a leitura honesta — e o teste diz que pulou.
   Os outros 12 casos (fail-closed do avatar, rate limit, CSP, tetos de IA) não
   dependem do binário e continuam rodando em todo lugar. */
let TEM_ZIP = false;
try { require('node:child_process').execFileSync('zip', ['-v'], { stdio: 'ignore' }); TEM_ZIP = true; }
catch (_) { TEM_ZIP = false; }
const PRECISA_ZIP = { skip: TEM_ZIP ? false : 'binário `zip` ausente neste host (ver nota no topo)' };

let h, cookie;
test.before(() => { h = buildTestApp(); cookie = h.authCookie(); });
test.after(() => cleanup(h));

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-sec243-'));
test.after(() => { try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (_) {} });

/** ZIP com METADATA válido, um training.db plausível e as entradas extras pedidas. */
function montarZip(nome, { symlinkPara = null } = {}) {
  const raiz = fs.mkdtempSync(path.join(TMP, 'z-'));
  fs.writeFileSync(path.join(raiz, 'METADATA.json'), JSON.stringify({
    app: 'veloce', version: '0.0.0-test', exportedAt: new Date().toISOString(),
  }));
  // Não precisa ser um SQLite válido: o restore recusa o ZIP ANTES de validar
  // o banco, e é exatamente essa ordem que o teste fixa.
  fs.writeFileSync(path.join(raiz, 'training.db'), 'nao-e-um-banco');
  fs.mkdirSync(path.join(raiz, 'avatars'));
  if (symlinkPara) {
    fs.symlinkSync(symlinkPara, path.join(raiz, 'avatars', 'avatar.jpg'));
  } else {
    fs.writeFileSync(path.join(raiz, 'avatars', 'avatar.jpg'), 'jpeg-de-mentira');
  }
  const zip = path.join(TMP, nome);
  // -y preserva o symlink como symlink, que é o ponto do caso A1.
  execFileSync('zip', ['-qry', zip, '.'], { cwd: raiz });
  return fs.readFileSync(zip);
}

const enviarRestore = (payload, ip) => h.app.inject({
  method: 'POST', url: '/api/backup/restore', remoteAddress: ip,
  headers: { cookie, 'content-type': 'application/zip' }, payload,
});

/* ── A1: symlink no restore ──────────────────────────────────────────── */

test('A1: ZIP com symlink é recusado com 400, e o alvo NÃO vaza pelo avatar', PRECISA_ZIP, async () => {
  const segredo = path.join(TMP, 'env-ficticio');
  fs.writeFileSync(segredo, 'JWT_SECRET=valor-que-nao-pode-sair-daqui');

  const res = await enviarRestore(montarZip('com-symlink.zip', { symlinkPara: segredo }), '10.20.0.1');
  assert.equal(res.statusCode, 400, res.body);
  assert.match(res.json().error, /nao permitida|link simbolico/i);

  // O symlink não pode ter chegado ao diretório de avatares.
  const destino = path.join(h.dir, 'avatars', 'avatar.jpg');
  if (fs.existsSync(destino)) {
    assert.ok(fs.lstatSync(destino).isFile(), 'avatar não pode ser um symlink');
  }

  // E a rota não entrega o conteúdo do alvo de jeito nenhum.
  const av = await h.app.inject({ method: 'GET', url: '/api/user/avatar', headers: { cookie } });
  assert.ok(av.statusCode === 404 || !String(av.body).includes('JWT_SECRET'),
    'o conteudo do arquivo apontado nunca pode ser servido');
});

test('A1: ZIP só com arquivos regulares passa da checagem de entradas', PRECISA_ZIP, async () => {
  // Não vai até o fim (o training.db é falso), mas tem de FALHAR DEPOIS, na
  // validação do banco — provando que a barreira nova não rejeita backup bom.
  const res = await enviarRestore(montarZip('normal.zip'), '10.20.0.2');
  assert.equal(res.statusCode, 400);
  assert.doesNotMatch(res.json().error, /nao permitida|link simbolico/i,
    `recusou pelo motivo errado: ${res.json().error}`);
});

test('A1: a leitura do avatar é fail-closed — symlink plantado não é servido', async () => {
  // Fecha o furo no ponto da LEITURA, valendo para um link criado por qualquer
  // caminho, não só pelo restore.
  const segredo = path.join(TMP, 'outro-segredo');
  fs.writeFileSync(segredo, 'ADMIN_PASS_HASH=nao-pode-sair');
  const dirAv = path.join(h.dir, 'avatars');
  fs.mkdirSync(dirAv, { recursive: true });
  const link = path.join(dirAv, 'avatar.png');
  try { fs.unlinkSync(link); } catch (_) {}
  fs.symlinkSync(segredo, link);

  const res = await h.app.inject({ method: 'GET', url: '/api/user/avatar', headers: { cookie } });
  assert.equal(res.statusCode, 404, 'symlink tem de ser tratado como "sem avatar"');
  assert.ok(!String(res.body).includes('ADMIN_PASS_HASH'));

  fs.unlinkSync(link);
});

/* ── A6: zip bomb ───────────────────────────────────────────────────── */

test('A6: ZIP que DECLARA tamanho descomprimido acima do teto é recusado com 413', PRECISA_ZIP, async () => {
  // Em vez de gerar centenas de MB, remendo o tamanho declarado no diretório
  // central — que é exatamente o campo que o `unzip -Z -t` lê e o que uma bomba
  // de verdade também declararia.
  const buf = montarZip('bomba.zip');
  const assinatura = Buffer.from([0x50, 0x4b, 0x01, 0x02]);   // PK\x01\x02
  let patches = 0;
  for (let i = 0; (i = buf.indexOf(assinatura, i)) !== -1; i += 4) {
    buf.writeUInt32LE(900 * 1024 * 1024, i + 24);             // 900 MB por entrada
    patches++;
  }
  assert.ok(patches > 0, 'o ZIP de teste precisa ter diretorio central');

  const res = await enviarRestore(buf, '10.20.0.3');
  assert.equal(res.statusCode, 413, res.body);
  assert.match(res.json().error, /descomprimido|limite/i);
});

test('A6: ZIP de tamanho normal não é afetado pelo teto', PRECISA_ZIP, async () => {
  const res = await enviarRestore(montarZip('pequeno.zip'), '10.20.0.4');
  assert.notEqual(res.statusCode, 413);
});

/* ── A2: rate limit por IP real ─────────────────────────────────────── */

const tentarLogin = (cfIp) => h.app.inject({
  method: 'POST', url: '/api/auth/login',
  headers: { 'content-type': 'application/json', ...(cfIp ? { 'cf-connecting-ip': cfIp } : {}) },
  // remoteAddress fixo DE PROPÓSITO: é o cenário real, em que todo tráfego
  // chega pelo mesmo proxy e só o CF-Connecting-IP distingue os clientes.
  remoteAddress: '127.0.0.1',
  payload: { user: 'nao-existe', pass: 'errado' },
});

test('A2: clientes com CF-Connecting-IP distinto NÃO dividem o balde', async () => {
  const a = [];
  for (let i = 0; i < 6; i++) a.push((await tentarLogin('198.51.100.7')).statusCode);
  assert.deepEqual(a, [401, 401, 401, 401, 401, 429], `esgotou diferente: ${a}`);

  // O ponto do conserto: outro cliente, mesmo proxy, balde novo. Antes disto,
  // 5 POSTs de qualquer pessoa trancavam o dono fora do próprio app.
  const outro = await tentarLogin('203.0.113.42');
  assert.equal(outro.statusCode, 401, 'o segundo IP tem de ter balde proprio');
});

test('A2: CF-Connecting-IP forjado como lista ou lixo cai no fallback', async () => {
  // Valor que não é um IP único não pode criar balde novo — senão o bypass do
  // BUG-058 reabre por outra porta.
  for (const valor of ['9.9.9.9, 8.8.8.8', 'nao-e-ip', '']) {
    const r = await tentarLogin(valor);
    assert.ok([401, 429].includes(r.statusCode), `${valor} -> ${r.statusCode}`);
  }
  // Esgota o balde do fallback (req.ip = 127.0.0.1) e confirma que lixo
  // continua caindo nele, sem escapar.
  for (let i = 0; i < 6; i++) await tentarLogin('tambem-nao-e-ip');
  assert.equal((await tentarLogin('outro-lixo')).statusCode, 429,
    'valor invalido tem de compartilhar o balde do proxy');
});

/* ── A5: rate limit nas rotas de IA ─────────────────────────────────── */

test('A5: as duas rotas de IA agora têm teto', async () => {
  // 10/min: a 11ª tem de ser 429. O corpo é inválido de propósito (400) — o
  // que se mede é o teto, não a cascata de IA, que não deve ser chamada.
  const bater = (url, payload) => h.app.inject({
    method: 'POST', url, remoteAddress: '10.30.0.1',
    headers: { cookie, 'content-type': 'application/json',
               'cf-connecting-ip': url.includes('monthly') ? '198.51.100.21' : '198.51.100.22' },
    payload,
  });
  for (const [url, payload] of [
    ['/api/performance-analysis', {}],
    ['/api/report/monthly-analysis', {}],
  ]) {
    const codigos = [];
    for (let i = 0; i < 11; i++) codigos.push((await bater(url, payload)).statusCode);
    assert.equal(codigos[9], 400, `${url}: as 10 primeiras passam do rate limit`);
    assert.equal(codigos[10], 429, `${url}: a 11a tem de ser 429, veio ${codigos[10]}`);
  }
});

/* ── A4: hardening dos units systemd ────────────────────────────────── */

/* Estático: lê os .service do repo. Não valida que a cópia em
 * /etc/systemd/system/ está em dia (isso é passo de deploy, ver
 * server/scripts/README-systemd.md) — valida que o arquivo versionado não
 * regride, que é a parte que o CI alcança.
 *
 * ⚠️ As linhas de COMENTÁRIO são descartadas antes de qualquer checagem: o
 * bloco documenta por escrito as quatro diretivas que ficaram de fora, então
 * procurar o nome delas no texto cru casaria com a própria explicação.
 */
const UNITS = [
  'server/veloce-api.service',
  'server/veloce-demo.service',
  'server/scripts/veloce-backup.service',
];

const OBRIGATORIAS = [
  'NoNewPrivileges=yes',
  'PrivateTmp=yes',
  'ProtectSystem=strict',
  'ProtectHome=read-only',
  'ReadWritePaths=/home/prod/env/prod/treino_bike/data',
  'CapabilityBoundingSet=',
  'UMask=0077',
];

// Quebram este serviço especificamente: sandbox do Chromium (Playwright, o PDF
// do Relatório) e JIT do V8. O `systemd-analyze security` reclama da ausência
// delas de propósito — o score não é a meta.
const PROIBIDAS = [
  'RestrictNamespaces',
  'MemoryDenyWriteExecute',
  'PrivateDevices',
  'RestrictSUIDSGID',
];

function diretivas(arquivo) {
  return fs.readFileSync(path.join(__dirname, '..', arquivo), 'utf8')
    .split('\n')
    .map(l => l.trim())
    .filter(l => l && !l.startsWith('#'));
}

/* O par que o restore depende: `NoNewPrivileges` impede o serviço de usar
 * `sudo`, e é por isso que `scheduleRestart` (server/routes/backup.js) sai com
 * código 1 em vez de chamar `systemctl restart`. Sem `Restart=on-failure` no
 * unit, essa saída deixaria o serviço MORTO depois de um restore — o conserto
 * de um bug trocado por outro, pior. Os dois são um par desde a v2.12.55.
 */
test('A4: veloce-api.service tem Restart=on-failure — o restore depende dele', () => {
  const linhas = diretivas('server/veloce-api.service');
  assert.ok(linhas.includes('Restart=on-failure'),
    'sem isto, o exit(1) do restore deixa o serviço parado');
  assert.ok(linhas.some(l => /^RestartSec=/.test(l)), 'RestartSec tem de estar explícito');
  assert.ok(linhas.includes('NoNewPrivileges=yes'),
    'o outro lado do par: é ele que impede o caminho antigo (sudo) de voltar');
});

test('A4: nenhuma rota chama `sudo` — NoNewPrivileges tornaria a chamada muda', () => {
  /* Era o defeito real: `spawn('sudo', ...)` não dispara o evento `error`
   * (o binário existe), apenas sai com código ≠ 0. Num processo destacado com
   * `stdio: 'ignore'`, isso é falha TOTALMENTE silenciosa. */
  // Comentário fora ANTES de procurar: o próprio backup.js documenta a
  // chamada antiga no comentário de `scheduleRestart`, e é essa explicação
  // que impede o bug de voltar — ela não pode reprovar o teste.
  const semComentario = (src) => src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const dir = path.join(__dirname, '..', 'server', 'routes');
  for (const arquivo of fs.readdirSync(dir).filter(n => n.endsWith('.js'))) {
    const src = semComentario(fs.readFileSync(path.join(dir, arquivo), 'utf8'));
    assert.ok(!/spawn\(\s*['"`]sudo['"`]/.test(src),
      `server/routes/${arquivo} chama sudo — o unit tem NoNewPrivileges e a chamada falha calada`);
  }
});

for (const unit of UNITS) {
  test(`A4: ${unit} carrega o bloco de hardening`, () => {
    const linhas = diretivas(unit);
    for (const d of OBRIGATORIAS) {
      assert.ok(linhas.includes(d), `${unit} precisa de "${d}"`);
    }
    // O erro que derruba o serviço: a aplicação MORA em /home/prod/...
    assert.ok(!linhas.includes('ProtectHome=yes'),
      `${unit}: ProtectHome=yes esconde o próprio index.js — tem de ser read-only`);
  });

  test(`A4: ${unit} não traz as diretivas que quebram o Chromium/V8`, () => {
    const linhas = diretivas(unit);
    for (const d of PROIBIDAS) {
      const achou = linhas.find(l => l.startsWith(`${d}=`));
      assert.ok(!achou, `${unit}: "${achou}" quebra o serviço — ver #243 A4`);
    }
  });
}
