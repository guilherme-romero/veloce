'use strict';
/* Paridade entre o Histórico mobile e o desktop (#330, #334).
 *
 * As duas telas são implementações separadas — o mobile não reaproveita o
 * router nem o markup do desktop —, e é exatamente por isso que elas divergem
 * em silêncio. Já aconteceu com a regra de ano (resolvida pondo
 * `ActivityStats.filtrarPorPeriodo` no meio) e com a formatação de duração.
 *
 * Em vez de repetir aqui uma lista literal da ordem — que seria uma TERCEIRA
 * cópia, livre para envelhecer —, este teste DERIVA a ordem esperada dos
 * `order:` do CSS do desktop. Mudar a ordem lá e esquecer o mobile falha aqui.
 *
 * ⚠️ A paridade vale para ORDEM e DADOS, não para COR e OPACIDADE
 * (`docs/adr/0006-peso-visual-por-densidade.md`, verbete "peso visual" no
 * GLOSSARY.md). A paleta é uma só; o que é calibrado por tela é qual cor carrega
 * qual papel e com que intensidade, porque o peso visual de uma cor depende de
 * quantos elementos competem com ela naquele gráfico. Por isso os dois casos de
 * cor abaixo são SEPARADOS, um por tela: se você veio aqui para "consertar" a
 * divergência, leia o ADR antes — ela foi medida, não esquecida.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const RAIZ = path.join(__dirname, '..');
const CSS = fs.readFileSync(path.join(RAIZ, 'css', 'style.css'), 'utf8');
const MOB = fs.readFileSync(path.join(RAIZ, 'js', 'mobile', 'activities-mobile.js'), 'utf8');
const DESK = fs.readFileSync(path.join(RAIZ, 'js', 'activities.js'), 'utf8');

/* Equivalência entre os blocos do desktop e as âncoras do mobile. Os dois
   blocos sem par existem só no desktop, e a ausência é deliberada: o mobile
   não tem Volume de treino nem lista de atividades (ver o comentário em
   activities-mobile.js). */
const EQUIVALENTE = {
  '#heatmap-card':          'm-act-const',       // constância 90 dias
  /* `.activities-grid` do desktop abriga DOIS cards: a última atividade e o
     comparativo semanal. O mobile tem só o segundo — o card da última atividade
     saiu de lá na v2.12.127 (era redundante com as 5 pedaladas que a Home
     passou a listar), e o comparativo ficou no lugar dele. */
  '.activities-grid':       'm-act-week',        // esta semana vs. semana passada
  '#volume-training-card':  null,
  '#hist-year-filters':     'm-act-chips',
  '#hist-month-filters':    'm-act-chips-mes',
  '#hist-kpis':             'm-act-kpis',
  '.volume-card':           'm-act-volume',
  '#last5-card':            null,
};

/** Ordem do desktop, lida do CSS: [seletor, order] ascendente. */
function ordemDesktop() {
  const pares = [];
  for (const sel of Object.keys(EQUIVALENTE)) {
    const re = new RegExp(`#activities ${sel.replace(/[.#]/g, '\\$&')}\\s*\\{([^}]*)\\}`);
    const m = re.exec(CSS);
    assert.ok(m, `#activities ${sel} sumiu do CSS do desktop`);
    const o = /order:\s*(\d+)/.exec(m[1]);
    assert.ok(o, `#activities ${sel} sem order`);
    pares.push([sel, Number(o[1])]);
  }
  return pares.sort((a, b) => a[1] - b[1]);
}

test('o esqueleto mobile está na mesma ordem relativa do desktop', () => {
  const esperados = ordemDesktop().map(([sel]) => EQUIVALENTE[sel]).filter(Boolean);
  const corpo = MOB.slice(MOB.indexOf('function skeleton'), MOB.indexOf('function renderChips'));
  assert.ok(corpo.length > 100, 'skeleton() sumiu de activities-mobile.js');

  const posicoes = esperados.map((id) => {
    const i = corpo.indexOf(id);
    assert.ok(i > -1, `${id} sumiu do esqueleto mobile`);
    return [id, i];
  });
  for (let i = 1; i < posicoes.length; i++) {
    assert.ok(posicoes[i][1] > posicoes[i - 1][1],
      `${posicoes[i][0]} deveria vir DEPOIS de ${posicoes[i - 1][0]} — a ordem do mobile divergiu do desktop`);
  }
});

test('o seletor Treino IA | Histórico fica no topo', () => {
  // É navegação entre telas, não um painel: não entra na ordenação.
  const corpo = MOB.slice(MOB.indexOf('function skeleton'), MOB.indexOf('function renderChips'));
  assert.ok(corpo.indexOf('segmentAtividades') < corpo.indexOf('m-act-const'),
    'o seletor de tela tem de preceder os painéis');
});

test('mobile: a barra nasce sólida e só as NÃO escolhidas esmaecem', () => {
  /* ⚠️ Divergência DELIBERADA com o desktop, e inversão do que a #324 tinha
     decidido aqui (v2.12.127). A #324 pôs a barra normal em 0.5 para o realce
     ter de onde subir; o custo era o caso comum — sem mês escolhido as doze
     barras ficavam apagadas e o gráfico parecia desabilitado. Agora o realce é
     "as outras recuam" em vez de "uma sobe".

     Este teste existe para que a divergência seja AFIRMADA, não descoberta: se
     alguém "consertar" a paridade num dos lados, o outro caso abaixo falha. */
  const corpo = MOB.slice(MOB.indexOf('function renderVolume'), MOB.indexOf('function renderAll'));
  const m = /const corBarra\s*=\s*\(i\) =>([\s\S]*?);/.exec(corpo);
  assert.ok(m, 'o helper de cor da barra sumiu');
  assert.match(m[1], /!temDestaque \|\| destacado\(i\)[\s\S]*0\.95/,
    'sem mês escolhido TODAS as barras são sólidas');
  assert.match(m[1], /0\.3/, 'com mês escolhido, as outras recuam');
  assert.doesNotMatch(m[1], /0\.5/,
    'o tom médio da #324 saiu: ele era o estado comum, não o realce');

  // E o guard que o desktop não tinha: `_month` vale a STRING 'all'.
  const d = /const destacado\s*=\s*\(i\) =>([^;]+);/.exec(corpo);
  assert.ok(d, 'o predicado de destaque sumiu');
  assert.match(d[1], /!== 'all'/,
    "sem o teste da string 'all', nenhum mês casa e o gráfico inteiro desbota (era a #308 no desktop)");
});

test('desktop: segue na semântica da #324, tom médio como barra normal', () => {
  /* O outro lado da divergência acima. Mudar o desktop é uma decisão de
     produto, não arrumação de paridade — se for tomada, este caso cai junto. */
  const m = /const corBarra\s*=\s*\(i\) =>([^;]+);/.exec(DESK);
  assert.ok(m, 'o helper de cor da barra sumiu do desktop');
  assert.match(m[1], /destacado\(i\)\s*\?[\s\S]*0\.95[\s\S]*BASE_KM/,
    'no desktop o sólido continua sendo só o mês filtrado');
});

test('o comparativo semanal mobile ignora o filtro de período (#334)', () => {
  /* Mesma armadilha que derrubava o card da "última atividade", herdada pelo
     card que ocupou o lugar dele: o rótulo fala de SEMANA, não do período
     filtrado. Lendo `forPeriodo()`, escolher "2024 · março" deixaria o card
     dizendo "esta semana" sobre uma semana de dois anos atrás — e, como o
     rótulo não cita período nenhum, nada na tela denunciaria. */
  const corpo = MOB.slice(MOB.indexOf('function renderWeek'), MOB.indexOf('function renderVolume'));
  assert.ok(corpo.length > 50, 'renderWeek sumiu do mobile');
  assert.match(corpo, /weekBuckets\(_all\)/, 'o card tem de somar a lista INTEIRA');
  assert.doesNotMatch(corpo, /forPeriodo\(\)/,
    'o filtro de período não pode decidir o que é "esta semana"');
});

test('a soma semanal é UMA só, no core, consumida pelas duas telas', () => {
  /* O `bucketByWeek` era lógica pura morando em js/activities.js, sem teste —
     o mesmo caso de `weekDelta` e `filtrarPorPeriodo`, que já tinham divergido
     em silêncio nesta tela. Quando o mobile precisou da regra ela foi para o
     core em vez de ser copiada. */
  assert.match(DESK, /window\.ActivityStats\.weekBuckets\(/,
    'o desktop voltou a ter cópia própria da soma semanal');
  assert.doesNotMatch(DESK, /a\.calorias\s*\+=|calorias:\s*0,\s*count:\s*0/,
    'o corpo da soma reapareceu no desktop — são duas cópias de novo');
  const CORE = fs.readFileSync(path.join(RAIZ, 'js', 'core', 'activity-stats.js'), 'utf8');
  assert.match(CORE, /function weekBuckets/, 'weekBuckets sumiu do core');
  assert.match(CORE, /parseLocalDT\(x\.inicio \|\| x\.data\)/,
    'a data tem de sair de parseLocalDT — new Date() cru joga pedal de 23h30 para o dia seguinte (BUG-#88)');
});

test('o volume mensal mobile tem a linha de altimetria em magenta', () => {
  const corpo = MOB.slice(MOB.indexOf('function renderVolume'), MOB.indexOf('function renderAll'));
  const linha = /type: 'line',[\s\S]*?order: 1,/.exec(corpo);
  assert.ok(linha, 'a série de elevação sumiu do volume mensal mobile');
  assert.match(linha[0], /label: 'Elevação \(m\)'/, 'a série precisa do rótulo de elevação');
  assert.match(linha[0], /borderColor: window\.ChartBase\.cor\('magenta'\)/,
    'a linha é magenta — e sai do token, nunca de hex (BUG-099)');

  /* ⚠️ `pointRadius` no DATASET, não em `elements`: o `mChart` zera
     `elements.point.radius` para todos os gráficos mobile, e sem o override
     a linha aparece sem ponto nenhum — falha silenciosa, o gráfico só fica
     "liso". */
  assert.match(linha[0], /pointRadius:\s*[1-9]/,
    'sem pointRadius no dataset, o mChart zera o raio e a linha fica sem pontos');

  // Eixo próprio: km e metros têm ordens de grandeza diferentes.
  assert.match(linha[0], /yAxisID: 'yElev'/, 'a elevação precisa do eixo próprio');
  const eixo = /yElev: window\.ChartBase\.escalaMobile\(\{([\s\S]*?)\}\)/.exec(corpo);
  assert.ok(eixo, 'o eixo yElev sumiu');
  assert.match(eixo[1], /position: 'right'/, 'o eixo da elevação fica à direita');
  assert.match(eixo[1], /drawOnChartArea: false/,
    'sem isto a segunda grade desenha por cima da primeira');
});
