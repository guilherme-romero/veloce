'use strict';
/* As regras de data não podem depender do fuso do PROCESSO (#410).
 *
 * Origem: quatro testes falhavam em `TZ=Pacific/Kiritimati` (+14) e a suíte
 * passava em 100% dos ambientes reais — a CI roda em `TZ=UTC` e esta máquina em
 * `America/Sao_Paulo`, e nenhum dos dois cruza a linha de data nesse sentido.
 *
 * Três dos quatro eram CÓDIGO, e com o mesmo padrão: normalizar em hora local
 * (`T12:00:00`, `setHours(12)`) e depois ler com `toISOString()`, que converte
 * para UTC. O meio-dia protege contra fuso NEGATIVO — em São Paulo, -3, meio-dia
 * vira 15h UTC do mesmo dia — e não protege contra POSITIVO: em +14, meio-dia
 * local é 22h do dia ANTERIOR em UTC.
 *
 *   • `weeklyDates` devolvia todas as datas semanais um dia antes;
 *   • `calcTSBMetrics` montava a chave do dia em UTC enquanto `a.data` é dia
 *     local, então `tssDia[...]` NUNCA casava e **CTL/ATL ficavam zerados para
 *     qualquer histórico** — o mesmo sintoma da #377, por outra causa.
 *
 * O quarto era TESTE: o helper `diasAtras` construía o dado com `toISOString()`
 * enquanto `executionShape` corta a janela com `dataLocalISO`. Dado de teste tem
 * de ser construído com a MESMA regra que a função usa para lê-lo, senão o teste
 * mede a diferença entre as duas.
 *
 * ⚠️ E o caso que existia para guardar justamente isso era TAUTOLÓGICO: comparava
 * a saída de `weeklyDates` com `esperado.toISOString().slice(0,10)` — a mesma
 * expressão que a função usava para produzi-la. Passava em todo fuso, inclusive
 * naqueles em que a função errava. Foi reescrito com datas absolutas.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const { semComentarios } = require('./sem-comentarios.js');
const { loadCore, loadUtils } = require('./core-load.js');
loadUtils();

test('nenhum módulo compartilhado deriva o DIA em UTC', () => {
  /* Guarda de classe: ninguém pode derivar um DIA de um `Date` com
     `toISOString()`. A conversão é legítima para INSTANTE (um carimbo de tempo);
     o que não pode é virar chave de dia, porque aí o resultado passa a depender
     de onde o processo está.

     ⚠️ Até a #412 esta guarda varria SÓ `js/core/` — e foi por isso que o
     `segundaDaSemanaISO` de `js/utils.js` passou, com o mesmo defeito, enquanto
     eu declarava a #410 resolvida. O recorte de uma guarda é parte do que ela
     promete: varrer menos do que a classe abrange é dar por coberto o que não
     está. `js/utils.js` entrou porque é onde mora a `dataLocalISO` — a fonte
     única — e porque é carregado pelo servidor via `core-modules.js`. */
  const alvos = [
    ...fs.readdirSync(path.join(RAIZ, 'js', 'core'))
      .filter((f) => f.endsWith('.js'))
      .map((f) => path.join('js', 'core', f)),
    path.join('js', 'utils.js'),
  ];
  const suspeitos = [];
  for (const rel of alvos) {
    const src = semComentarios(fs.readFileSync(path.join(RAIZ, rel), 'utf8'));
    // `toISOString().slice(0, 10)` é exatamente "me dê o DIA em UTC".
    const n = (src.match(/toISOString\(\)\s*\.slice\(0,\s*10\)/g) || []).length;
    if (n) suspeitos.push(`${rel} (${n})`);
  }
  assert.deepStrictEqual(suspeitos, [],
    `derivando dia em UTC — use Utils.dataLocalISO: ${suspeitos.join(', ')}`);
});

test('segundaDaSemanaISO devolve SEGUNDA, inclusive acima de +12', () => {
  /* O comentário da função declarava a própria condição de segurança — "coincide
     com a local em qualquer fuso de ±12h" — e o código rodava fora dela: Chatham
     (+12:45) e Kiritimati (+14) existem. Em ambos a função devolvia DOMINGO.
     Valores absolutos, nunca derivados de `toISOString`: é a tautologia que a
     #410 expôs. */
  const U = global.window.Utils;
  // 2026-12-09 é quarta; a segunda da semana é 07.
  assert.strictEqual(U.segundaDaSemanaISO('2026-12-09T10:00:00'), '2026-12-07');
  // Domingo pertence à semana que COMEÇOU na segunda anterior (ISO-8601).
  assert.strictEqual(U.segundaDaSemanaISO('2026-12-13T23:30:00'), '2026-12-07');
  // A própria segunda devolve ela mesma.
  assert.strictEqual(U.segundaDaSemanaISO('2026-12-07T00:30:00'), '2026-12-07');
  // Virada de ano: 2027-01-01 é sexta, a segunda é 2026-12-28.
  assert.strictEqual(U.segundaDaSemanaISO('2027-01-01T12:00:00'), '2026-12-28');
});

test('o caso do weeklyDates deixou de ser tautológico', () => {
  /* Um teste que compara a saída com a expressão que a produz não prova nada.
     Este caso cobra datas ABSOLUTAS, escritas à mão. */
  /* Sem comentários: o caso lá EXPLICA a tautologia citando `toISOString`, e a
     primeira versão desta guarda se acusou por causa dessa citação — o mesmo
     tropeço que o defeito do `sem-comentarios.js` expôs ontem. */
  const src = semComentarios(
    fs.readFileSync(path.join(RAIZ, 'tests', 'treino-plano.test.js'), 'utf8'));
  const caso = src.slice(src.indexOf("test('weeklyDates devolve o dia LOCAL"));
  const corpo = caso.slice(0, caso.indexOf('});'));
  assert.ok(!/toISOString/.test(corpo), 'a tautologia voltou: o esperado não pode usar toISOString');
  assert.match(corpo, /\['2026-01-08', '2026-01-15', '2026-01-22'\]/);
});

test('o helper de dado de teste usa a MESMA regra da função', () => {
  const src = semComentarios(fs.readFileSync(path.join(RAIZ, 'tests', 'execution-shape.test.js'), 'utf8'));
  assert.match(src, /dataLocalISO\(new Date\(AGORA\.getTime\(\)/);
  assert.ok(!/toISOString\(\)\.slice\(0, 10\)/.test(src));
});

// ── O comportamento, medido nos extremos dos dois lados ───────────────

test('weeklyDates anda de 7 em 7 dias de CALENDÁRIO', () => {
  const { RidesSchedule: RS } = loadCore('rides-schedule.js');
  assert.deepEqual(RS.weeklyDates('2026-12-02', 3), ['2026-12-09', '2026-12-16', '2026-12-23']);
  assert.deepEqual(RS.weeklyDates('2026-12-28', 2), ['2027-01-04', '2027-01-11']);
  // Ano bissexto, para o passo não depender do tamanho do mês.
  assert.deepEqual(RS.weeklyDates('2028-02-22', 2), ['2028-02-29', '2028-03-07']);
});

test('calcTSBMetrics enxerga a carga do dia, não um dia vizinho', () => {
  /* O teste que falta se o `tssDia` voltar a ser indexado em UTC: com a chave
     errada o TSS some e CTL/ATL vêm zerados — sem erro nenhum, o que é o modo de
     falha que esta família de defeito sempre tem. */
  const { Metrics } = loadCore('metrics.js');
  const ref = new Date('2026-06-15T12:00:00');
  const r = Metrics.calcTSBMetrics([{ data: '2026-06-15', tempoMovS: 3600, fcMedia: 150 }], 190, ref);
  assert.ok(r.ctl > 0, `CTL zerado: a chave do dia não casou (ctl=${r.ctl})`);
  assert.ok(r.atl > 0, `ATL zerado: idem (atl=${r.atl})`);
  assert.ok(r.atl > r.ctl, 'ATL (7d) reage mais rápido que CTL (42d)');
});

test('a data da borda do dia não rola para o vizinho', () => {
  /* 23h59 local é o instante em que UTC já virou em fuso negativo, e 00h01 é o
     espelho em fuso positivo. `dataLocalISO` tem de devolver o dia LOCAL nos
     dois. */
  const U = global.window.Utils;
  assert.strictEqual(U.dataLocalISO(new Date(2026, 11, 24, 23, 59)), '2026-12-24');
  assert.strictEqual(U.dataLocalISO(new Date(2026, 11, 24, 0, 1)), '2026-12-24');
});
