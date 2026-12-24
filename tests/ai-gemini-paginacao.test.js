'use strict';
/* ListModels do Gemini pagina — e o código não paginava (#383, hipótese 2).
 *
 * Medido contra a API REAL em 23/12/2026: a chamada sem `pageSize` devolve 50
 * modelos e um `nextPageToken`, enquanto o catálogo tem 75.
 *
 * ⚠️ O impacto prático era ZERO, e isso também está medido: dos 25 modelos que
 * ficavam de fora, nenhum sobrevive aos filtros da função (`generateContent` +
 * `EXCLUDE_NAO_TEXTO`) — são todos de áudio ao vivo, transcrição e tradução.
 * Candidatos antes: 30. Depois: 30. Os mesmos 30.
 *
 * Em particular isto NÃO explica o episódio de 09/11/2026 (5 primeiras posições
 * do Gemini com modelos aposentados): aquilo era o `rabo` do
 * `candidatosParaProvider`, consertado na #290. A issue ligava os dois; a
 * medição separou. A correção fica como prevenção — o catálogo cresce, e um
 * corte silencioso na primeira página não falha alto.
 */
const test = require('node:test');
const assert = require('node:assert');

process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
const { _listarModelosGemini } = require('../server/services/ai-providers.js');

const fetchOriginal = global.fetch;
test.after(() => { global.fetch = fetchOriginal; });

/** Modelo de texto que passa pelos dois filtros da função. */
const texto = (n) => ({ name: `models/${n}`, supportedGenerationMethods: ['generateContent'] });

let urls = [];
function stub(paginas) {
  urls = [];
  let i = 0;
  global.fetch = async (url) => {
    urls.push(String(url));
    const p = paginas[Math.min(i++, paginas.length - 1)];
    return new Response(JSON.stringify(p), { status: 200, headers: { 'content-type': 'application/json' } });
  };
}

test('pede pageSize alto — sem ele a API corta em 50', async () => {
  stub([{ models: [texto('gemini-3.8-pro')] }]);
  await _listarModelosGemini('chave-falsa');
  assert.match(urls[0], /pageSize=1000/);
});

test('segue o nextPageToken até o catálogo acabar', async () => {
  stub([
    { models: [texto('gemini-a')], nextPageToken: 'tok-1' },
    { models: [texto('gemini-b')], nextPageToken: 'tok-2' },
    { models: [texto('gemini-c')] },
  ]);
  const r = await _listarModelosGemini('chave-falsa');
  assert.deepStrictEqual(r, ['gemini-a', 'gemini-b', 'gemini-c']);
  assert.strictEqual(urls.length, 3);
  assert.match(urls[1], /pageToken=tok-1/);
  assert.match(urls[2], /pageToken=tok-2/);
});

test('para na primeira página quando não há token — o caso de hoje', async () => {
  stub([{ models: [texto('gemini-3.8-pro'), texto('gemini-3.8-flash')] }]);
  const r = await _listarModelosGemini('chave-falsa');
  assert.deepStrictEqual(r, ['gemini-3.8-pro', 'gemini-3.8-flash']);
  assert.strictEqual(urls.length, 1, 'uma página basta: é o comportamento atual da API');
});

test('teto de páginas impede laço infinito dentro do orçamento', async () => {
  // Um `nextPageToken` que nunca acaba travaria a geração de treino inteira.
  stub([{ models: [texto('gemini-x')], nextPageToken: 'sempre' }]);
  await _listarModelosGemini('chave-falsa');
  assert.strictEqual(urls.length, 5, `o teto é 5 páginas, foram ${urls.length}`);
});

test('erro de status continua estourando com upstreamStatus', async () => {
  global.fetch = async () => new Response('{}', { status: 503 });
  await assert.rejects(() => _listarModelosGemini('chave-falsa'), (e) => {
    assert.strictEqual(e.upstreamStatus, 503);
    return true;
  });
});

test('os filtros de sempre continuam valendo nas páginas seguintes', async () => {
  /* Paginar sem filtrar traria modelo de áudio/embedding para a fila de texto —
     seria trocar um corte silencioso por lixo na cascata. */
  stub([
    { models: [texto('gemini-3.8-pro')], nextPageToken: 't' },
    { models: [
      texto('gemini-3.5-transcribe-live'),                       // cai no regex
      { name: 'models/embedding-001', supportedGenerationMethods: ['embedContent'] },
      texto('gemini-3.8-flash'),
    ] },
  ]);
  const r = await _listarModelosGemini('chave-falsa');
  assert.deepStrictEqual(r, ['gemini-3.8-pro', 'gemini-3.8-flash']);
});
