'use strict';
/* Storage.ensure — carrega só o que ainda não foi carregado (#216).
 *
 * O boot do desktop chamava `Storage.loadAll()` e trazia as CINCO coleções,
 * enquanto a tela que abre lê duas. Tirar `weights` e `routes` do caminho
 * crítico só é seguro se as seções que as leem tiverem como pedi-las sem
 * custo quando já estão em memória — senão a escolha é entre requisição
 * redundante a cada entrada e lista vazia em silêncio. A #215 já tinha
 * mostrado essa armadilha em escala pequena.
 *
 * O caso que mais importa aqui é o da coleção LEGITIMAMENTE VAZIA: se a marca
 * fosse "o cache está vazio", um usuário sem pesagens refaria a busca a cada
 * entrada em Perfil, para sempre, sem nunca mostrar nada diferente.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

function carregarStorage(respostas) {
  const chamadas = [];
  global.window = {
    Api: {
      get: async (p) => {
        chamadas.push(p);
        const r = respostas[p];
        if (r instanceof Error) throw r;
        return typeof r === 'function' ? r() : r;
      },
      put: async () => ({}), post: async () => ({}), del: async () => ({}),
    },
  };
  const abs = path.join(__dirname, '..', 'js', 'storage.js');
  delete require.cache[require.resolve(abs)];
  require(abs);
  return { Storage: global.window.Storage, chamadas };
}

const OK = {
  '/profile': { nome: 'Val' },
  '/weights': [{ id: 'w1', data: '2026-11-01', peso: 80, tipo: 'atual' }],
  '/rides': [],
  '/training-log': [],
  '/routes': [],
};

test('ensure busca na primeira vez e NÃO busca na segunda', async () => {
  const { Storage, chamadas } = carregarStorage(OK);
  await Storage.ensure(['weights']);
  assert.deepEqual(chamadas, ['/weights']);
  await Storage.ensure(['weights']);
  assert.deepEqual(chamadas, ['/weights'], 'segunda chamada não vai à rede');
  assert.equal(Storage.getWeights().length, 1, 'e o dado está em memória');
});

test('ensure pede só o que falta de uma lista mista', async () => {
  const { Storage, chamadas } = carregarStorage(OK);
  await Storage.load(['profile']);
  chamadas.length = 0;
  await Storage.ensure(['profile', 'weights', 'routes']);
  assert.deepEqual(chamadas.sort(), ['/routes', '/weights'], 'profile já estava carregado');
});

test('coleção legitimamente VAZIA conta como carregada', async () => {
  // O ponto da marca em vez de "cache vazio": usuário sem rotas não pode
  // refazer a busca a cada entrada na seção.
  const { Storage, chamadas } = carregarStorage({ ...OK, '/routes': [] });
  await Storage.ensure(['routes']);
  assert.equal(Storage.getRoutes().length, 0);
  await Storage.ensure(['routes']);
  assert.deepEqual(chamadas, ['/routes'], 'não repetiu por estar vazia');
});

test('coleção que FALHOU não é marcada — a próxima tentativa refaz', async () => {
  // Se a falha marcasse como carregada, uma queda de rede no boot deixaria a
  // tela vazia para o resto da sessão, sem nova tentativa.
  const erro = new Error('rede fora');
  const { Storage, chamadas } = carregarStorage({ ...OK, '/weights': erro });
  await Storage.ensure(['weights']);
  assert.deepEqual(chamadas, ['/weights']);
  assert.ok((window.LOAD_ERRORS || []).some((f) => f.label === 'weights'), 'a falha é registrada');
  await Storage.ensure(['weights']);
  assert.equal(chamadas.length, 2, 'tentou de novo');
});

test('load direto também marca — ensure depois dele não repete', async () => {
  const { Storage, chamadas } = carregarStorage(OK);
  await Storage.load(['weights', 'rides']);
  chamadas.length = 0;
  await Storage.ensure(['weights', 'rides']);
  assert.deepEqual(chamadas, [], 'o boot que usa load() já satisfaz o ensure das seções');
});

test('resetCarregadas força a próxima busca — é o gancho pós-sync', async () => {
  const { Storage, chamadas } = carregarStorage(OK);
  await Storage.ensure(['weights']);
  Storage.resetCarregadas(['weights']);
  await Storage.ensure(['weights']);
  assert.equal(chamadas.length, 2);
  // Sem argumento, limpa tudo.
  await Storage.ensure(['rides']);
  const n = chamadas.length;
  Storage.resetCarregadas();
  await Storage.ensure(['rides']);
  assert.equal(chamadas.length, n + 1);
});

test('nome de coleção desconhecido não vira requisição', async () => {
  const { Storage, chamadas } = carregarStorage(OK);
  await Storage.ensure(['nao-existe']);
  assert.deepEqual(chamadas, []);
});
