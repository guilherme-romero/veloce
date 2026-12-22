'use strict';
/* Selo de ofensiva e a chama compartilhada (#304, #312, #318, #332).
 *
 * O risco original não era visual — era a métrica DOBRAR. O modelo que
 * originou a feature (treino_bike_docs/Melhorias/ofensiva_dias.txt) conta
 * DIAS; o projeto conta SEMANAS, em `Utils.calcTrainingStreak`, fonte única
 * de heatmap.js, home.js, home-mobile.js e do relatório mensal. Um selo com
 * contagem própria criaria dois números para o mesmo conceito na MESMA tela.
 *
 * Desde a #332 a chama vive em css/chama.css e é usada por DUAS telas (o
 * selo do Histórico desktop e o card de Sequência do Início mobile), o que
 * acrescenta um risco: os limiares das fases passam a existir em dois
 * lugares. O último teste trava que eles concordam.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ  = path.join(__dirname, '..');
const CSS   = fs.readFileSync(path.join(RAIZ, 'css', 'style.css'), 'utf8');
/* Comentários viram espaço do MESMO comprimento: os desta folha citam os
   seletores e as formas de propósito (`.hs-c1/2/3`, o aviso sobre o atalho
   `animation`), e uma varredura crua os conta como regra — eram 11 "camadas"
   onde há 3. Preservar o comprimento mantém posições calculadas válidas. */
const CHAMA = fs.readFileSync(path.join(RAIZ, 'css', 'chama.css'), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, (c) => ' '.repeat(c.length));
const HTML  = fs.readFileSync(path.join(RAIZ, 'index.html'), 'utf8');
const HEAT  = fs.readFileSync(path.join(RAIZ, 'js', 'heatmap.js'), 'utf8');
const HOME_MOB = fs.readFileSync(path.join(RAIZ, 'js', 'mobile', 'home-mobile.js'), 'utf8');

test('o selo NÃO calcula sequência própria — reusa o current do heatmap', () => {
  const corpo = HEAT.slice(HEAT.indexOf('function renderSelo'), HEAT.indexOf('function render()'));
  assert.ok(corpo.length > 50, 'renderSelo sumiu de js/heatmap.js');
  assert.doesNotMatch(corpo, /calcTrainingStreak|buildDayMap|new Date\(/,
    'o selo tem de receber a sequência pronta, não recalculá-la');
  assert.match(HEAT, /renderSelo\(current\)/, 'o selo precisa ler o mesmo `current` dos totais');
});

test('os limiares das 3 fases são 2, 4 e 5+, e as DUAS telas concordam', () => {
  const m = /const FASES = \[([\s\S]*?)\];/.exec(HEAT);
  assert.ok(m, 'a tabela de fases do desktop sumiu');
  const mins = [...m[1].matchAll(/min:\s*(\d+)/g)].map((x) => Number(x[1]));
  assert.deepEqual(mins, [5, 4, 2],
    'a tabela é percorrida com `find`, então tem de estar em ordem decrescente');

  /* O mobile tem a própria tradução semanas→fase (dívida consciente: é regra
     de APRESENTAÇÃO, e a sequência em si vem de Utils.calcTrainingStreak nas
     duas). Duas cópias só são toleráveis enquanto algo garante que batem. */
  const f = /function faseDaChama\(semanas\) \{([\s\S]*?)\}/.exec(HOME_MOB);
  assert.ok(f, 'faseDaChama sumiu do Início mobile');
  const minsMob = [...f[1].matchAll(/>=\s*(\d+)/g)].map((x) => Number(x[1]));
  assert.deepEqual(minsMob, mins, 'os limiares do mobile divergiram do desktop');
});

test('a chama mora numa folha PRÓPRIA, carregada pelas duas superfícies', () => {
  /* Duplicá-la seria garantir divergência: a forma levou seis releases de
     calibração, e a próxima mudança teria de ser feita duas vezes — com o
     modo de descoberta sendo alguém reparar que o celular tem outra chama. */
  assert.doesNotMatch(CSS, /hs-camada|hs-pulso/,
    'a chama voltou para style.css — ela é compartilhada, tem folha própria');
  const mobile = fs.readFileSync(path.join(RAIZ, 'mobile.html'), 'utf8');
  for (const [nome, fonte] of [['index.html', HTML], ['mobile.html', mobile]]) {
    assert.match(fonte, /css\/chama\.css\?v=/, `${nome} não carrega a folha da chama`);
  }
  assert.match(fs.readFileSync(path.join(RAIZ, 'service-worker.js'), 'utf8'),
    /'\.\/css\/chama\.css'/, 'css/chama.css precisa estar no SHELL — addAll é atômico');
});

test('TODA medida da chama deriva de --chama', () => {
  /* Antes eram oito valores soltos com um aviso em comentário dizendo "mexer
     numa só desalinha o conjunto". Com as proporções em `calc`, duas escalas
     (51px no desktop, 38px no mobile) saem de um número só, sem recalibrar. */
  /* Âncora de início de linha: sem ela o regex casa TODA regra terminada em
     `.hs-cN` — as de cor e as de defasagem inclusive —, e a varredura mede
     oito regras que não têm geometria nenhuma. */
  const regras = [...CHAMA.matchAll(/^\.hs-c[123] \{([^}]*)\}/gm)].map((m) => m[1]);
  assert.equal(regras.length, 3, 'as três camadas da chama sumiram');
  for (const corpo of regras) {
    const px = corpo.match(/(-?\d+(\.\d+)?)px/g) || [];
    assert.equal(px.length, 0, `medida em px fixo na chama: ${px.join(', ')} — tem de derivar de --chama`);
    assert.match(corpo, /var\(--chama\)/, 'a camada tem de derivar de --chama');
  }
  assert.match(CSS, /\.hist-streak \{[^}]*--chama:\s*\d+px/, 'o selo desktop precisa definir --chama');
  const MOBCSS = fs.readFileSync(path.join(RAIZ, 'css', 'mobile.css'), 'utf8');
  assert.match(MOBCSS, /\.m-kpi-chama-row \{[^}]*--chama:\s*\d+px/,
    'o card mobile precisa definir --chama');
  /* E encolhe por CONSULTA DE CONTÊINER: a largura do card não acompanha a do
     viewport (teto de 720px na faixa de 4 colunas, 560px acima de 1024px),
     então ela mede ~105px em 481px, 164px em 720px e volta a 124px em telas
     grandes. Media query acertaria o meio e erraria as duas pontas (#336). */
  assert.match(MOBCSS, /\.m-kpi-chama \{[^}]*container-type:\s*inline-size/,
    'o card precisa ser contêiner de consulta');
  assert.match(MOBCSS, /@container \(max-width: \d+px\) \{\s*\.m-kpi-chama-row \{[^}]*--chama/,
    'a chama tem de encolher pela largura do CARD, não do viewport');
  /* E no card mais estreito nem a chama menor cabe ao LADO do número: com
     dois dígitos o valor transbordava. Medido — 26px + o número de 2 dígitos
     não entra em 69px de conteúdo. */
  assert.match(MOBCSS, /@container \(max-width: \d+px\) \{\s*\.m-kpi-chama-row \{[^}]*flex-direction: column/,
    'o card mais estreito tem de empilhar a chama sobre o número');
});

test('a chama CRESCE: acende de dentro para fora', () => {
  /* A #304 acendia a camada EXTERNA primeiro e ia acrescentando miolo: a
     chama nascia no tamanho máximo e só mudava de recheio — o oposto de uma
     escada. Agora a fase 1 mostra só a menor, a 2 acrescenta a média, a 3 a
     maior. */
  const escondidas = /\.chama-host\[data-fase="0"\] \.hs-c2,[\s\S]*?\{ display: none; \}/.exec(CHAMA);
  assert.ok(escondidas, 'o bloco que decide quem acende sumiu');
  assert.match(escondidas[0], /\[data-fase="1"\] \.hs-c1/, 'a fase 1 esconde a MAIOR');
  assert.match(escondidas[0], /\[data-fase="1"\] \.hs-c2/, 'a fase 1 esconde a média');
  assert.match(escondidas[0], /\[data-fase="2"\] \.hs-c1/, 'a fase 2 esconde a MAIOR');
  assert.doesNotMatch(escondidas[0], /\[data-fase="[123]"\] \.hs-c3/,
    'a menor acende em TODAS as fases acesas — é o primeiro degrau');
  for (const c of ['hs-c1', 'hs-c2', 'hs-c3']) {
    assert.match(HTML, new RegExp(`class="hs-camada ${c}"`), `a camada ${c} sumiu do markup desktop`);
    assert.match(HOME_MOB, new RegExp(`hs-camada ${c}`), `a camada ${c} sumiu do card mobile`);
  }
});

test('o tamanho cresce com a fase', () => {
  const fator = (sel) => {
    const m = new RegExp(`\\.${sel} \\{[^}]*width:\\s*(?:calc\\(var\\(--chama\\) \\* ([\\d.]+)\\)|var\\(--chama\\))`).exec(CHAMA);
    assert.ok(m, `.${sel} sem largura derivada de --chama`);
    return m[1] ? Number(m[1]) : 1;
  };
  assert.ok(fator('hs-c3') < fator('hs-c2') && fator('hs-c2') < fator('hs-c1'),
    'menor → média → maior: se a ordem inverter, a escada anda para trás');
});

test('a cor acompanha o tamanho: menor dourada, maior vermelha', () => {
  /* As cores são as do arquivo-modelo e não mudaram; o que a #312 corrigiu
     foi QUAL camada acende. Como a menor é a primeira, o dourado é o estágio
     inicial e o vermelho o conquistado — sem inverter cor nenhuma. */
  const c3 = /\.chama-host:not\(\[data-fase="0"\]\) \.hs-c3 \{([^}]*)\}/.exec(CHAMA);
  const c1 = /\.chama-host\[data-fase="3"\] \.hs-c1 \{([^}]*)\}/.exec(CHAMA);
  assert.ok(c1 && c3, 'as camadas menor e maior sumiram');
  assert.match(c3[1], /#ffe600 0%, #ffae00 100%/, 'a MENOR (2 semanas) é dourada');
  assert.match(c1[1], /#ff5e00 0%, #d91e00 100%/, 'a MAIOR (5+ semanas) é vermelha');
});

test('a chama apagada fica CINZA e não some', () => {
  assert.match(CHAMA, /\.hs-camada \{[^}]*background:\s*var\(--border\)/,
    'a camada base precisa nascer cinza');
  assert.match(CHAMA, /\.chama-host:not\(\[data-fase="0"\]\) \.hs-c3/,
    'a cor de fogo só pode valer fora da fase 0');
  assert.doesNotMatch(CHAMA, /\.chama-host\[data-fase="0"\]\s*\{[^}]*display:\s*none/,
    'fase 0 não esconde a chama');
});

test('o display do selo desktop tem o par [hidden]', () => {
  assert.match(CSS, /\.hist-streak\[hidden\]\s*\{\s*display:\s*none/,
    'sem o par, o selo aparece antes de haver dado — [hidden] tem especificidade zero');
  assert.match(HTML, /id="hist-streak"[^>]*\bhidden\b/, 'o selo tem de nascer hidden');
});

test('as camadas pulsam DEFASADAS, e a defasagem sobrevive à especificidade', () => {
  /* A regra do pulso usa o ATALHO `animation`, que reescreve
     `animation-delay` para zero. Escrita com menos especificidade, a
     defasagem é descartada EM SILÊNCIO: as três camadas pulsam em bloco e a
     chama dá zoom em vez de tremular. Medido no navegador — as três escalas
     vinham idênticas no mesmo instante. */
  for (const [c, atraso] of [['hs-c2', '-0.5s'], ['hs-c3', '-1s']]) {
    const re = new RegExp(`\\.chama-host:not\\(\\[data-fase="0"\\]\\) \\.${c} \\{[^}]*animation-delay:\\s*${atraso}`);
    assert.match(CHAMA, re,
      `a defasagem de ${c} precisa repetir o :not([data-fase="0"]) para vencer o atalho`);
  }
});

test('a animação para em prefers-reduced-motion', () => {
  const blocos = [...CHAMA.matchAll(/@media \(prefers-reduced-motion: reduce\) \{([\s\S]*?)\n?\}/g)]
    .map((x) => x[1]);
  assert.ok(blocos.some((b) => /\.chama-host \.hs-camada \{ animation: none/.test(b)),
    'a chama pulsa em loop infinito — precisa desligar em reduced-motion');
  assert.match(CHAMA, /\.chama-host:not\(\[data-fase="0"\]\) \.hs-camada \{\s*animation: hs-pulso/,
    'chama apagada não pulsa');
});

test('o selo é informativo: sem handler de clique, com rótulo acessível', () => {
  assert.doesNotMatch(HEAT, /hist-streak[^\n]*addEventListener/, 'o selo não tem clique');
  assert.match(HEAT, /setAttribute\('aria-label'/, 'o selo precisa de rótulo acessível');
  assert.match(HEAT, /2 ou mais dias de treino/, 'o rótulo tem de explicar a regra da semana');
});
