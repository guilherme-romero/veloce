'use strict';
// #203 — qualidade do ar: agregação por dia e classificação.
//
// Por que este arquivo existe: o "ar deste dia" é um número que o app ESCOLHE,
// não um que a API entrega — o air-quality do Open-Meteo não tem bloco `daily`
// (`daily=european_aqi_max` é rejeitado), só `hourly`. A escolha é o pico das
// horas de luz, e é justamente o tipo de regra que alguém "simplifica" para uma
// média de 24h sem perceber que a média apaga o pico de ozônio da tarde — que é
// o único motivo de o dado estar na tela.
//
// O segundo invariante que importa é o do DIA SEM DADO: o horizonte do ar é de
// ~5 dias e a faixa de Passeios vai a 16, então a maioria dos dias vem com as
// horas em `null`. Esses dias NÃO podem entrar em `time`, porque é a ausência
// da data no mapa que faz a UI dizer "sem previsão" em vez de mostrar um
// "EAQI null".
const test = require('node:test');
const assert = require('node:assert');
const { loadCore } = require('./core-load.js');

const { AirQuality } = loadCore('air-quality.js');

// Monta um `hourly` com 24 horas por dia. `valores` é hora → [eaqi, ozone];
// as horas ausentes vêm null, como a API devolve fora do horizonte.
function horas(dia, valores) {
  const time = [], european_aqi = [], ozone = [];
  for (let h = 0; h < 24; h++) {
    time.push(`${dia}T${String(h).padStart(2, '0')}:00`);
    const v = valores[h];
    european_aqi.push(v ? v[0] : null);
    ozone.push(v ? v[1] : null);
  }
  return { time, european_aqi, ozone };
}

function concat(...hs) {
  return hs.reduce((a, h) => ({
    time: a.time.concat(h.time),
    european_aqi: a.european_aqi.concat(h.european_aqi),
    ozone: a.ozone.concat(h.ozone),
  }), { time: [], european_aqi: [], ozone: [] });
}

/* ── agregarPorDia ──────────────────────────────────────────────────── */

test('pega o PICO da janela de luz, não a média — é o que o dado está na tela para dizer', () => {
  // Madrugada limpa, tarde suja: a média de 24h diria "Boa", o pico diz a verdade.
  const h = horas('2026-12-07', {
    2: [5, 10], 3: [5, 10], 4: [5, 12],       // fora da janela, e baixos
    7: [20, 40], 12: [33, 80], 15: [50, 110], 17: [40, 95],
  });
  const ar = AirQuality.agregarPorDia(h);
  assert.deepEqual(ar.time, ['2026-12-07']);
  assert.equal(ar.eaqi[0], 50);
  assert.equal(ar.ozone[0], 110);
});

test('a janela IGNORA as horas fora de 06–18, mesmo quando são as piores do dia', () => {
  const h = horas('2026-12-07', { 3: [95, 300], 10: [30, 60] });
  const ar = AirQuality.agregarPorDia(h);
  assert.equal(ar.eaqi[0], 30, 'o pico das 3h não pode virar o número do dia');
  assert.equal(ar.ozone[0], 60);
});

test('as bordas da janela ENTRAM (06 e 18 inclusive)', () => {
  const seis = AirQuality.agregarPorDia(horas('2026-12-07', { 6: [41, 101] }));
  assert.equal(seis.eaqi[0], 41);
  const dezoito = AirQuality.agregarPorDia(horas('2026-12-07', { 18: [42, 102] }));
  assert.equal(dezoito.eaqi[0], 42);
  const cinco = AirQuality.agregarPorDia(horas('2026-12-07', { 5: [43, 103] }));
  assert.deepEqual(cinco.time, [], '05h está fora');
  const dezenove = AirQuality.agregarPorDia(horas('2026-12-07', { 19: [44, 104] }));
  assert.deepEqual(dezenove.time, [], '19h está fora');
});

test('a hora do pico de ozônio é a do PICO, não a última lida', () => {
  const h = horas('2026-12-07', { 10: [30, 70], 13: [45, 138], 16: [40, 120] });
  const ar = AirQuality.agregarPorDia(h);
  assert.equal(ar.ozone[0], 138);
  assert.equal(ar.ozoneHora[0], '13:00');
});

test('null no meio da janela não contamina o pico', () => {
  const h = horas('2026-12-07', { 8: [25, 55], 14: [48, 108] });   // 9–13 e 15–18 null
  const ar = AirQuality.agregarPorDia(h);
  assert.equal(ar.eaqi[0], 48);
  assert.equal(ar.ozone[0], 108);
  assert.equal(ar.ozoneHora[0], '14:00');
});

test('dia com a janela toda null NÃO entra em time — é o "sem previsão" da UI', () => {
  const ar = AirQuality.agregarPorDia(concat(
    horas('2026-12-07', { 12: [40, 90] }),
    horas('2026-12-08', {}),                 // 24 horas de null, como fora do horizonte
    horas('2026-12-09', { 2: [80, 200] }),   // tem dado, mas só fora da janela
  ));
  assert.deepEqual(ar.time, ['2026-12-07'], 'dias sem dado útil ficam ausentes do mapa');
  assert.equal(ar.eaqi.length, 1, 'os arrays paralelos acompanham o time');
  assert.equal(ar.ozone.length, 1);
  assert.equal(ar.ozoneHora.length, 1);
});

test('dias saem em ordem cronológica e com os arrays paralelos alinhados', () => {
  const ar = AirQuality.agregarPorDia(concat(
    horas('2026-12-07', { 12: [20, 50] }),
    horas('2026-12-08', { 12: [60, 150] }),
    horas('2026-12-09', { 12: [95, 190] }),
  ));
  assert.deepEqual(ar.time, ['2026-12-07', '2026-12-08', '2026-12-09']);
  assert.deepEqual(ar.eaqi, [20, 60, 95]);
  assert.deepEqual(ar.ozone, [50, 150, 190]);
});

test('um dos dois poluentes faltando mantém o dia, com o outro null', () => {
  const h = horas('2026-12-07', {});
  h.european_aqi[12] = 55;          // só EAQI nessa hora, ozônio null
  const ar = AirQuality.agregarPorDia(h);
  assert.deepEqual(ar.time, ['2026-12-07']);
  assert.equal(ar.eaqi[0], 55);
  assert.equal(ar.ozone[0], null);
  assert.equal(ar.ozoneHora[0], null);
});

test('entrada ausente ou malformada devolve o payload vazio, nunca lança', () => {
  for (const entrada of [null, undefined, {}, { time: null }, { time: 'x' }]) {
    const ar = AirQuality.agregarPorDia(entrada);
    assert.deepEqual(ar, { time: [], eaqi: [], ozone: [], ozoneHora: [] });
  }
});

test('a janela é parametrizável (para quem quiser outra faixa de horário)', () => {
  const h = horas('2026-12-07', { 7: [20, 40], 15: [50, 110] });
  const manha = AirQuality.agregarPorDia(h, { horaIni: 6, horaFim: 9 });
  assert.equal(manha.eaqi[0], 20, 'a janela da manhã não vê o pico das 15h');
});

/* ── classificar ────────────────────────────────────────────────────── */

test('as seis faixas do EAQI europeu, com o limite pertencendo à faixa de baixo', () => {
  const esperado = [
    [0,   'Boa',        'green',  0],
    [20,  'Boa',        'green',  0],   // a borda é da faixa de baixo
    [21,  'Razoável',   'teal',   1],
    [40,  'Razoável',   'teal',   1],
    [41,  'Moderada',   'amber',  2],
    [60,  'Moderada',   'amber',  2],
    [61,  'Ruim',       'orange', 3],
    [80,  'Ruim',       'orange', 3],
    [81,  'Muito ruim', 'red',    4],
    [100, 'Muito ruim', 'red',    4],
    [101, 'Péssima',    'red',    5],
    [400, 'Péssima',    'red',    5],
  ];
  for (const [eaqi, categoria, token, nivel] of esperado) {
    assert.deepEqual(AirQuality.classificar(eaqi), { categoria, token, nivel }, `EAQI ${eaqi}`);
  }
});

test('"Moderada" já sai em âmbar — a cor é um degrau mais rígida que a da população geral', () => {
  // Na escala da EEA, 40–60 é informativo e o aviso só começa em 60. Para
  // esforço aeróbico prolongado a dose inalada escala com a ventilação, e essa
  // decisão é o único ponto onde divergimos da tabela oficial.
  assert.equal(AirQuality.classificar(50).token, 'amber');
  assert.equal(AirQuality.classificar(50).categoria, 'Moderada', 'o NOME segue o oficial');
});

test('classificar sem valor devolve null', () => {
  for (const v of [null, undefined, NaN, Infinity, 'alto', {}]) {
    assert.equal(AirQuality.classificar(v), null, String(v));
  }
});

test('nivel não tem colisão entre faixas (ao contrário do nivel do WeatherRating)', () => {
  const niveis = [10, 30, 50, 70, 90, 150].map((v) => AirQuality.classificar(v).nivel);
  assert.deepEqual(niveis, [0, 1, 2, 3, 4, 5]);
  assert.equal(new Set(niveis).size, niveis.length);
});

/* ── avisoOzonio ────────────────────────────────────────────────────── */

test('ozônio dentro da diretriz é SILÊNCIO, não um aviso de "ok"', () => {
  for (const v of [0, 59, 100]) {
    assert.equal(AirQuality.avisoOzonio(v), null, `${v} μg/m³`);
  }
});

test('acima de 100 μg/m³ avisa em âmbar citando a OMS', () => {
  const a = AirQuality.avisoOzonio(110);
  assert.equal(a.token, 'amber');
  assert.match(a.aviso, /OMS/);
  assert.match(a.aviso, /100/);
});

test('acima de 180 μg/m³ vira vermelho, citando o limiar da UE', () => {
  assert.equal(AirQuality.avisoOzonio(181).token, 'red');
  assert.match(AirQuality.avisoOzonio(240).aviso, /UE/);
  assert.equal(AirQuality.avisoOzonio(180).token, 'amber', '180 exato ainda é o âmbar da OMS');
});

test('avisoOzonio sem valor devolve null', () => {
  for (const v of [null, undefined, NaN, 'muito']) {
    assert.equal(AirQuality.avisoOzonio(v), null, String(v));
  }
});

/* ── contrato de cor ────────────────────────────────────────────────── */

test('nada aqui devolve hex — só NOME de token (--red e --amber divergem entre as duas UIs)', () => {
  const retornos = [
    ...[0, 30, 50, 70, 90, 200].map((v) => AirQuality.classificar(v)),
    ...[110, 250].map((v) => AirQuality.avisoOzonio(v)),
  ];
  for (const r of retornos) {
    assert.ok(r && typeof r.token === 'string');
    assert.doesNotMatch(r.token, /^#|var\(/, `token "${r.token}" não pode ser cor literal`);
  }
});

/* ── porData ────────────────────────────────────────────────────────── */

test('porData indexa o payload da rota por data', () => {
  const mapa = AirQuality.porData({
    time: ['2026-12-07', '2026-12-08'],
    eaqi: [45, 63], ozone: [110, 125], ozoneHora: ['15:00', '13:00'],
  });
  assert.deepEqual(mapa['2026-12-07'], { eaqi: 45, ozone: 110, ozoneHora: '15:00' });
  assert.deepEqual(mapa['2026-12-08'], { eaqi: 63, ozone: 125, ozoneHora: '13:00' });
  assert.equal(mapa['2026-12-12'], undefined, 'dia fora do horizonte não existe no mapa');
});

test('porData tolera payload vazio ou quebrado', () => {
  for (const p of [null, undefined, {}, { time: null }]) {
    assert.deepEqual(AirQuality.porData(p), {});
  }
});

/* ── linhasDoDia ────────────────────────────────────────────────────── */

test('o dia completo rende duas linhas, com a categoria oficial e o EAQI', () => {
  const l = AirQuality.linhasDoDia({ eaqi: 50, ozone: 110, ozoneHora: '15:00' });
  assert.equal(l.length, 2);
  assert.deepEqual(l[0], {
    icone: 'fa-smog', rotulo: 'Qualidade do ar',
    valor: 'Moderada · EAQI 50', token: 'amber',
  });
  assert.deepEqual(l[1], {
    icone: 'fa-lungs', rotulo: 'Ozônio',
    valor: '110 μg/m³ às 15h · acima da OMS', token: 'amber',
  });
});

// A lição da #184: a cor sozinha não diz de quê. Vermelho × verde também não
// serve para todo mundo, e um âmbar sem texto é exatamente o "Alto de quê?".
test('a CAUSA entra no texto, não só na cor', () => {
  const amb = AirQuality.linhasDoDia({ eaqi: 45, ozone: 120, ozoneHora: '14:00' });
  assert.match(amb[1].valor, /acima da OMS/);
  const red = AirQuality.linhasDoDia({ eaqi: 95, ozone: 240, ozoneHora: '13:00' });
  assert.match(red[1].valor, /acima do limiar da UE/);
  assert.equal(red[1].token, 'red');
});

test('ozônio dentro da diretriz informa o número sem cor e sem causa', () => {
  const l = AirQuality.linhasDoDia({ eaqi: 18, ozone: 80, ozoneHora: '12:00' });
  assert.equal(l[0].token, 'green');
  assert.equal(l[1].valor, '80 μg/m³ às 12h');
  assert.equal(l[1].token, null, 'sem aviso, sem cor');
});

test('dia fora do horizonte rende UMA linha dizendo que não há', () => {
  for (const dado of [null, undefined, {}, { eaqi: null, ozone: null, ozoneHora: null }]) {
    const l = AirQuality.linhasDoDia(dado);
    assert.equal(l.length, 1);
    assert.match(l[0].valor, /sem previsão/);
    assert.equal(l[0].token, 'muted2');
  }
});

test('só um dos dois poluentes rende só a linha dele', () => {
  const soAr = AirQuality.linhasDoDia({ eaqi: 55, ozone: null, ozoneHora: null });
  assert.equal(soAr.length, 1);
  assert.equal(soAr[0].rotulo, 'Qualidade do ar');

  const soOz = AirQuality.linhasDoDia({ eaqi: null, ozone: 150, ozoneHora: '13:00' });
  assert.equal(soOz.length, 1);
  assert.equal(soOz[0].rotulo, 'Ozônio');
});

test('ozônio sem hora não inventa uma', () => {
  const l = AirQuality.linhasDoDia({ eaqi: 30, ozone: 90, ozoneHora: null });
  assert.equal(l[1].valor, '90 μg/m³');
});

test('linhasDoDia também só devolve NOME de token, nunca hex', () => {
  const casos = [
    { eaqi: 10, ozone: 50, ozoneHora: '10:00' },
    { eaqi: 95, ozone: 240, ozoneHora: '13:00' },
    null,
  ];
  for (const c of casos) {
    for (const l of AirQuality.linhasDoDia(c)) {
      if (l.token === null) continue;
      assert.doesNotMatch(l.token, /^#|var\(/, `token "${l.token}"`);
    }
  }
});
