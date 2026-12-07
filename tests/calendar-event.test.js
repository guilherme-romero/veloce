'use strict';
/* Tradução de passeio → evento do Google (#calendar).
 *
 * Este arquivo cobre o que é difícil de ver na tela e fácil de errar no
 * código: a virada de dia, o fim EXCLUSIVO do dia inteiro, e o campo de
 * data que é string livre no banco. Nada aqui toca rede — o builder é puro
 * exatamente para que estes casos sejam baratos.
 *
 * ⚠️ `require` direto, sem o shim `tests/core-load.js`: o builder NÃO está
 * em js/core/ porque não roda no cliente (ver o cabeçalho do módulo).
 */
const test = require('node:test');
const assert = require('node:assert');
const CE = require('../server/services/calendar-event.js');

const base = {
  id: 'ride_abc123_xyz', data: '2026-12-20', destino: 'Serra do Japi',
  distancia: 82.5, altitude: 1108, horaInicio: '06:30',
  tempoEstimado: '3h 20min', dificuldade: 'alta', notas: '',
};
const ride = (over) => ({ ...base, ...over });

/* ── parseDuracaoMin ──────────────────────────────────────────────────── */

test('parseDuracaoMin aceita as formas que o cliente grava', () => {
  assert.equal(CE.parseDuracaoMin('2h 39min'), 159);
  assert.equal(CE.parseDuracaoMin('45min'), 45);
  assert.equal(CE.parseDuracaoMin('1h'), 60);
  assert.equal(CE.parseDuracaoMin('1h30'), 90);
  assert.equal(CE.parseDuracaoMin('2 h 05 min'), 125);
  assert.equal(CE.parseDuracaoMin('150'), 150, 'número cru conta como minutos');
});

test('parseDuracaoMin devolve null para vazio e lixo, e nunca lança', () => {
  for (const v of ['', null, undefined, '~2h', 'abc', {}, [], NaN]) {
    assert.equal(CE.parseDuracaoMin(v), null, `${JSON.stringify(v)} deveria ser null`);
  }
});

test('duração ilegível cai no padrão em vez de derrubar o evento', () => {
  const { ok, event } = CE.montarEvento(ride({ tempoEstimado: 'uma eternidade' }));
  assert.ok(ok);
  // 06:30 + 90min padrão
  assert.equal(event.end.dateTime, '2026-12-20T08:00:00');
});

/* ── Virada de dia: o caso que produz evento inválido se errado ───────── */

test('23:30 + 2h39min termina NO DIA SEGUINTE', () => {
  const { ok, event } = CE.montarEvento(ride({ horaInicio: '23:30', tempoEstimado: '2h 39min' }));
  assert.ok(ok);
  assert.equal(event.start.dateTime, '2026-12-20T23:30:00');
  assert.equal(event.end.dateTime, '2026-12-21T02:09:00', 'o fim tem de rolar o dia');
  assert.ok(event.end.dateTime > event.start.dateTime, 'fim antes do início é evento inválido');
});

test('a virada atravessa fim de mês e fim de ano', () => {
  const dez31 = CE.montarEvento(ride({ data: '2026-12-31', horaInicio: '22:00', tempoEstimado: '3h' }));
  assert.equal(dez31.event.end.dateTime, '2027-01-01T01:00:00');
  const fev28 = CE.montarEvento(ride({ data: '2028-02-28', horaInicio: '23:00', tempoEstimado: '2h' }));
  assert.equal(fev28.event.end.dateTime, '2028-02-29T01:00:00', '2028 é bissexto');
});

/* ── Dia inteiro ─────────────────────────────────────────────────────── */

test('sem hora de largada o evento é de dia inteiro, com fim EXCLUSIVO', () => {
  const { ok, event } = CE.montarEvento(ride({ horaInicio: '' }));
  assert.ok(ok);
  assert.equal(event.start.date, '2026-12-20');
  // O Google trata `end.date` de all-day como exclusivo: igual ao início,
  // o evento é inválido. É o off-by-one clássico desta API.
  assert.equal(event.end.date, '2026-12-21');
  assert.ok(!event.start.dateTime && !event.end.dateTime, 'all-day não leva dateTime');
});

test('all-day no último dia do mês rola o mês', () => {
  const { event } = CE.montarEvento(ride({ data: '2026-11-30', horaInicio: '' }));
  assert.equal(event.end.date, '2026-12-01');
});

/* ── Fuso ────────────────────────────────────────────────────────────── */

test('dateTime é LOCAL com timeZone nomeada — nunca Z nem offset embutido', () => {
  const { event } = CE.montarEvento(ride());
  for (const ponta of ['start', 'end']) {
    assert.match(event[ponta].dateTime, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    assert.ok(!/[Zz]|[+-]\d{2}:\d{2}$/.test(event[ponta].dateTime),
      `${ponta} com fuso embutido faz o resultado depender da TZ do servidor`);
    assert.equal(event[ponta].timeZone, 'America/Sao_Paulo');
  }
});

test('o fuso é parameterizável sem mexer no módulo', () => {
  const { event } = CE.montarEvento(ride(), { timeZone: 'Europe/Lisbon' });
  assert.equal(event.start.timeZone, 'Europe/Lisbon');
});

/* ── Validação: `data` é string livre no banco ────────────────────────── */

test('validar reprova data malformada e data que não existe', () => {
  assert.match(CE.validar(ride({ data: '10/01/2026' })), /data invalida/);
  assert.match(CE.validar(ride({ data: '' })), /data invalida/);
  assert.match(CE.validar(ride({ data: '2026-13-01' })), /data invalida/);
  assert.match(CE.validar(ride({ data: '2026-02-31' })), /data invalida/,
    'casa a regex mas não existe no calendário');
  assert.match(CE.validar(ride({ data: '2027-02-29' })), /data invalida/, '2027 não é bissexto');
  assert.equal(CE.validar(ride({ data: '2028-02-29' })), null, '2028 é bissexto');
});

test('validar reprova hora quebrada, mas hora VAZIA é legítima', () => {
  assert.match(CE.validar(ride({ horaInicio: '7h' })), /hora de inicio invalida/);
  assert.match(CE.validar(ride({ horaInicio: '25:00' })), /hora de inicio invalida/);
  assert.match(CE.validar(ride({ horaInicio: '06:60' })), /hora de inicio invalida/);
  assert.equal(CE.validar(ride({ horaInicio: '' })), null, 'sem hora = dia inteiro, não erro');
  assert.equal(CE.validar(ride({ horaInicio: '6:30' })), null, 'H:MM sem zero à esquerda serve');
});

test('montarEvento devolve ok:false com motivo, sem lançar', () => {
  const r = CE.montarEvento(ride({ data: 'ontem' }));
  assert.equal(r.ok, false);
  assert.match(r.motivo, /data invalida/);
  assert.equal(r.event, undefined);
  assert.doesNotThrow(() => CE.montarEvento(null));
  assert.equal(CE.montarEvento(null).ok, false);
});

/* ── deveSincronizar: a fonte única da regra de futuro ────────────────── */

test('só passeio de hoje em diante sincroniza', () => {
  const hoje = '2026-12-07';
  assert.equal(CE.deveSincronizar(ride({ data: '2026-12-20' }), hoje), true);
  assert.equal(CE.deveSincronizar(ride({ data: hoje }), hoje), true, 'hoje conta');
  assert.equal(CE.deveSincronizar(ride({ data: '2026-12-06' }), hoje), false);
  // O import de backup traz histórico; sem este corte o Google receberia
  // centenas de passeios de meses atrás.
  assert.equal(CE.deveSincronizar(ride({ data: '2025-01-01' }), hoje), false);
});

test('passeio invalido não sincroniza, mesmo sendo futuro', () => {
  assert.equal(CE.deveSincronizar(ride({ data: 'amanhã' }), '2026-12-07'), false);
});

/* ── Id do evento ────────────────────────────────────────────────────── */

test('o id do evento cabe no alfabeto base32hex que o Google exige', () => {
  const id = CE.eventIdDeRide('ride_abc123_xyz');
  assert.equal(id.length, 40);
  // a-v minúsculas e 0-9, de 5 a 1024 chars. Hex minúsculo é subconjunto.
  assert.match(id, /^[0-9a-v]{5,1024}$/);
  assert.equal(id, CE.eventIdDeRide('ride_abc123_xyz'), 'determinístico');
  assert.notEqual(id, CE.eventIdDeRide('ride_abc123_xyw'));
});

test('o id cru do passeio NÃO serviria — é o motivo do hash', () => {
  // `ride_<base36>_<rand>` tem '_', fora do alfabeto permitido.
  assert.ok(!/^[0-9a-v]+$/.test('ride_abc123_xyz'));
});

/* ── Descrição ───────────────────────────────────────────────────────── */

test('a descrição traz os campos preenchidos e omite os vazios', () => {
  const { event } = CE.montarEvento(ride({ notas: 'levar caramanhola extra' }));
  assert.match(event.description, /Distância: 82\.5 km/);
  assert.match(event.description, /Altimetria: 1108 m/);
  assert.match(event.description, /Esforço: Pesado/);
  assert.match(event.description, /levar caramanhola extra/);

  const magro = CE.montarEvento(ride({ distancia: 0, altitude: 0, notas: '', dificuldade: 'media' }));
  assert.ok(!/Distância/.test(magro.event.description), 'zero não vira linha');
  assert.ok(!/Altimetria/.test(magro.event.description));
});

test('o título usa o destino, e tem queda quando não há', () => {
  assert.match(CE.montarEvento(ride()).event.summary, /Serra do Japi/);
  assert.match(CE.montarEvento(ride({ destino: '  ' })).event.summary, /Passeio de bike/);
});

test('lembretes vão explicitamente desligados', () => {
  // Sem isto, um resync de dezenas de passeios futuros vira dezenas de
  // alarmes no celular, de uma vez.
  const { event } = CE.montarEvento(ride());
  assert.equal(event.reminders.useDefault, false);
  assert.deepEqual(event.reminders.overrides, []);
});

/* ── Classificação de erro ───────────────────────────────────────────── */

test('400 de dado inválido é permanente — é o que entupiria a fila', () => {
  assert.equal(CE.classificarErro(400, 'Invalid value for: start'), 'permanente');
});

test('o DESCONHECIDO é transitório — a lição do #194 pelo avesso', () => {
  // Marcar permanente o que era transitório silencia a retentativa com as
  // próprias mãos. Na dúvida, retente.
  assert.equal(CE.classificarErro(0, ''), 'transitorio');
  assert.equal(CE.classificarErro(418, 'sou um bule'), 'transitorio');
  assert.equal(CE.classificarErro(undefined, undefined), 'transitorio');
});

test('rate limit e 5xx são transitórios', () => {
  assert.equal(CE.classificarErro(429, 'rateLimitExceeded'), 'transitorio');
  assert.equal(CE.classificarErro(403, 'userRateLimitExceeded'), 'transitorio');
  assert.equal(CE.classificarErro(500, ''), 'transitorio');
  assert.equal(CE.classificarErro(503, ''), 'transitorio');
});

test('credencial é transitória DE PROPÓSITO', () => {
  // 401/403 acontece quando a chave gira ou o calendário deixa de estar
  // compartilhado. O conserto é externo, e aí o retry funciona sozinho —
  // marcar permanente exigiria intervenção manual para religar.
  assert.equal(CE.classificarErro(401, 'Invalid Credentials'), 'transitorio');
  assert.equal(CE.classificarErro(403, 'forbidden'), 'transitorio');
});

test('400 que é rate limit disfarçado continua transitório', () => {
  assert.equal(CE.classificarErro(400, 'quota exceeded'), 'transitorio');
});
