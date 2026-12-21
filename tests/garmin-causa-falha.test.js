'use strict';
/* A CAUSA da falha do provedor chega à tela (v2.12.39).
 *
 * Em 02/12/2026 a Personal API caiu em produção com **HTTP 504** e o card de
 * Conexões disse o que dizia para qualquer falha: *"Personal API indisponível
 * desde … — Se a chave expirou, gere outra no Garmin Developer Center."*
 *
 * A ação estava errada. 504 é o provedor fora; gerar chave nova não resolve
 * nada. E o backend **já classificava** a causa desde a #186
 * (`services/garmin-personal.js`: `auth`, `servidor`, `rate_limit`,
 * `transporte`, `token`) — ela só era descartada no caminho do banco.
 *
 * É a mesma família de superfície que mente já corrigida duas vezes nesta
 * rodada: o relógio do clima (#204) e os recordes congelados (#194). O padrão
 * do projeto é que a tela AFIRME, nunca suponha.
 *
 * Este arquivo cobre as duas pontas do caminho novo: a classificação vira
 * coluna no banco e a coluna vira frase certa na tela.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const { buildTestApp, cleanup } = require('./app-harness.js');

let h, cookie;
test.before(() => { h = buildTestApp(); cookie = h.authCookie(); });
test.after(() => cleanup(h));

const status = async () => (await h.app.inject({
  method: 'GET', url: '/api/garmin/status', headers: { cookie },
})).json();

/* Escreve na meta o que o `persistirProvedor` escreveria.
   ⚠️ UPSERT, não UPDATE: num banco de teste novo a linha 1 NÃO existe, porque
   ela nasce no primeiro sync bem-sucedido. Foi assim que este teste encontrou
   o mesmo defeito no `persistirProvedor` real — ele usava UPDATE e perdia o
   registro em silêncio num banco virgem. */
function semearFalha({ causa, erro, desde = '2026-12-02T23:00:11.471Z', provedor = 'python' }) {
  h.app.db.prepare(`INSERT INTO garmin_sync_meta
      (id, ultimo_provedor, personal_api_falha_desde, personal_api_ultimo_erro, personal_api_causa)
    VALUES (1, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      ultimo_provedor=excluded.ultimo_provedor,
      personal_api_falha_desde=excluded.personal_api_falha_desde,
      personal_api_ultimo_erro=excluded.personal_api_ultimo_erro,
      personal_api_causa=excluded.personal_api_causa`).run(provedor, desde, erro, causa);
}

test('a migração criou a coluna da causa (idempotente, em db/init.js)', () => {
  // ⚠️ A migração vai no array de `server/db/init.js`, NUNCA em
  // schema-training.sql, que roda antes — é a lição da #137.
  const cols = h.app.db.prepare('PRAGMA table_info(garmin_sync_meta)').all().map((c) => c.name);
  assert.ok(cols.includes('personal_api_causa'), `colunas: ${cols.join(', ')}`);
});

test('persistirProvedor registra a falha num banco VIRGEM (upsert, não UPDATE)', () => {
  // O cenário que o UPDATE perdia em silêncio: instalação nova cuja PRIMEIRA
  // tentativa de sync já encontra a Personal API fora. A linha 1 só nasce no
  // primeiro sync BEM-SUCEDIDO, então não havia o que atualizar — e o aviso de
  // provedor degradado nunca aparecia, que é o oposto do propósito da #186.
  // Mesma correção que o marcarExtrasSync já tinha (#194).
  const garmin = require(require('node:path').join(__dirname, '..', 'server', 'services', 'garmin.js'));
  h.app.db.prepare('DELETE FROM garmin_sync_meta WHERE id = 1').run();
  assert.equal(h.app.db.prepare('SELECT COUNT(*) AS n FROM garmin_sync_meta').get().n, 0,
    'banco virgem para o teste');
  garmin.persistirProvedor(h.app.db);
  const linha = h.app.db.prepare('SELECT * FROM garmin_sync_meta WHERE id = 1').get();
  assert.ok(linha, 'a linha foi CRIADA pelo upsert — com UPDATE isto era undefined');
});

test('/api/garmin/status expõe a causa junto do "desde quando"', async () => {
  semearFalha({ causa: 'servidor', erro: 'Personal API indisponível (HTTP 504)' });
  const st = await status();
  assert.equal(st.personalApiCausa, 'servidor');
  assert.equal(st.personalApiFalhaDesde, '2026-12-02T23:00:11.471Z',
    'a idade fica — é ela que separa transitório de permanente');
  assert.match(st.personalApiUltimoErro, /504/);
});

test('sem falha registrada, a causa vem nula — silêncio = saudável', async () => {
  h.app.db.prepare(`UPDATE garmin_sync_meta SET personal_api_falha_desde = NULL,
    personal_api_ultimo_erro = NULL, personal_api_causa = NULL WHERE id = 1`).run();
  const st = await status();
  assert.equal(st.personalApiCausa, null);
  assert.equal(st.personalApiFalhaDesde, null);
});

/* ── A tela: cada causa produz a sua frase, e a AÇÃO muda ────────────── */

// js/garmin.js é script de browser (IIFE que lê window). Carregar só para
// alcançar o avisoProvedor custaria um DOM inteiro; a tabela de textos é o que
// importa fixar, e ela é declarativa — então o teste a lê do FONTE e confere
// o contrato, em vez de simular a tela.
const FONTE = require('node:fs').readFileSync(
  path.join(__dirname, '..', 'js', 'garmin.js'), 'utf8');

function textoDaCausa(causa) {
  const bloco = FONTE.match(/const CAUSA_TEXTO = \{([\s\S]*?)\n  \};/);
  assert.ok(bloco, 'CAUSA_TEXTO não encontrada em js/garmin.js');
  const linha = bloco[1].split('\n').find((l) => new RegExp(`^\\s*${causa}:`).test(l));
  return linha || '';
}

test('as seis causas que o backend classifica têm texto próprio na tela', () => {
  // Se o backend ganhar uma causa nova e a tela não, ela cai no padrão e a
  // mensagem volta a ser genérica — este teste é o que avisa.
  //
  // `rota_ausente` entrou na #298: a Garmin parou de expor o detalhe da
  // atividade (404 em toda atividade) e o único sintoma era o mapa sumir.
  for (const causa of ['auth', 'servidor', 'transporte', 'rate_limit', 'token', 'rota_ausente']) {
    assert.ok(textoDaCausa(causa), `falta texto para a causa "${causa}"`);
  }
});

test('só a causa "auth" manda o usuário fazer algo', () => {
  // O erro de 02/12: um 504 mandando gerar chave nova. A ação só existe quando
  // a chave é o problema.
  assert.match(textoDaCausa('auth'), /gere outra/i,
    'auth é a única em que há ação do usuário');
  for (const causa of ['servidor', 'transporte']) {
    assert.ok(/Nada a fazer/i.test(textoDaCausa(causa)),
      `"${causa}" não pode pedir ação — é do lado da Garmin`);
    assert.ok(!/gere outra/i.test(textoDaCausa(causa)),
      `"${causa}" NÃO pode sugerir gerar chave (foi o erro de 02/12/2026)`);
  }
});

test('a frase antiga, com o palpite "se a chave expirou", não sai mais na tela', () => {
  // ⚠️ A asserção olha o CORPO da função, não o arquivo: o comentário que
  // explica a história cita a frase antiga de propósito, e grepar o arquivo
  // inteiro reprovava o próprio registro do motivo.
  const fn = FONTE.match(/function avisoProvedor\(status\) \{([\s\S]*?)\n  \}/);
  assert.ok(fn, 'avisoProvedor não encontrada');
  assert.ok(!/Se a chave expirou/i.test(fn[1]),
    'o palpite condicional foi substituído por afirmação por causa');
  const tabela = FONTE.match(/const CAUSA_TEXTO = \{([\s\S]*?)\n  \};/);
  assert.ok(!/Se a chave/i.test(tabela[1]), 'nem na tabela de textos');
});

test('o aviso continua saindo só quando há falha E chave configurada', () => {
  // A filosofia do avisoProvedor (#186): aviso que aparece sempre ninguém lê.
  const fn = FONTE.match(/function avisoProvedor\(status\) \{([\s\S]*?)\n  \}/);
  assert.ok(fn, 'avisoProvedor não encontrada');
  assert.match(fn[1], /!status\.personalApiConfigured \|\| !status\.personalApiFalhaDesde/,
    'a guarda de saída precoce tem de continuar lá');
});

test('as causas que o backend pode emitir são exatamente as cinco cobertas', () => {
  // Fonte da verdade do outro lado: garmin-personal.js. Se alguém acrescentar
  // uma causa lá, este teste falha aqui — é a paridade que impede a tela de
  // ficar para trás.
  const personal = require('node:fs').readFileSync(
    path.join(__dirname, '..', 'server', 'services', 'garmin-personal.js'), 'utf8');
  const emitidas = new Set([...personal.matchAll(/erroIndisponivel\([^,]+,\s*'([a-z_]+)'\)/g)]
    .map((m) => m[1]));
  emitidas.delete('nao_configurado');   // sem chave: o aviso nem aparece
  const cobertas = new Set(['auth', 'servidor', 'transporte', 'rate_limit', 'token']);
  for (const c of emitidas) {
    assert.ok(cobertas.has(c), `garmin-personal.js emite "${c}" e a tela não cobre`);
  }
});
