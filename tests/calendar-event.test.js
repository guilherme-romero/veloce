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

/* ═══════════════════════════════════════════════════════════════════════
   A VOLTA — evento do Google → campos de passeio (#240 fatia 1)

   O que estes casos protegem, e que não aparece em tela nenhuma: o `🚲`
   que empilharia a cada round-trip, o fuso de um evento criado em outro
   país, e o marcador que precisa ser IGUAL na ida e na volta — se divergir,
   todo evento nosso volta do pull como "editado no Google".
═══════════════════════════════════════════════════════════════════════ */

const TZ = { timeZone: 'America/Sao_Paulo' };

test('volta: evento com hora devolve os cinco campos', () => {
  const r = CE.eventoParaRide({
    id: 'e1', summary: '🚲 Serra do Japi',
    start: { dateTime: '2026-04-02T08:00:00-03:00', timeZone: 'America/Sao_Paulo' },
    end: { dateTime: '2026-04-02T10:39:00-03:00', timeZone: 'America/Sao_Paulo' },
    description: 'levar banana',
  }, TZ);
  assert.ok(r.ok, r.motivo);
  assert.deepEqual(r.campos, {
    data: '2026-04-02', horaInicio: '08:00', tempoEstimado: '2h 39min',
    destino: 'Serra do Japi', notas: 'levar banana',
  });
});

test('volta: dia inteiro não inventa horário nem duração', () => {
  // O `end.date` do Google é EXCLUSIVO — tirar duração dele daria "24h" num
  // passeio que só não tem hora de largada marcada.
  const r = CE.eventoParaRide({
    id: 'e2', summary: 'Pedal livre',
    start: { date: '2026-05-10' }, end: { date: '2026-05-11' },
  }, TZ);
  assert.ok(r.ok);
  assert.equal(r.campos.data, '2026-05-10');
  assert.equal(r.campos.horaInicio, '');
  assert.equal(r.campos.tempoEstimado, '');
});

test('volta: o 🚲 SAI, e não empilha em round-trip', () => {
  // Sem remover, o destino do passeio mudaria sozinho a cada pull:
  // "Serra" → "🚲 Serra" → "🚲 🚲 Serra".
  const comUm = CE.eventoParaRide({ summary: '🚲 Serra', start: { date: '2026-05-10' } }, TZ);
  assert.equal(comUm.campos.destino, 'Serra');
  const comTres = CE.eventoParaRide({ summary: '🚲 🚲 🚲 Serra', start: { date: '2026-05-10' } }, TZ);
  assert.equal(comTres.campos.destino, 'Serra', 'emoji acumulado tem de ser limpo inteiro');
});

test('volta: o título padrão vira destino VAZIO (round-trip estável)', () => {
  const r = CE.eventoParaRide({ summary: '🚲 Passeio de bike', start: { date: '2026-05-10' } }, TZ);
  assert.equal(r.campos.destino, '', 'é o que o Veloce exibe como "Passeio de bike" de novo');
});

test('volta: o rodapé "— Veloce" e o resumo saem das notas', () => {
  const descricao = 'Distância: 40 km\nAltimetria: 500 m\nEsforço: Moderado\n\nlevar banana\n\n— Veloce';
  const r = CE.eventoParaRide({ summary: 'x', start: { date: '2026-05-10' }, description: descricao }, TZ);
  assert.equal(r.campos.notas, 'levar banana');
});

test('volta: descrição escrita por uma pessoa volta INTEIRA', () => {
  const texto = 'Encontro no posto\n\nlevar câmara de ar\nEsforço: ninguém sabe';
  const r = CE.eventoParaRide({ summary: 'x', start: { date: '2026-05-10' }, description: texto }, TZ);
  assert.equal(r.campos.notas, texto, 'nada de regex comendo texto do usuário');
});

test('volta: evento cancelado NÃO é projetado (exclusão é a fatia 2)', () => {
  const r = CE.eventoParaRide({ id: 'e', status: 'cancelled', start: { date: '2026-05-10' } }, TZ);
  assert.equal(r.ok, false);
  assert.match(r.motivo, /cancelado/);
});

test('volta: evento sem início legível é recusado, não adivinhado', () => {
  assert.equal(CE.eventoParaRide({ id: 'e' }, TZ).ok, false);
  assert.equal(CE.eventoParaRide({ id: 'e', start: { dateTime: 'ontem' } }, TZ).ok, false);
  assert.equal(CE.eventoParaRide({ id: 'e', start: { date: '2026-02-31' } }, TZ).ok, false);
  assert.equal(CE.eventoParaRide(null, TZ).ok, false);
});

test('volta: evento criado em OUTRO FUSO cai na hora de parede daqui', () => {
  // Evento criado pelo celular em Lisboa para as 13:00 de lá (UTC+1) é,
  // aqui, 09:00. Recortar a string daria 13:00 e o passeio largaria quatro
  // horas depois do que o usuário marcou.
  const r = CE.eventoParaRide({
    summary: 'x',
    start: { dateTime: '2026-07-10T13:00:00+01:00', timeZone: 'Europe/Lisbon' },
    end: { dateTime: '2026-07-10T15:00:00+01:00', timeZone: 'Europe/Lisbon' },
  }, TZ);
  assert.equal(r.campos.data, '2026-07-10');
  assert.equal(r.campos.horaInicio, '09:00');
  assert.equal(r.campos.tempoEstimado, '2h 00min', 'a duração não muda com o fuso');
});

test('volta: evento que atravessa a meia-noite mantém o dia da LARGADA', () => {
  const r = CE.eventoParaRide({
    summary: 'x',
    start: { dateTime: '2026-04-02T23:30:00-03:00' },
    end: { dateTime: '2026-04-03T02:09:00-03:00' },
  }, TZ);
  assert.equal(r.campos.data, '2026-04-02');
  assert.equal(r.campos.horaInicio, '23:30');
  assert.equal(r.campos.tempoEstimado, '2h 39min');
});

test('formatarDuracao bate caractere por caractere com o cliente', () => {
  // js/rides.js:34 — o minuto é preenchido com zero quando há hora, e NÃO
  // quando não há. Divergir aqui faria o round-trip reescrever o campo a
  // cada pull e o marcador nunca estabilizaria.
  assert.equal(CE.formatarDuracao(159), '2h 39min');
  assert.equal(CE.formatarDuracao(65), '1h 05min');
  assert.equal(CE.formatarDuracao(120), '2h 00min');
  assert.equal(CE.formatarDuracao(45), '45min');
  assert.equal(CE.formatarDuracao(0), '0min');
});

/* ── O marcador: ida e volta TÊM de dar o mesmo hash ─────────────────── */

test('marcador: o que escrevemos e o que o Google devolve dão o MESMO hash', () => {
  // É a supressão de eco inteira. O Google normaliza o `dateTime` que
  // enviamos (`2026-04-02T08:00:00` + timeZone) para a forma com offset
  // (`...-03:00`); hash do JSON cru nunca bateria, e todo evento nosso
  // voltaria do pull como edição alheia.
  const ride = {
    id: 'ride_x', data: '2026-04-02', destino: 'Serra', distancia: 40,
    altitude: 500, horaInicio: '08:00', tempoEstimado: '2h 39min', notas: 'banana',
  };
  const nosso = CE.montarEvento(ride, TZ).event;
  const comoGoogleDevolve = {
    ...nosso,
    start: { dateTime: '2026-04-02T08:00:00-03:00', timeZone: 'America/Sao_Paulo' },
    end: { dateTime: '2026-04-02T10:39:00-03:00', timeZone: 'America/Sao_Paulo' },
  };
  assert.equal(CE.marcadorDeEvento(nosso, TZ), CE.marcadorDeEvento(comoGoogleDevolve, TZ));
});

test('marcador muda quando QUALQUER um dos cinco campos muda', () => {
  const base = { data: '2026-04-02', horaInicio: '08:00', tempoEstimado: '2h', destino: 'A', notas: 'n' };
  const ref = CE.marcadorDeCampos(base);
  for (const campo of CE.CAMPOS_DA_VOLTA) {
    const mexido = { ...base, [campo]: base[campo] + 'x' };
    assert.notEqual(CE.marcadorDeCampos(mexido), ref, `${campo} tem de entrar no hash`);
  }
});

test('marcador IGNORA o que a volta não pode alterar', () => {
  // distancia/altitude/dificuldade não entram no hash: o evento do Google
  // não tem esses números, e incluí-los faria o marcador nunca bater.
  const a = CE.marcadorDeCampos({ data: '2026-04-02', destino: 'A', distancia: 40 });
  const b = CE.marcadorDeCampos({ data: '2026-04-02', destino: 'A', distancia: 999, dificuldade: 'alta' });
  assert.equal(a, b);
});

test('montarEvento grava a marca de origem, que é como o pull nos reconhece', () => {
  const ev = CE.montarEvento({ id: 'ride_abc', data: '2026-04-02' }, TZ).event;
  assert.equal(ev.extendedProperties.private.veloce, '1');
  assert.equal(ev.extendedProperties.private.veloceRideId, 'ride_abc');
  assert.equal(CE.rideIdMarcado(ev), 'ride_abc');
  // Evento do Google não tem a marca, e é isso que o distingue.
  assert.equal(CE.rideIdMarcado({ id: 'g1', summary: 'x' }), null);
  assert.equal(CE.rideIdMarcado({ extendedProperties: { private: {} } }), null);
});
