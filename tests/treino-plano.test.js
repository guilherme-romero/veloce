'use strict';
/* TreinoPlano e os helpers de RidesSchedule — fonte única das duas UIs (#208).
 *
 * Oito constantes e quatro funções viviam DUAS vezes (desktop
 * js/weekly-training-plan.js × mobile js/mobile/treino-ia-mobile.js), e três
 * helpers de passeio viviam duas vezes byte a byte (js/rides.js ×
 * js/mobile/rides-mobile.js).
 *
 * Por que testar isto, e não só mover: duplicação de lógica pura entre as duas
 * UIs é a forma exata com que o carry quebrado da #188 sobreviveu no mobile até
 * a v2.12.32, e com que a correção da #134 chegou ao Telegram e não ao PDF
 * (#142). Mover para js/core só resolve se o comportamento ficar fixado — senão
 * a próxima "simplificação" reintroduz a divergência sem sintoma.
 */
const test = require('node:test');
const assert = require('node:assert');
const { loadCore, loadUtils } = require('./core-load.js');
// `weeklyDates` usa `Utils.dataLocalISO` na saída desde a #410.
loadUtils();

const w = loadCore('treino-plano.js', 'rides-schedule.js');
const TP = w.TreinoPlano;
const RS = w.RidesSchedule;

/* ── Vocabulário: as constantes que viviam em dois arquivos ──────────── */

test('os sete dias, na ordem da semana e com as chaves sem acento', () => {
  // A ordem importa: `diasOrdenados` depende dela, e o slug é o que vem do
  // plano gerado pela IA.
  assert.deepEqual(TP.DIAS_SEMANA,
    ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado', 'domingo']);
  for (const slug of TP.DIAS_SEMANA) {
    assert.ok(TP.DOW_LABEL[slug], `DOW_LABEL falta ${slug}`);
    assert.ok(TP.DIA_FULL[slug], `DIA_FULL falta ${slug}`);
  }
});

test('ZONA_VAR cobre z1..z6 e devolve TOKEN, não hex', () => {
  // Token (`--x`) e não hex: quem pinta resolve com var(), então a paleta segue
  // morando no :root do CSS — a mesma regra da #206.
  for (const z of ['z1', 'z2', 'z3', 'z4', 'z5', 'z6']) {
    assert.match(TP.ZONA_VAR[z], /^--[a-z]+$/, `${z}: ${TP.ZONA_VAR[z]}`);
  }
});

test('as três categorias do resumo têm rótulo e cor na mesma ordem', () => {
  assert.equal(TP.CATEGORIA_LABELS.length, 3);
  assert.equal(TP.CATEGORIA_CORES.length, 3);
  // Toda zona cai numa das três categorias — sem zona órfã.
  for (const z of Object.keys(TP.ZONA_VAR)) {
    const c = TP.ZONA_CATEGORIA[z];
    assert.ok(c === 0 || c === 1 || c === 2, `${z} → categoria ${c}`);
  }
});

/* ── diasOrdenados ───────────────────────────────────────────────────── */

test('diasOrdenados devolve na ordem da semana, não na de entrada', () => {
  const dias = [{ dia: 'domingo' }, { dia: 'quarta' }, { dia: 'segunda' }];
  assert.deepEqual(TP.diasOrdenados(dias).map((d) => d.dia), ['segunda', 'quarta', 'domingo']);
});

test('diasOrdenados descarta dia que o plano não trouxe, sem buraco', () => {
  const r = TP.diasOrdenados([{ dia: 'sexta' }]);
  assert.equal(r.length, 1);
  assert.equal(r[0].dia, 'sexta');
});

test('diasOrdenados tolera lista vazia, nula e item sem dia', () => {
  assert.deepEqual(TP.diasOrdenados([]), []);
  assert.deepEqual(TP.diasOrdenados(null), []);
  assert.deepEqual(TP.diasOrdenados([{}, { dia: 'terca' }]).map((d) => d.dia), ['terca']);
});

/* ── proximoTreinoIdx ────────────────────────────────────────────────── */

test('proximoTreinoIdx pula descanso e CIRCULA a semana', () => {
  const dias = TP.DIAS_SEMANA.map((dia, i) => ({ dia, descanso: i !== 2 }));
  assert.equal(TP.proximoTreinoIdx(dias, 5), 2, 'de sábado, o próximo treino é na quarta seguinte');
  assert.equal(TP.proximoTreinoIdx(dias, 1), 2);
});

test('proximoTreinoIdx devolve o próprio índice quando a semana é toda descanso', () => {
  // Borda que a cópia antiga também tratava: sem isto, o laço acabaria sem
  // retorno e o chamador receberia undefined como índice.
  const dias = TP.DIAS_SEMANA.map((dia) => ({ dia, descanso: true }));
  assert.equal(TP.proximoTreinoIdx(dias, 3), 3);
});

/* ── perfilCompleto ──────────────────────────────────────────────────── */

const PERFIL_OK = {
  objetivosPrioridade: ['resistencia'], diasDisponiveis: ['segunda', 'quarta'],
  duracaoSessaoMin: 60, diaLongao: 'domingo', nivelExperiencia: 'intermediario',
};

test('perfilCompleto exige os cinco campos', () => {
  assert.equal(TP.perfilCompleto(PERFIL_OK), true);
  for (const campo of Object.keys(PERFIL_OK)) {
    const parcial = { ...PERFIL_OK };
    delete parcial[campo];
    assert.equal(TP.perfilCompleto(parcial), false, `sem ${campo} não pode passar`);
  }
});

test('perfilCompleto trata array VAZIO como ausente, e não quebra com nulo', () => {
  assert.equal(TP.perfilCompleto({ ...PERFIL_OK, diasDisponiveis: [] }), false);
  assert.equal(TP.perfilCompleto({ ...PERFIL_OK, objetivosPrioridade: [] }), false);
  assert.equal(TP.perfilCompleto(null), false);
  assert.equal(TP.perfilCompleto(undefined), false);
});

/* ── tipoCorVar ──────────────────────────────────────────────────────── */

test('tipoCorVar: descanso e longão têm cor fixa', () => {
  assert.equal(TP.tipoCorVar({ descanso: true }), '--muted');
  assert.equal(TP.tipoCorVar({ tipo: 'longao' }), '--lime');
  assert.equal(TP.tipoCorVar(null), '--muted', 'dia ausente não pode lançar');
});

test('tipoCorVar usa a zona DOMINANTE em minutos, não a primeira nem a mais alta', () => {
  // O ponto da função: um dia com 10′ de z5 e 50′ de z2 é um dia de z2.
  const dia = { blocos: [{ zona: 'z5', min: 10 }, { zona: 'z2', min: 50 }] };
  assert.equal(TP.tipoCorVar(dia), TP.ZONA_VAR.z2);
  // E soma blocos repetidos da mesma zona antes de comparar.
  const somado = { blocos: [{ zona: 'z4', min: 20 }, { zona: 'z1', min: 15 }, { zona: 'z4', min: 20 }] };
  assert.equal(TP.tipoCorVar(somado), TP.ZONA_VAR.z4);
});

test('tipoCorVar cai em --blue quando o dia não tem bloco nenhum', () => {
  assert.equal(TP.tipoCorVar({ blocos: [] }), '--blue');
  assert.equal(TP.tipoCorVar({}), '--blue');
});

/* ── RidesSchedule: os três que eram byte a byte iguais ──────────────── */

test('clampWeeks prende em [1, 52] e trata entrada suja como 1', () => {
  assert.equal(RS.clampWeeks(0), 1);
  assert.equal(RS.clampWeeks(-5), 1);
  assert.equal(RS.clampWeeks(1), 1);
  assert.equal(RS.clampWeeks(52), 52);
  assert.equal(RS.clampWeeks(99), 52);
  assert.equal(RS.clampWeeks('abc'), 1);
  assert.equal(RS.clampWeeks(null), 1);
  assert.equal(RS.clampWeeks('3'), 3, 'string numérica é aceita — vem de <input>');
});

test('weeklyDates EXCLUI a base e anda de 7 em 7', () => {
  assert.deepEqual(RS.weeklyDates('2026-12-02', 3),
    ['2026-12-09', '2026-12-16', '2026-12-23']);
});

test('weeklyDates atravessa virada de mês e de ano', () => {
  assert.deepEqual(RS.weeklyDates('2026-12-28', 2), ['2027-01-04', '2027-01-11']);
});

test('weeklyDates devolve o dia LOCAL, em qualquer fuso', () => {
  /* ⚠️ Este caso era TAUTOLÓGICO até a #410: ele comparava a saída da função com
     `esperado.toISOString().slice(0,10)` — a MESMA expressão que a função usava
     para produzi-la. Passava em todo fuso, inclusive naqueles em que a função
     devolvia o dia errado, e foi por isso que o defeito de +14 sobreviveu a ele.
     Agora as datas esperadas são ABSOLUTAS: 7, 14 e 21 dias de calendário depois
     da base, escritas à mão. Se a função voltar a converter para UTC, estes
     números não batem em fuso positivo. */
  assert.deepEqual(RS.weeklyDates('2026-01-01', 3), ['2026-01-08', '2026-01-15', '2026-01-22']);
  assert.deepEqual(RS.weeklyDates('2026-06-15', 2), ['2026-06-22', '2026-06-29']);
  // Virada de ano, que é onde um dia a menos muda até o ano.
  assert.deepEqual(RS.weeklyDates('2026-12-31', 2), ['2027-01-07', '2027-01-14']);
});

test('weeklyDates com data inválida devolve lista vazia, não lança', () => {
  assert.deepEqual(RS.weeklyDates('nao-e-data', 3), []);
  assert.deepEqual(RS.weeklyDates('', 3), []);
});

test('fmtDayMonth formata DD/MM com dois dígitos e devolve lixo intacto', () => {
  assert.equal(RS.fmtDayMonth('2026-12-02'), '02/12');
  assert.equal(RS.fmtDayMonth('2026-01-09'), '09/01');
  assert.equal(RS.fmtDayMonth('abc'), 'abc', 'entrada que não é data volta como veio');
});
