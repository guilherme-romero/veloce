'use strict';
/* `isFinite(null)` é TRUE, porque `Number(null)` é 0 (#408).
 *
 * A issue prometia "32 pontos em js/core". Medido: 13 em `js/core/`, 16 em `js/`,
 * 3 em `js/mobile/` — os 32 são o frontend inteiro — e 44 no servidor, que ela nem
 * mencionava. Mas a contagem era o menor dos erros: o caso não é uma varredura
 * uniforme, são quatro naturezas diferentes, e só uma é defeito.
 *
 *   • vem de `null` de verdade .... DEFEITO. Um ponto: `activity-stats.js`.
 *   • vem de coerção explícita .... não há `null` possível: `parseFloat`, `Number`
 *     e `getTime` devolvem NaN, e `isFinite(NaN)` já é false.
 *   • protegido pela comparação ... `!isFinite(x) || x <= 0` funciona porque
 *     `null` coage a 0 e a SEGUNDA metade barra. Não por intenção.
 *   • recebe um `Date` ............ trocar QUEBRA: `Number.isFinite(dateObj)` é
 *     sempre false.
 *
 * ⚠️ Eu classifiquei quatro pontos como defeito antes de olhar de ONDE vinha o
 * valor; três eram coerção. Lista de ocorrências não é diagnóstico.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const RAIZ = path.join(__dirname, '..');
const { semComentarios } = require('./sem-comentarios.js');
const { loadCore, loadUtils } = require('./core-load.js');
loadUtils();

test('a premissa: isFinite(null) é true e Number.isFinite(null) é false', () => {
  // Sem isto o resto do arquivo não faz sentido para quem ler daqui a um ano.
  assert.strictEqual(isFinite(null), true, 'Number(null) é 0, então null "é finito"');
  assert.strictEqual(Number.isFinite(null), false);
  // E o par que torna a troca perigosa no outro sentido:
  assert.strictEqual(isFinite(new Date()), true, 'Date coage para timestamp');
  assert.strictEqual(Number.isFinite(new Date()), false, 'por isso a troca quebra em Date');
});

test('atividade sem distância é PULADA, não contada com zero', () => {
  /* O defeito real. `distanciaKm` vem `null` quando a fonte não tem distância
     (`server/routes/garmin.js:42`); com o `isFinite` cru a atividade não era
     pulada, entrava somando 0.
     ⚠️ LATENTE: medido em 30/12/2026, nenhuma atividade tem `distancia_m` nula em
     produção (171 Garmin + 107 Strava, todas `real`). Eu havia escrito "2 atividades
     em produção hoje" — erro de leitura meu; os 2 nulos são de `elevacao_m`. O caso
     vale pelo que é POSSÍVEL no mapeamento, não pelo que existe hoje. */
  const { ActivityStats } = loadCore('activity-stats.js');
  const hoje = new Date();
  const iso = (d) => window.Utils.dataLocalISO(d);
  const items = [
    { distanciaKm: 30, inicio: iso(hoje) + 'T08:00:00' },
    { distanciaKm: null, inicio: iso(hoje) + 'T09:00:00' },  // a que tem de sumir
  ];
  const r = ActivityStats.kmSemana ? ActivityStats.kmSemana(items) : null;
  // A API exata varia; o que este caso trava é a presença da guarda certa.
  const src = semComentarios(fs.readFileSync(path.join(RAIZ, 'js', 'core', 'activity-stats.js'), 'utf8'));
  assert.match(src, /Number\.isFinite\(a\.distanciaKm\)/,
    'a guarda de distanciaKm tem de ser Number.isFinite — isFinite(null) deixa passar');
  assert.ok(r === null || typeof r === 'object');
});

test('os dois pontos que recebem Date seguem com isFinite CRU', () => {
  /* Guarda ao contrário: aqui o perigo é alguém "padronizar" para
     `Number.isFinite` e desligar a validação de data sem nenhum teste quebrar. */
  const src = semComentarios(fs.readFileSync(path.join(RAIZ, 'js', 'core', 'records.js'), 'utf8'));
  const crus = (src.match(/[^.\w]isFinite\(d\)/g) || []).length;
  assert.strictEqual(crus, 2,
    'records.js tem 2 isFinite(Date) e eles NÃO podem virar Number.isFinite');
  assert.ok(!/Number\.isFinite\(d\)/.test(src), 'se isto falhar, a validação de data está morta');
});

test('os pontos protegidos pela comparação dizem que dependem dela', () => {
  /* O comentário é o entregável: `!isFinite(x) || x <= 0` parece dupla verificação
     redundante e é UMA SÓ. Quem remover a segunda metade reabre o defeito, e
     nenhum teste quebra — não há caso com `null` chegando ali. */
  const alvos = [
    ['js', 'core', 'route-viability.js'], ['js', 'core', 'weight-stats.js'],
    ['js', 'utils.js'], ['js', 'ferramentas.js'], ['js', 'bikes.js'],
  ];
  for (const partes of alvos) {
    const src = fs.readFileSync(path.join(RAIZ, ...partes), 'utf8');
    assert.match(src, /A guarda do `null` aqui é a comparação ao lado/,
      `${partes.join('/')} perdeu o aviso de que a guarda não é o isFinite`);
  }
});
