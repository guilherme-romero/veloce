'use strict';
/* A falha da Personal API sobrevive ao deploy (#349) e o corpo tem prazo (#350).
 *
 * #349 — todo deploy zerava `_falhasPersonal`, e o primeiro sync de saúde (≤30
 * min) gravava NULL por cima do diagnóstico, porque `_falhaRepresentativa()`
 * devolve null com o Map recém-criado. Com 20 releases em dois dias, o registro
 * era apagado quase toda vez. ⚠️ O comentário em `routes/garmin.js:84` promete o
 * contrário: "vem do BANCO e não da memória: um restart zeraria o desde quando".
 * É o cenário da #298 de volta — dias sem mapa novo com o status verde.
 *
 * #350 — `_fetchComTimeout` fazia `clearTimeout` assim que os HEADERS chegavam,
 * e o corpo era lido fora do try. Servidor que trava no corpo segurava a chamada
 * pelo `bodyTimeout` do undici (~300 s); pior, conexão caindo no meio do corpo
 * virava `TypeError: terminated` cru, sem `.indisponivel`, e o `_comFallback`
 * tratava como bug nosso — NÃO caía para o Python, sendo falha de transporte.
 */
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.GARMIN_PERSONAL_API_KEY = 'chave-falsa-de-teste';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-pers-'));
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 't.db');
const db = require('../server/db/init.js');
const garmin = require('../server/services/garmin.js');
const personal = require('../server/services/garmin-personal.js');

const fetchOriginal = global.fetch;
test.after(() => {
  global.fetch = fetchOriginal;
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

// ── #349 ──────────────────────────────────────────────────────────────

test('falha gravada no banco volta para a memória no boot', () => {
  garmin._resetProvider();
  db.prepare(`INSERT INTO garmin_sync_meta (id, personal_api_falha_desde, personal_api_ultimo_erro, personal_api_causa)
              VALUES (1, ?, ?, ?)
              ON CONFLICT(id) DO UPDATE SET personal_api_falha_desde=excluded.personal_api_falha_desde,
                personal_api_ultimo_erro=excluded.personal_api_ultimo_erro,
                personal_api_causa=excluded.personal_api_causa`)
    .run('2026-12-21T10:00:00.000Z', '[activity-polyline] rota sumiu', 'rota_ausente');

  const r = garmin.hidratarFalhasPersonal(db);
  assert.deepStrictEqual(r, { rotulo: 'activity-polyline', desde: '2026-12-21T10:00:00.000Z' },
    'o RÓTULO tem de voltar: é ele que impede o sucesso de outra rota de limpar esta falha');

  const info = garmin.providerInfo();
  assert.strictEqual(info.personalApiFalha.desde, '2026-12-21T10:00:00.000Z');
  assert.match(info.personalApiFalha.erro, /^\[activity-polyline\]/);
  assert.strictEqual(info.personalApiFalha.causa, 'rota_ausente');
});

test('persistirProvedor NÃO apaga falha que este processo não exercitou', () => {
  /* O coração da #349: Map vazio + nenhum sucesso = "ainda não tentei". Gravar
     NULL aí apaga o diagnóstico de um problema que pode continuar de pé. */
  garmin._resetProvider();
  garmin.persistirProvedor(db);
  const row = db.prepare('SELECT personal_api_falha_desde d, personal_api_ultimo_erro e FROM garmin_sync_meta WHERE id = 1').get();
  assert.strictEqual(row.d, '2026-12-21T10:00:00.000Z', 'a falha do banco foi apagada pelo deploy — era o bug');
  assert.match(row.e, /activity-polyline/);
});

test('banco sem falha gravada hidrata para null, sem inventar nada', () => {
  garmin._resetProvider();
  db.prepare('UPDATE garmin_sync_meta SET personal_api_falha_desde=NULL, personal_api_ultimo_erro=NULL, personal_api_causa=NULL WHERE id=1').run();
  assert.strictEqual(garmin.hidratarFalhasPersonal(db), null);
  assert.strictEqual(garmin.providerInfo().personalApiFalha, null);
});

test('erro gravado sem rótulo não quebra a hidratação', () => {
  // Linha vinda de uma versão anterior ao formato `[rotulo] mensagem`.
  garmin._resetProvider();
  db.prepare("UPDATE garmin_sync_meta SET personal_api_falha_desde='2026-01-01T00:00:00.000Z', personal_api_ultimo_erro='erro antigo sem rotulo' WHERE id=1").run();
  const r = garmin.hidratarFalhasPersonal(db);
  assert.strictEqual(r.rotulo, 'desconhecido');
  assert.match(garmin.providerInfo().personalApiFalha.erro, /erro antigo sem rotulo/);
});

// ── #350 ──────────────────────────────────────────────────────────────

test('corpo que explode no meio vira falha de TRANSPORTE, não bug nosso', async () => {
  /* A consequência grave: sem `.indisponivel`, o `_comFallback` trata como bug
     de código e NÃO cai para o Python — justamente numa falha de rede. */
  personal._resetToken();
  global.fetch = async () => ({
    ok: true, status: 200,
    text: async () => { throw new TypeError('terminated'); },
  });
  await assert.rejects(() => personal.obterToken(), (e) => {
    assert.strictEqual(e.indisponivel, true, 'tem de vir marcado como indisponível');
    assert.strictEqual(e.causa, 'transporte');
    assert.match(e.message, /inalcançável/);
    return true;
  });
});

test('o corpo é lido DENTRO do try — a função não devolve mais o Response cru', () => {
  /* Guarda de desenho: se alguém voltar a devolver o `Response`, o corpo sai de
     novo do alcance do AbortController e o defeito reaparece sem falhar alto. */
  /* Tudo medido sobre o código SEM comentários — a primeira versão desta guarda
     fatiava a função do texto cru e tentava removê-la do texto já sem
     comentários, então o recorte não casava e ela se acusava sozinha. */
  const { semComentarios } = require('./sem-comentarios.js');
  const src = semComentarios(
    fs.readFileSync(path.join(__dirname, '..', 'server', 'services', 'garmin-personal.js'), 'utf8'));
  const ini = src.indexOf('async function _fetchComTimeout');
  const fim = src.indexOf('function _expDoJwt');
  const fn = src.slice(ini, fim);
  assert.match(fn, /const texto = await resp\.text\(\);/, 'o corpo tem de ser lido dentro do try');
  assert.match(fn, /return \{ ok: resp\.ok, status: resp\.status, texto \};/);
  // E nenhum chamador pode ter voltado a ler o corpo por fora.
  const fora = src.slice(0, ini) + src.slice(fim);
  assert.ok(!/await resp\.text\(\)/.test(fora),
    'um chamador voltou a ler o corpo fora do prazo do AbortController');
});

test('resposta normal continua funcionando — o caminho feliz não regrediu', async () => {
  personal._resetToken();
  const jwt = ['a', Buffer.from(JSON.stringify({ exp: Math.floor(Date.now() / 1000) + 3600 })).toString('base64url'), 'c'].join('.');
  global.fetch = async () => ({ ok: true, status: 200, text: async () => jwt });
  assert.strictEqual(await personal.obterToken(), jwt);
});
