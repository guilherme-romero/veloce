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
  '.activities-grid':       'm-act-last',        // última atividade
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

test('a barra normal é um tom médio e só o mês filtrado é sólido', () => {
  /* Mesma semântica do desktop (#324). Até a #330 era o contrário aqui —
     todas sólidas, as outras esmaecendo a 0.22 —, o que punha o estado comum
     no tom mais forte da tela sem significar nada. */
  const corpo = MOB.slice(MOB.indexOf('function renderVolume'), MOB.indexOf('function renderAll'));
  const m = /const corBarra\s*=\s*\(i\) =>([\s\S]*?);/.exec(corpo);
  assert.ok(m, 'o helper de cor da barra sumiu');
  assert.match(m[1], /destacado\(i\)[\s\S]*0\.95/, 'o mês filtrado tem de ser sólido');
  assert.match(m[1], /0\.5/, 'a barra normal é o tom médio, não o sólido');

  // E o guard que o desktop não tinha: `_month` vale a STRING 'all'.
  const d = /const destacado\s*=\s*\(i\) =>([^;]+);/.exec(corpo);
  assert.ok(d, 'o predicado de destaque sumiu');
  assert.match(d[1], /!== 'all'/,
    "sem o teste da string 'all', nenhum mês casa e o gráfico inteiro desbota (era a #308 no desktop)");
});

test('"última atividade" ignora o filtro nas DUAS telas (#334)', () => {
  /* O rótulo não diz período nenhum, então um card filtrado mostra uma
     pedalada de meses atrás chamando-a de "última" — sem nada na tela
     denunciando. O desktop já tirava o card da lista inteira; o mobile é que
     tinha divergido, lendo `forPeriodo()[0]`. */
  const corpo = MOB.slice(MOB.indexOf('function renderLast'), MOB.indexOf('function renderVolume'));
  assert.ok(corpo.length > 50, 'renderLast sumiu do mobile');
  assert.match(corpo, /const a = _all\[0\]/, 'o card mobile tem de ler a lista INTEIRA');
  assert.doesNotMatch(corpo, /forPeriodo\(\)/,
    'o filtro de período não pode decidir qual é a última atividade');
  assert.match(DESK, /const last = combined\[0\]/,
    'o desktop deixou de usar a lista inteira — a paridade quebrou do outro lado');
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
