'use strict';
// Testes unitários de js/core/weight-stats.js (Issue #72 item 2) — consolidação
// diária e análise de peso (regressão linear + previsão da meta). Lógica pura.
const test = require('node:test');
const assert = require('node:assert');
const { loadCore, loadUtils } = require('./core-load.js');
// `weightAnalysis` usa `Utils.dataLocalISO` nos cortes de 180/90 dias desde a
// #410 — sem o shim, o módulo lança em vez de calcular.
loadUtils();

const { WeightStats } = loadCore('weight-stats.js');
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;
const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

test("dailyWeights: só 'atual', média por dia, ordem cronológica", () => {
  const r = WeightStats.dailyWeights([
    { data: '2026-01-02', peso: 79, tipo: 'atual' },
    { data: '2026-01-01', peso: 80, tipo: 'atual' },
    { data: '2026-01-01', peso: 82, tipo: 'atual' }, // mesmo dia → média
    { data: '2026-01-03', peso: 70, tipo: 'meta' },   // tipo meta → ignorado
  ]);
  assert.deepEqual(r, [
    { data: '2026-01-01', peso: 81 }, // (80+82)/2
    { data: '2026-01-02', peso: 79 },
  ]);
});

test('weightAnalysis: sem base → ok:false (poucos dados ou sem meta)', () => {
  assert.deepEqual(WeightStats.weightAnalysis({ pesoMeta: 70 }, [{ data: '2026-01-01', peso: 80, tipo: 'atual' }]), { ok: false });
  assert.deepEqual(WeightStats.weightAnalysis({}, [
    { data: '2026-01-01', peso: 80, tipo: 'atual' },
    { data: '2026-01-02', peso: 79, tipo: 'atual' },
  ]), { ok: false });
});

test('weightAnalysis: perda linear → slope, taxa e direção corretos + previsão', () => {
  const weights = [
    { data: daysAgo(60), peso: 80, tipo: 'atual' },
    { data: daysAgo(40), peso: 78, tipo: 'atual' },
    { data: daysAgo(20), peso: 76, tipo: 'atual' },
    { data: daysAgo(0), peso: 74, tipo: 'atual' },
  ];
  const r = WeightStats.weightAnalysis({ pesoMeta: 70 }, weights);
  assert.equal(r.ok, true);
  assert.ok(near(r.slope, -0.1, 1e-9), `slope ${r.slope}`); // -2 kg / 20 dias
  assert.equal(r.taxaKgSem, -0.7); // slope × 7
  assert.equal(r.objetivoGanho, false); // meta 70 < peso inicial 80 → perda
  assert.equal(r.taxaPositiva, true);   // perder (taxa < 0) é "bom" no objetivo de perda
  assert.equal(r.metaAtingida, false);
  assert.equal(r.pesoAtual, 74);
  assert.equal(r.semanas, '6'); // 4 kg / 0.1 kg-dia = 40 dias → ceil(40/7)
  assert.notEqual(r.previsao, '—');
});

test('weightAnalysis: meta de perda já atingida', () => {
  const weights = [
    { data: daysAgo(40), peso: 80, tipo: 'atual' },
    { data: daysAgo(20), peso: 77, tipo: 'atual' },
    { data: daysAgo(0), peso: 75, tipo: 'atual' },
  ];
  const r = WeightStats.weightAnalysis({ pesoMeta: 78 }, weights); // já abaixo de 78
  assert.equal(r.ok, true);
  assert.equal(r.objetivoGanho, false);
  assert.equal(r.metaAtingida, true);
  assert.equal(r.previsao, 'Meta atingida!');
});

test('weightAnalysis: objetivo de ganho inverte a semântica da direção', () => {
  const weights = [
    { data: daysAgo(40), peso: 70, tipo: 'atual' },
    { data: daysAgo(20), peso: 72, tipo: 'atual' },
    { data: daysAgo(0), peso: 74, tipo: 'atual' },
  ];
  const r = WeightStats.weightAnalysis({ pesoMeta: 80 }, weights); // meta acima → ganho
  assert.equal(r.objetivoGanho, true);
  assert.ok(r.slope > 0);
  assert.equal(r.taxaPositiva, true); // ganhar (taxa > 0) é "bom" no objetivo de ganho
  assert.equal(r.metaAtingida, false);
});

/* ── #92: aderência + cenário potencial ──────────────────────────────── */

test('adherence: razão realizado/planejado na janela (null sem plano)', () => {
  assert.equal(WeightStats.adherence(0, 300, 4), null);       // sem plano → null
  assert.equal(WeightStats.adherence(null, 300, 4), null);
  assert.ok(near(WeightStats.adherence(100, 200, 4), 0.5));   // 200 / (100×4)
  assert.ok(near(WeightStats.adherence(100, 400, 4), 1.0));
  assert.ok(near(WeightStats.adherence(60, 120, 2), 1.0));    // janela custom
});

// Base reutilizada: perda em ritmo que progride rumo à meta.
function basePerda() {
  return WeightStats.weightAnalysis({ pesoMeta: 70 }, [
    { data: daysAgo(60), peso: 80, tipo: 'atual' },
    { data: daysAgo(40), peso: 78, tipo: 'atual' },
    { data: daysAgo(20), peso: 76, tipo: 'atual' },
    { data: daysAgo(0),  peso: 74, tipo: 'atual' },
  ]);
}

test('metaScenario: sem aderência (sem plano) → não mostra', () => {
  const s = WeightStats.metaScenario(basePerda(), { aderencia: null });
  assert.equal(s.mostra, false);
  assert.equal(s.motivo, 'sem-plano');
});

test('metaScenario: aderência 0 e sentido errado → guarda-corpos', () => {
  assert.equal(WeightStats.metaScenario(basePerda(), { aderencia: 0 }).motivo, 'sem-treino');
  // ganho quando a meta é perder → sentido errado
  const baseSentidoErrado = WeightStats.weightAnalysis({ pesoMeta: 70 }, [
    { data: daysAgo(40), peso: 74, tipo: 'atual' },
    { data: daysAgo(20), peso: 76, tipo: 'atual' },
    { data: daysAgo(0),  peso: 78, tipo: 'atual' },
  ]);
  assert.equal(WeightStats.metaScenario(baseSentidoErrado, { aderencia: 0.5 }).motivo, 'sentido-errado');
});

test('metaScenario: aderência ≥ 100% → já cumpre, sem potencial', () => {
  assert.equal(WeightStats.metaScenario(basePerda(), { aderencia: 1 }).motivo, 'ja-cumpre');
  assert.equal(WeightStats.metaScenario(basePerda(), { aderencia: 1.3 }).motivo, 'ja-cumpre');
});

test('metaScenario: aderência parcial → potencial mais rápido que o real, capado a 1%/sem', () => {
  const base = basePerda();
  const s = WeightStats.metaScenario(base, { aderencia: 0.5, pesoCorporal: base.pesoAtual });
  assert.equal(s.mostra, true);
  // ritmo potencial > ritmo real (escala por 1/0.5 = 2×) → menos dias que o real
  assert.ok(s.diasNec < base.diasNec, `pot ${s.diasNec} < real ${base.diasNec}`);
  // cap fisiológico: nunca passa de 1%/semana do peso → kg/dia
  const capKgDia = (base.pesoAtual * 0.01) / 7;
  assert.ok(s.slopeAlvoPot <= capKgDia + 1e-9, `slope ${s.slopeAlvoPot} <= cap ${capKgDia}`);
  assert.notEqual(s.previsao, undefined);
});

/* ── #292: redutores e display da aderência ao plano ─────────────────────
   Saíram de js/app.js (gatherAdherence) e js/mobile/profile-mobile.js, onde
   estavam COPIADOS, quando a seção Desempenho ia virar a 3ª e a 4ª cópia.
   Antes disso a conta estava presa a arquivos de página e não tinha teste —
   a mesma lição do weekDelta. */

const PLANO = { dias: [
  { dia: 'segunda', descanso: true,  duracaoMin: 0 },
  { dia: 'terca',   descanso: false, duracaoMin: 60 },
  { dia: 'quarta',  descanso: true,  duracaoMin: 0 },
  { dia: 'quinta',  descanso: false, duracaoMin: 60 },
  { dia: 'sexta',   descanso: false, duracaoMin: 60 },
  { dia: 'sabado',  descanso: false, duracaoMin: 60 },
  { dia: 'domingo', descanso: false, duracaoMin: 60 },
] };

test('plannedWeeklyMin: soma só os dias de treino', () => {
  assert.equal(WeightStats.plannedWeeklyMin(PLANO), 300);
  assert.equal(WeightStats.plannedWeeklyMin({ dias: [] }), 0);
  assert.equal(WeightStats.plannedWeeklyMin(null), 0, 'sem plano não lança');
  assert.equal(WeightStats.plannedWeeklyMin({}), 0);
});

test('plannedWeeklyMin: duracaoMin ausente ou suja não contamina a soma', () => {
  const sujo = { dias: [
    { descanso: false, duracaoMin: 60 },
    { descanso: false },                       // sem o campo
    { descanso: false, duracaoMin: 'abc' },    // texto
    { descanso: false, duracaoMin: null },
  ] };
  assert.equal(WeightStats.plannedWeeklyMin(sujo), 60);
});

test('realizedMin: converte segundos em minutos e tolera lista vazia', () => {
  assert.equal(WeightStats.realizedMin([{ tempoMovS: 3600 }, { tempoMovS: 1800 }]), 90);
  assert.equal(WeightStats.realizedMin([]), 0);
  assert.equal(WeightStats.realizedMin(null), 0);
  assert.equal(WeightStats.realizedMin([{}, { tempoMovS: null }]), 0, 'campo ausente conta zero');
});

test('adherenceDisplay: sem plano ativo devolve ok:false', () => {
  assert.equal(WeightStats.adherenceDisplay(null, [{ tempoMovS: 3600 }]).ok, false);
  assert.equal(WeightStats.adherenceDisplay({ dias: [] }, []).ok, false,
    'plano que não prescreve treino nenhum não dá denominador');
});

test('adherenceDisplay: 50% do planejado em 4 semanas', () => {
  // 300 min/semana × 4 = 1200 planejados; 600 realizados.
  const items = Array.from({ length: 10 }, () => ({ tempoMovS: 3600 }));
  const d = WeightStats.adherenceDisplay(PLANO, items, 4);
  assert.equal(d.ok, true);
  assert.equal(d.planejado, 1200);
  assert.equal(d.realizado, 600);
  assert.equal(d.pct, 50);
  assert.equal(d.pctAnel, 50, 'abaixo de 100 o anel acompanha o número');
  assert.equal(d.sessoes, 10);
});

test('⚠️ acima de 100%: o ANEL grampeia e o NÚMERO continua verdadeiro', () => {
  // É o caso real: medido em produção, semanas de 129% e 125%. O
  // conic-gradient não representa nada acima de 100% — ele só enche —, então
  // o anel cheio diria "cumpriu em cheio" onde o caso é "fez 30% a mais, em
  // outro formato". O texto é quem carrega a verdade.
  const items = Array.from({ length: 16 }, () => ({ tempoMovS: 5400 })); // 24 h
  const d = WeightStats.adherenceDisplay(PLANO, items, 4);
  assert.equal(d.planejado, 1200);
  assert.equal(d.realizado, 1440);
  assert.equal(d.pct, 120);
  assert.equal(d.pctAnel, 100, 'o anel grampeia');
  assert.match(d.texto, /1440 de 1200 min/);
});

test('adherenceDisplay: a JANELA entra na frase, não no rótulo de cada tela', () => {
  // Os dois anéis vizinhos hoje leem a MESMA janela (JANELA_ADERENCIA), mas a
  // frase continua declarando o período: o rótulo é markup duplicado entre
  // desktop e mobile, e dito só lá as duas telas divergiriam.
  const d = WeightStats.adherenceDisplay(PLANO, [{ tempoMovS: 3600 }], 4);
  assert.match(d.texto, /^4 semanas: /);
  const d2 = WeightStats.adherenceDisplay(PLANO, [{ tempoMovS: 3600 }], 2);
  assert.match(d2.texto, /^2 semanas: /);
  assert.equal(d2.planejado, 600, 'a janela também muda o denominador');
});

test('adherenceDisplay: singular de sessão', () => {
  const d = WeightStats.adherenceDisplay(PLANO, [{ tempoMovS: 3600 }], 4);
  assert.match(d.texto, /em 1 sessão\.$/);
  const d2 = WeightStats.adherenceDisplay(PLANO, [{ tempoMovS: 3600 }, { tempoMovS: 60 }], 4);
  assert.match(d2.texto, /em 2 sessões\.$/);
});

test('adherenceDisplay: zero realizado é 0%, e NÃO ok:false', () => {
  // Semana sem treino nenhum é informação — medi uma de 0% em produção. Só a
  // ausência de PLANO justifica esconder o anel.
  const d = WeightStats.adherenceDisplay(PLANO, [], 4);
  assert.equal(d.ok, true);
  assert.equal(d.pct, 0);
  assert.equal(d.sessoes, 0);
});

// ── JANELA_ADERENCIA ────────────────────────────────────────────────
// As duas aderências da seção Desempenho (descanso e plano) ficam lado a lado
// e liam janelas diferentes: 90 dias uma, 28 a outra. Estes testes prendem o
// que a correção comprou — um ponto único, de onde as duas leem.

test('JANELA_ADERENCIA: dias e semanas não podem divergir', () => {
  const j = WeightStats.JANELA_ADERENCIA;
  assert.ok(j, 'a constante é exportada — as superfícies dependem dela');
  assert.equal(j.dias, j.semanas * 7,
    'dias é derivado de semanas; se alguém cravar os dois à mão, volta a divergir');
  assert.ok(Number.isInteger(j.semanas) && j.semanas > 0, 'semanas inteiro e positivo');
});

test('JANELA_ADERENCIA: descreve o mesmo período para os dois consumidores', () => {
  // O anel de descanso recebe DIAS (SuggestionHistory.analyze) e o do plano
  // recebe SEMANAS (adherenceDisplay). O teste é que os dois números, nas
  // unidades de cada um, sejam o mesmo pedaço de calendário.
  const j = WeightStats.JANELA_ADERENCIA;
  const diasDoPlano = j.semanas * 7;
  assert.equal(diasDoPlano, j.dias,
    'a janela do plano, convertida em dias, tem de bater com a do descanso');

  // E o denominador do plano acompanha a constante, em vez de um 4 cravado.
  const d = WeightStats.adherenceDisplay(PLANO, [], j.semanas);
  assert.equal(d.planejado, WeightStats.plannedWeeklyMin(PLANO) * j.semanas);
  assert.match(d.texto, new RegExp(`^${j.semanas} semanas: `));
});

test('JANELA_ADERENCIA: subir a janela exige cobertura de planos (lembrete)', () => {
  // Tripwire deliberado. Subir para 13 semanas (90 dias) só é honesto quando
  // os planos armazenados cobrirem a janela inteira — fora da cobertura,
  // adherenceDisplay conta `porSemana × weeks` para semanas que não tiveram
  // plano nenhum e a aderência despenca por artefato de cálculo.
  // Se este assert cair, é porque alguém mudou a janela: confirme
  // MIN(gerado_em) de weekly_training_plans antes de só atualizar o número.
  assert.equal(WeightStats.JANELA_ADERENCIA.semanas, 4,
    'janela mudou — confira a cobertura dos planos armazenados antes de aceitar');
});
