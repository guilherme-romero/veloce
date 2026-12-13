'use strict';
// Utils.fmtDuracaoCurta (#188) — o formato único dos tooltips dos quatro
// gráficos de rosca de zona de FC.
//
// Carrega o js/utils.js REAL pelo server/utils/core-modules.js, que é o
// caminho que o backend já usa e o mesmo de tests/weather-rating.test.js.
//
// Por que este arquivo existe: a função promovida (`fmtZoneTime`, local em
// js/activities.js) arredondava o RESTO em vez do total e não propagava o
// carry, produzindo saídas impossíveis. Nenhuma aparecia em produção por
// sorte dos dados, não por desenho — exatamente o tipo de defeito que só um
// teste de borda encontra.
const test   = require('node:test');
const assert = require('node:assert');
const { Utils } = require('../server/utils/core-modules.js');

const f = Utils.fmtDuracaoCurta;

/* ── O carry: os três casos que a versão anterior errava ─────────────── */

test('carry: 59m30s ou mais vira 1h00, nunca "60min"', () => {
  // A versão anterior fazia Math.round((seg % 3600) / 60) com hh = 0, então
  // 3570 e 3599 saíam como "60min" — uma unidade que não existe.
  assert.equal(f(3570), '1h00');
  assert.equal(f(3599), '1h00');
});

test('carry: 1h59m59s vira 2h00, nunca "1h60"', () => {
  assert.equal(f(7199), '2h00');
  assert.equal(f(7170), '2h00');   // 1h59m30s
});

test('carry acumulado em valores grandes', () => {
  assert.equal(f(43199), '12h00'); // 11h59m59s
  assert.equal(f(86399), '24h00'); // 23h59m59s
});

/* ── Fração de minuto: zona pequena não pode desaparecer ─────────────── */

test('abaixo de 30 segundos mostra "<1min", não "0min"', () => {
  // Estes gráficos usam os SEGUNDOS reais justamente para que zona pequena
  // não suma por arredondamento (comentário em js/insights.js). "0min" no
  // tooltip desfaria esse cuidado.
  assert.equal(f(1),  '<1min');
  assert.equal(f(20), '<1min');
  assert.equal(f(29), '<1min');
});

test('zero é zero, e 30 segundos já arredonda para 1min', () => {
  assert.equal(f(0),  '0min');
  assert.equal(f(30), '1min');
  assert.equal(f(59), '1min');
});

/* ── Formato ──────────────────────────────────────────────────────────── */

test('minuto sempre com dois dígitos quando há hora', () => {
  assert.equal(f(3600), '1h00');   // não "1h0"
  assert.equal(f(3660), '1h01');   // não "1h1"
  assert.equal(f(3900), '1h05');
});

test('hora sem zero à esquerda, minuto sem "min" quando há hora', () => {
  assert.equal(f(23999), '6h40');
  assert.equal(f(43200), '12h00');
  assert.doesNotMatch(f(3600), /min/);
});

test('abaixo de uma hora usa só minutos, sem "0h"', () => {
  assert.equal(f(3420), '57min');
  assert.equal(f(60),   '1min');
  assert.doesNotMatch(f(3420), /h/);
});

/* ── Entrada inválida ─────────────────────────────────────────────────── */

test('null, undefined, NaN e negativo devolvem travessão', () => {
  // Mesma convenção de home.js, bikes.js e MShell.fmtDuracao.
  for (const v of [null, undefined, NaN, -1, -3600, 'abc', {}]) {
    assert.equal(f(v), '—', `entrada ${JSON.stringify(v)}`);
  }
});

test('string numérica é aceita (o Chart.js entrega number, mas não custa)', () => {
  assert.equal(f('3420'), '57min');
});

/* ── Invariante: pega a CLASSE do bug, não só os casos conhecidos ────── */

test('nenhuma saída impossível em 24h de segundos, minuto a minuto', () => {
  // Varre 0..86400 em passos de 7s (primo, então cobre todos os restos de 60)
  // e afirma que o formato nunca produz "h60"+, "60min" nem minuto de um
  // dígito. É isto que fecha a porta para o carry voltar por outra borda.
  const impossiveis = [];
  for (let s = 0; s <= 86400; s += 7) {
    const out = f(s);
    if (/h(6\d|[7-9]\d)/.test(out))        impossiveis.push([s, out, 'minuto >= 60 com hora']);
    else if (/^(6\d|[7-9]\d|\d{3,})min$/.test(out)) impossiveis.push([s, out, 'minutos >= 60 sem hora']);
    else if (/h\d$/.test(out))             impossiveis.push([s, out, 'minuto com um dígito']);
    else if (!/^(\d+h[0-5]\d|[1-5]?\dmin|<1min|0min)$/.test(out)) impossiveis.push([s, out, 'formato inesperado']);
  }
  assert.deepEqual(impossiveis, [], `saídas impossíveis: ${JSON.stringify(impossiveis.slice(0, 5))}`);
});

test('monotônico: mais segundos nunca formata para menos tempo', () => {
  // Converte de volta para minutos e confere que a sequência não regride —
  // um carry errado quebraria isso.
  const paraMin = (out) => {
    if (out === '0min' || out === '<1min') return 0;
    const h = out.match(/^(\d+)h([0-5]\d)$/);
    if (h) return Number(h[1]) * 60 + Number(h[2]);
    return Number(out.replace('min', ''));
  };
  let anterior = -1;
  for (let s = 0; s <= 86400; s += 13) {
    const atual = paraMin(f(s));
    assert.ok(atual >= anterior, `regrediu em ${s}s: ${f(s)} depois de ${anterior}min`);
    anterior = atual;
  }
});

/* ── Os valores reais de produção ────────────────────────────────────── */

test('os totais por zona medidos em produção saem legíveis', () => {
  // Janela de 90 dias, 24 atividades, da conta real. Antes, as centrais
  // apareciam como "717 min" e "720 min".
  const reais = [[6120, '1h42'], [23100, '6h25'], [43020, '11h57'], [43200, '12h00'], [16380, '4h33']];
  for (const [seg, esperado] of reais) assert.equal(f(seg), esperado, `${seg}s`);
});

/* ── Ninguém reimplementa a conta (v2.12.32) ──────────────────────────
   Em 01/12/2026 a varredura achou DUAS cópias vivas da formatação de
   duração: `MShell.fmtDuracao` (js/mobile/shell.js) e `fmtDuracao`
   (js/home.js). A do mobile tinha o MESMO carry quebrado que esta função
   corrigiu — 3599s saía "60MIN" e 7199s saía "1H60" no Início e nas
   Atividades do celular.

   Que a divergência era conhecida já estava escrito num comentário de
   js/mobile/insights-mobile.js, que escolhia o Utils de propósito. Ou seja:
   saber não bastou. Esta asserção é estática porque o defeito é de
   DUPLICAÇÃO, e duplicação não aparece testando a função certa. */

const fs   = require('node:fs');
const path = require('node:path');

test('as cópias de fmtDuracao delegam no canônico, sem refazer a conta', () => {
  const alvos = ['js/mobile/shell.js', 'js/home.js'];
  for (const rel of alvos) {
    const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
    const m = src.match(/function fmtDuracao\s*\([^)]*\)\s*\{([\s\S]*?)\n  \}/);
    assert.ok(m, `${rel}: função fmtDuracao não encontrada`);
    const corpo = m[1];
    assert.ok(/fmtDuracaoCurta/.test(corpo),
      `${rel}: fmtDuracao tem de delegar em Utils.fmtDuracaoCurta`);
    assert.ok(!/Math\.(round|floor)\s*\(/.test(corpo),
      `${rel}: fmtDuracao voltou a fazer a conta de minuto à mão — é a terceira cópia`);
  }
});

test('o invólucro maiúsculo do mobile preserva as bordas do canônico', () => {
  // MShell.fmtDuracao devolve Utils.fmtDuracaoCurta(s).toUpperCase(). O
  // maiúsculo vem da string e não do CSS (`.m-num` não tem text-transform),
  // então o invólucro é parte do contrato visual — e não pode comer o travessão.
  const up = (s) => { const t = f(s); return t === '—' ? t : t.toUpperCase(); };
  assert.equal(up(3599), '1H00');   // era "60MIN"
  assert.equal(up(7199), '2H00');   // era "1H60"
  assert.equal(up(20),   '<1MIN');  // era "0MIN"
  assert.equal(up(3420), '57MIN');
  assert.equal(up(null), '—',       'travessão não vira "—".toUpperCase() estranho');
  assert.equal(up(-5),   '—');
});

/* ═══════════════════════════════════════════════════════════════════════
   Utils.fmtZonaFC (#274) — o par "percentual · tempo" da legenda e do tooltip.

   Promovido pelo mesmo motivo que o fmtDuracaoCurta: a conta do percentual
   vivia DENTRO do callback de tooltip da rosca de zonas, e o pedido era mostrar
   o mesmo na legenda. Copiar a conta para o segundo lugar é como o app chegou a
   três cores de grade diferentes (BUG-099) — então ela saiu de lá.
═══════════════════════════════════════════════════════════════════════ */

const z = Utils.fmtZonaFC;

test('fmtZonaFC: o formato é "pct% · tempo", com o mesmo tempo do canônico', () => {
  assert.equal(z(15120, 44400), '34% · 4h12');
  assert.equal(z(44400, 44400), '100% · 12h20', 'zona única leva 100%');
  assert.equal(z(3420, 44400), '8% · 57min');
});

test('fmtZonaFC: sem total utilizável, devolve só o tempo — não inventa "0%"', () => {
  // Total 0 acontece de verdade: é o estado "sem dado de zona no período", que
  // o próprio gráfico trata antes (js/activities.js). Dividir por ele daria
  // Infinity/NaN, e exibir "0%" afirmaria uma proporção que não se mediu.
  assert.equal(z(100, 0), '2min');
  assert.equal(z(100, null), '2min');
  assert.equal(z(100, undefined), '2min');
  assert.equal(z(100, -1), '2min', 'total negativo é dado corrompido, não proporção');
});

test('fmtZonaFC: herda as bordas do fmtDuracaoCurta em vez de refazê-las', () => {
  assert.equal(z(0, 44400), '0% · 0min');
  assert.equal(z(30, 44400), '0% · 1min', 'zona de 30s existe e não pode sumir por arredondamento');
  assert.equal(z(null, 44400), '0% · —', 'tempo inválido continua travessão');
});

test('a rosca de zona FC do histórico DELEGA — não refaz a conta do percentual', () => {
  // Guarda da classe, não do caso: legenda e tooltip do mesmo gráfico têm de
  // sair da mesma função. Se alguém reintroduzir `/ total * 100` ali, isto cai.
  const fs = require('node:fs');
  const path = require('node:path');
  // Comentário zerado pelo helper compartilhado: o comentário que documenta
  // ESTA promoção, em cima do gráfico, cita `Utils.fmtZonaFC` e contaria como
  // terceira ocorrência. Mesmo falso-positivo que `charts-padrao` já tinha.
  const { semComentarios } = require('./sem-comentarios.js');
  const src = semComentarios(fs.readFileSync(path.join(__dirname, '..', 'js', 'activities.js'), 'utf8'));
  const ini = src.indexOf("const zoneCanvas = $('zoneDistChart')");
  assert.ok(ini > 0, 'o gráfico de zona mudou de nome — reavalie esta guarda');
  const bloco = src.slice(ini, src.indexOf('\n  }\n', ini));
  const ocorrencias = (bloco.match(/fmtZonaFC/g) || []).length;
  assert.equal(ocorrencias, 2, 'legenda e tooltip, as duas pela mesma função');
  assert.ok(!/\/\s*total\s*\)\s*\*\s*100/.test(bloco),
    'voltou a calcular o percentual à mão dentro do gráfico');
});
