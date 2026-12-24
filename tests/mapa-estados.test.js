'use strict';
/* Os três estados do mini-mapa (#299).
 *
 * Em 20/12/2026 o card "Última atividade" apareceu sem mapa nenhum. A causa
 * era uma rota morta da Garmin (#298), mas o que fez o problema durar foi a
 * TELA: `.last-activity-map.no-map { display: none }` apagava o quadro, e o
 * lote de detalhes devolvia `polyline: null` sem dizer por quê. Mapa ausente
 * por falta de GPS e mapa ausente por falha de busca eram pixel por pixel a
 * mesma coisa — e as duas eram invisíveis.
 *
 * js/activities.js é script de browser (IIFE sobre window) e o projeto não
 * tem runner de DOM; o que dá para travar sem simular a tela inteira é o
 * contrato declarativo — o CSS e os caminhos de decisão. É o mesmo recorte
 * que garmin-causa-falha.test.js usa para a tabela de causas.
 */
const test   = require('node:test');
const assert = require('node:assert');
const fs     = require('node:fs');
const path   = require('node:path');

const raiz = path.join(__dirname, '..');
const CSS  = fs.readFileSync(path.join(raiz, 'css', 'style.css'), 'utf8');
const JS   = fs.readFileSync(path.join(raiz, 'js', 'activities.js'), 'utf8');

test('o mapa ausente NÃO volta a ser display:none', () => {
  // A regressão que este arquivo existe para impedir.
  const bloco = CSS.match(/\.last-activity-map\.no-map\s*\{([^}]*)\}/);
  assert.ok(bloco, '.last-activity-map.no-map sumiu do CSS');
  assert.doesNotMatch(bloco[1], /display:\s*none/,
    'mapa que some sem deixar marca é o bug da #299');
});

test('os dois cards dizem "sem mapa" com a mesma frase', () => {
  for (const seletor of ['.last-activity-map.no-map', '.last5-map.no-map']) {
    const re = new RegExp(`${seletor.replace(/[.]/g, '\\.')}::before\\s*\\{[^}]*content:\\s*'sem mapa'`);
    assert.match(CSS, re, `${seletor} tem de anunciar "sem mapa"`);
  }
});

test('falha de busca é âmbar e NÃO reusa a classe de "sem mapa"', () => {
  // Juntas, o ::before de no-map apareceria ao lado do aviso.
  const bloco = CSS.match(/\.last-activity-map\.map-erro,\s*\n\.last5-map\.map-erro\s*\{([^}]*)\}/);
  assert.ok(bloco, 'falta a regra de .map-erro para os dois cards');
  assert.match(bloco[1], /color:\s*var\(--amber\)/,
    'âmbar é o vocabulário de degradação do projeto (rides.js, conn-aviso-provedor)');
  assert.doesNotMatch(CSS, /\.map-erro::before\s*\{[^}]*content/,
    'o ícone entra como elemento, não como codepoint do Font Awesome');
});

test('o aviso de falha leva ícone e texto próprios', () => {
  assert.match(JS, /AVISO_MAPA\s*=\s*'<span class="map-aviso"><i class="fa-solid fa-triangle-exclamation"><\/i>[^']*'/,
    'o aviso tem de ser um elemento com ícone, montado uma vez só');
});

test('renderLastActivity decide a falha ANTES de olhar a polyline', () => {
  /* A ordem importa: uma busca que falhou chega aqui com `polyline`
     indefinida, exatamente como uma atividade sem GPS. Se o teste de
     `act.polyline` vier primeiro, o estado âmbar nunca é alcançado e a tela
     volta a afirmar "sem mapa" sem ter medido. */
  const corpo = JS.match(/function renderLastActivity[\s\S]*?\n  \}/);
  assert.ok(corpo, 'renderLastActivity não encontrada');
  const iErro = corpo[0].indexOf('act.mapaErro');
  const iPoly = corpo[0].indexOf('!act.polyline');
  assert.ok(iErro > -1, 'renderLastActivity ignora o estado de falha');
  assert.ok(iErro < iPoly, 'o estado de falha tem de ser decidido antes do "sem mapa"');
});

test('falha de busca não entra no cache de sessão dos detalhes', () => {
  /* O cache vale a sessão inteira porque polyline de atividade passada não
     muda — verdade para um resultado, falso para um erro. Cachear a falha
     faria o id ser pulado pelo resto da sessão, e nem trocar de seção
     traria o mapa de volta. */
  /* Desde a #362 há DOIS erros transitórios: `fetch_failed` (a Garmin falhou) e
     `busy` (o conector estava tomado pelo sync e a Garmin nem foi consultada).
     Os dois têm de ir para o Set de falhas — tratar `busy` como dado gravaria
     "sem mapa" para uma atividade que tem rota, e a próxima abertura da tela nem
     tentaria de novo. */
  assert.match(JS, /it\.error === 'fetch_failed' \|\| it\.error === 'busy'/,
    'os dois erros transitórios vão para o Set de falhas, não para _detalhes');
  assert.match(JS, /_falhasDetalhes\.add\(String\(it\.id\)\)/);
});
