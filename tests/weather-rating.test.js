'use strict';
// Testes unitários de js/core/weather-rating.js (#184). O módulo serve QUATRO
// superfícies — faixa de clima do desktop, barra mobile, modal de Rotas e o
// digest de push — e até a #184 não tinha um único teste. O que a #159 ensinou
// vale aqui: área sem teste é onde o bug mora.
//
// Carrega pelo server/utils/core-modules.js em vez do shim de tests/core-load.js
// porque `buildDay` chama `window.Utils.wmoIcon` — o core-modules já monta o
// shim COM o js/utils.js real, que é exatamente o caminho que o backend usa.
const test   = require('node:test');
const assert = require('node:assert');
const { WeatherRating } = require('../server/utils/core-modules.js');

// Dia base: tudo abaixo de qualquer limiar → "Ideal". Cada teste sobrescreve
// só o campo que quer exercitar, para a intenção ficar explícita no diff.
const DIA_CALMO = {
  tMax: 22, tMin: 14, tSens: 24, tSensMin: 13,
  chuva: 0, chuvaMm: 0, vento: 8, rajada: 12, uv: 4,
};
const dia = (over) => ({ ...DIA_CALMO, ...over });
const fatores = (r) => r.motivos.map((m) => m.fator);

/* ── As 8 faixas ──────────────────────────────────────────────────────── */

test('Ideal: nada bate, sem motivo e sem aviso', () => {
  const r = WeatherRating.rating(dia());
  assert.equal(r.severidade, 'Ideal');
  assert.equal(r.label, 'Ideal');       // sem "(fator)": não há causa
  assert.equal(r.emoji, '✅');           // emoji FORA do label (#184)
  assert.equal(r.nivel, 0);
  assert.equal(r.token, 'green');
  assert.deepEqual(r.motivos, []);
  assert.equal(r.causa, null);
  assert.equal(r.alert, '');
});

test('Baixo-Médio: por calor e por vento, com a causa no label', () => {
  const porCalor = WeatherRating.rating(dia({ tMax: 27 }));
  assert.equal(porCalor.severidade, 'Baixo-Médio');
  assert.equal(porCalor.label, 'Baixo-Médio (calor)');
  assert.equal(porCalor.nivel, 1);
  assert.deepEqual(fatores(porCalor), ['calor']);

  const porVento = WeatherRating.rating(dia({ vento: 18 }));
  assert.equal(porVento.label, 'Baixo-Médio (vento)');
  assert.deepEqual(fatores(porVento), ['vento']);
});

test('Médio: chuva de 45% aparece como causa, não como "Médio" opaco', () => {
  const r = WeatherRating.rating(dia({ chuva: 45 }));
  assert.equal(r.severidade, 'Médio');
  assert.equal(r.label, 'Médio (chuva)');
  assert.equal(r.nivel, 2);
  assert.equal(r.token, 'amber');
  assert.deepEqual(r.motivos, [{ fator: 'chuva', valor: 45, unidade: '%' }]);
  assert.equal(r.icone, 'fa-cloud-rain');
});

test('Médio-Alto: por calor, e pela conjunção chuva+vento', () => {
  const porCalor = WeatherRating.rating(dia({ tMax: 36 }));
  assert.equal(porCalor.severidade, 'Médio-Alto');
  assert.equal(porCalor.label, 'Médio-Alto (calor)');
  assert.equal(porCalor.nivel, 3);
  assert.equal(porCalor.token, 'orange');

  // A regra é (chuva > 30 E vento > 20) — os dois entram em motivos, e o
  // dominante é o vento.
  const conjuncao = WeatherRating.rating(dia({ tMax: 28, chuva: 40, vento: 25 }));
  assert.equal(conjuncao.severidade, 'Médio-Alto');
  assert.deepEqual(fatores(conjuncao), ['chuva', 'vento']);
  assert.equal(conjuncao.label, 'Médio-Alto (vento)');
});

test('Alto: mais de um fator classifica, e o label mostra o dominante', () => {
  const r = WeatherRating.rating(dia({ tMax: 39, vento: 45 }));
  assert.equal(r.severidade, 'Alto');
  assert.equal(r.nivel, 4);
  assert.deepEqual(fatores(r), ['calor', 'vento']);
  assert.equal(r.label, 'Alto (vento)');   // vento > chuva > calor
  assert.equal(r.causa, 'vento');
});

test('críticos: vento perigoso, chuva forte e calor extremo', () => {
  const vento = WeatherRating.rating(dia({ rajada: 60 }));
  assert.equal(vento.severidade, 'Vento perigoso');
  assert.equal(vento.label, 'Vento perigoso');  // severidade JÁ é a causa
  assert.equal(vento.emoji, '⚠');
  assert.equal(vento.nivel, 5);
  assert.match(vento.alert, /Rajadas de 60 km\/h/);

  const chuva = WeatherRating.rating(dia({ chuvaMm: 15.4 }));
  assert.equal(chuva.severidade, 'Chuva forte');
  assert.deepEqual(chuva.motivos, [{ fator: 'chuva', valor: 15.4, unidade: 'mm' }]);

  const calor = WeatherRating.rating(dia({ tSens: 42 }));
  assert.equal(calor.severidade, 'Calor extremo');
  assert.match(calor.alert, /golpe de calor/);
});

/* ── Precedência: a invariante do módulo ─────────────────────────────── */

test('precedência: dia fresco com rajada de 60 km/h NÃO sai como Ideal', () => {
  // Esta é a razão de os críticos virem antes da escala. Sem isso, 22°C com
  // vento médio de 8 km/h cairia direto no fallback "Ideal".
  const r = WeatherRating.rating(dia({ tMax: 22, vento: 8, rajada: 60 }));
  assert.equal(r.severidade, 'Vento perigoso');
  assert.notEqual(r.severidade, 'Ideal');
});

test('o alerta crítico prevalece sobre o aviso de UV', () => {
  // Num dia de rajada de 60 km/h, protetor solar não é o recado que importa.
  const r = WeatherRating.rating(dia({ rajada: 60, uv: 11 }));
  assert.match(r.alert, /pedalar não recomendado/);
  assert.doesNotMatch(r.alert, /UV/);
});

/* ── UV: avisa em qualquer faixa, nunca reclassifica (#184) ──────────── */

test('UV alto em dia Ideal: avisa sem mudar a severidade', () => {
  // O furo que a #184 fecha: 24°C, sem vento e sem chuva, com UV 11, saía
  // como "✅ Ideal" sem nenhuma menção ao UV.
  const r = WeatherRating.rating(dia({ tMax: 24, vento: 8, chuva: 0, uv: 11 }));
  assert.equal(r.severidade, 'Ideal');          // NÃO reclassificou
  assert.equal(r.nivel, 0);
  assert.deepEqual(r.motivos, []);              // UV não é motivo
  assert.equal(r.alert, 'UV 11 — protetor solar obrigatório');
  assert.equal(r.icone, 'fa-sun');              // glifo apagado no mobile
  assert.equal(r.causa, null);
});

test('UV 8 avisa também em Baixo-Médio, que antes era faixa muda', () => {
  const r = WeatherRating.rating(dia({ tMax: 27, uv: 8 }));
  assert.equal(r.severidade, 'Baixo-Médio');
  assert.equal(r.alert, 'UV 8 — proteção solar necessária');
});

/* ── nivel ────────────────────────────────────────────────────────────── */

test('nivel: as 6 faixas têm valores distintos', () => {
  // Antes da #184, "Médio-Alto" e "Médio" eram ambos 2, o que tornava o campo
  // inútil para ordenar ou escolher ícone.
  const niveis = [
    WeatherRating.rating(dia()).nivel,                            // Ideal
    WeatherRating.rating(dia({ tMax: 27 })).nivel,                // Baixo-Médio
    WeatherRating.rating(dia({ chuva: 45 })).nivel,               // Médio
    WeatherRating.rating(dia({ tMax: 36 })).nivel,                // Médio-Alto
    WeatherRating.rating(dia({ tMax: 39 })).nivel,                // Alto
    WeatherRating.rating(dia({ rajada: 60 })).nivel,              // crítico
  ];
  assert.deepEqual(niveis, [0, 1, 2, 3, 4, 5]);
  assert.equal(new Set(niveis).size, 6);
});

/* ── Fallbacks de campo ausente ──────────────────────────────────────── */

test('rajada ausente cai para o vento médio', () => {
  const r = WeatherRating.rating(dia({ rajada: null, vento: 55 }));
  assert.equal(r.severidade, 'Vento perigoso');
  assert.match(r.alert, /Rajadas de 55 km\/h/);
});

test('sensação térmica ausente cai para a temperatura máxima', () => {
  const r = WeatherRating.rating(dia({ tSens: null, tMax: 41 }));
  assert.equal(r.severidade, 'Calor extremo');
});

test('chuvaMm e uv ausentes não quebram a avaliação', () => {
  const r = WeatherRating.rating({ tMax: 22, tMin: 14, chuva: 0, vento: 8 });
  assert.equal(r.severidade, 'Ideal');
  assert.equal(r.alert, '');
});

/* ── buildDay × buildDayFlat (a ponte para a aba Rotas) ─────────────── */

const DAILY = {
  time:                          ['2026-11-28', '2026-11-29'],
  temperature_2m_max:            [31.4, 22.1],
  temperature_2m_min:            [19.6, 14.2],
  apparent_temperature_max:      [34.2, 23.0],
  apparent_temperature_min:      [18.9, 13.1],
  precipitation_probability_max: [55, 5],
  precipitation_sum:             [3.2, 0],
  wind_speed_10m_max:            [18.4, 9.1],
  windgusts_10m_max:             [33.7, 15.2],
  uv_index_max:                  [9.3, 6.1],
  sunrise:                       ['2026-11-28T05:17', '2026-11-29T05:17'],
  sunset:                        ['2026-11-28T18:42', '2026-11-29T18:43'],
  weathercode:                   [61, 1],
};

// O mesmo dia como /api/weather/point?date= devolve: um valor por chave.
function achatar(daily, i) {
  const flat = {};
  for (const k of Object.keys(daily)) flat[k] = daily[k][i];
  return flat;
}

test('buildDay normaliza e arredonda os campos do Open-Meteo', () => {
  const d = WeatherRating.buildDay(DAILY, 0);
  assert.equal(d.dateStr, '2026-11-28');
  assert.equal(d.tMax, 31);        // 31.4 arredondado
  assert.equal(d.tSens, 34);
  assert.equal(d.chuva, 55);
  assert.equal(d.chuvaMm, 3.2);
  assert.equal(d.rajada, 33.7);
  assert.equal(d.isToday, true);   // índice 0
  assert.equal(typeof d.icon, 'string');
});

test('buildDayFlat devolve o mesmo dia que buildDay', () => {
  // É o que permite a aba Rotas usar esta escala sem recriar o mapeamento de
  // campos do Open-Meteo — a duplicação que a #184 removeu de js/routes.js.
  const porArray = WeatherRating.buildDay(DAILY, 1);
  const porFlat  = WeatherRating.buildDayFlat(achatar(DAILY, 1));
  assert.deepEqual({ ...porFlat, isToday: true }, { ...porArray, isToday: true });
  // `isToday` é a única divergência esperada: o dia achatado perdeu o índice.
  assert.equal(porFlat.isToday, false);
});

test('o veredito é idêntico pelos dois caminhos', () => {
  const porArray = WeatherRating.rating(WeatherRating.buildDay(DAILY, 0));
  const porFlat  = WeatherRating.rating(WeatherRating.buildDayFlat(achatar(DAILY, 0)));
  assert.deepEqual(porFlat, porArray);
  assert.equal(porArray.label, 'Médio (chuva)');
  assert.equal(porArray.alert, 'UV 9 — protetor solar obrigatório');
});

/* ── motivosTexto ─────────────────────────────────────────────────────── */

test('motivosTexto lista todos os fatores com valor e unidade', () => {
  const r = WeatherRating.rating(dia({ tMax: 39, vento: 45 }));
  assert.equal(WeatherRating.motivosTexto(r.motivos), 'calor 39 °C · vento 45 km/h');
  assert.equal(WeatherRating.motivosTexto(WeatherRating.rating(dia({ chuva: 45 })).motivos),
               'chuva 45%');
  assert.equal(WeatherRating.motivosTexto([]), '');
});
