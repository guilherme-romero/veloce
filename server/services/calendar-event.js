/* ═══════════════════════════════════════════════════════════════════════
   CALENDAR-EVENT — tradução PURA de um passeio do Veloce para o corpo de um
   evento do Google Calendar. Sem rede, sem banco, sem `fetch`: é aqui que
   vive todo o julgamento, e é por isso que dá para testar o difícil
   (virada de dia, dia inteiro, data podre) sem tocar no Google.

   ── Por que NÃO está em js/core/ ───────────────────────────────────────
   A regra da casa é "regra que roda no cliente E no servidor vai para
   js/core/*". Este builder só roda no SERVIDOR — a UI não monta evento
   nenhum. Pôr em js/core/ custaria entrada nos três HTML, no SHELL do
   service worker e no bump de `?v=`, mandando bytes mortos ao navegador.
   Se um dia a tela precisar dizer "este passeio vira evento de dia
   inteiro", é só esse predicado que migra.

   ── O shape de entrada ────────────────────────────────────────────────
   O passeio NORMALIZADO em camelCase, o mesmo que `rowToRide` devolve em
   server/routes/rides.js e que Storage.getRides() entrega no cliente:
   { id, data, destino, distancia, altitude, horaInicio, tempoEstimado,
     dificuldade, notas }.

   ⚠️ `data`, `horaInicio` e `tempoEstimado` são STRING LIVRE no banco: a
   rota de passeios (server/routes/rides.js:29-43) só coage tipos, não
   valida formato. Então lixo já está lá dentro hoje, e quem decide se dá
   para montar um evento é `validar`. O contrato é: validação reprovada
   significa "este passeio não sincroniza", NUNCA "rejeite o passeio" — o
   passeio é o produto, o calendário é acessório.
═══════════════════════════════════════════════════════════════════════ */
'use strict';
const crypto = require('crypto');

// Duração quando o passeio não tem `tempoEstimado` legível. 90 min é a
// ordem de grandeza de um passeio curto; o número exato importa pouco,
// porque o valor real vem calculado da distância na maioria dos casos.
const DURACAO_PADRAO_MIN = 90;
const TZ_PADRAO = 'America/Sao_Paulo';

const DIFICULDADE_LABEL = { baixa: 'Leve', media: 'Moderado', alta: 'Pesado' };

/* ── Datas e horas, em minutos ──────────────────────────────────────────
   Toda a aritmética é em minutos sobre inteiros. NADA aqui constrói um
   instante absoluto (`new Date(...)` com fuso) para somar duração: o
   servidor pode estar em qualquer TZ, e o evento tem de sair no fuso
   NOMEADO que o Google recebe. Misturar as duas coisas é como se produz
   evento 3h deslocado sem ninguém perceber. */

const RE_DATA = /^(\d{4})-(\d{2})-(\d{2})$/;
const RE_HORA = /^(\d{1,2}):(\d{2})$/;

/** A data existe de verdade? `2026-02-31` casa a regex e não existe. */
function dataValida(iso) {
  const m = RE_DATA.exec(String(iso || ''));
  if (!m) return false;
  const [, a, mes, d] = m.map(Number);
  if (mes < 1 || mes > 12 || d < 1) return false;
  // Dia 0 do mês seguinte = último dia deste mês. Cobre ano bissexto sem tabela.
  return d <= new Date(Date.UTC(a, mes, 0)).getUTCDate();
}

/** "H:MM" ou "HH:MM" → minutos desde a meia-noite; null se não for hora. */
function horaEmMinutos(hhmm) {
  const m = RE_HORA.exec(String(hhmm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const min = Number(m[2]);
  if (h > 23 || min > 59) return null;
  return h * 60 + min;
}

/** Soma `n` dias a uma data ISO, em UTC — só aritmética de calendário. */
function somaDias(iso, n) {
  const [a, mes, d] = iso.split('-').map(Number);
  const base = new Date(Date.UTC(a, mes - 1, d));
  base.setUTCDate(base.getUTCDate() + n);
  return base.toISOString().slice(0, 10);
}

/**
 * `data` + minutos desde a meia-noite → { data, hora: 'HH:MM' }, rolando
 * para os dias seguintes quando passa da meia-noite.
 * ⚠️ É o caso que um passeio das 23:30 com 2h39min produz, e ele TEM de
 * cair no dia seguinte: um `end` antes do `start` é evento inválido.
 */
function instante(dataISO, minutosDoDia) {
  const diasExtra = Math.floor(minutosDoDia / 1440);
  const resto = ((minutosDoDia % 1440) + 1440) % 1440;
  const hh = String(Math.floor(resto / 60)).padStart(2, '0');
  const mm = String(resto % 60).padStart(2, '0');
  return { data: diasExtra ? somaDias(dataISO, diasExtra) : dataISO, hora: `${hh}:${mm}` };
}

/**
 * "2h 39min" → 159. Tolera "45min", "1h", "1h30", "2 h 05 min", "150"
 * (minutos puros) e devolve null para vazio e para lixo — nunca lança.
 * O campo é string livre preenchida pelo cliente (js/rides.js:28), então
 * formato novo é questão de tempo.
 */
function parseDuracaoMin(txt) {
  const s = String(txt || '').toLowerCase().replace(/\s+/g, '');
  if (!s) return null;
  const mHM = /^(\d{1,2})h(?:(\d{1,2})(?:min)?)?$/.exec(s);
  if (mHM) return Number(mHM[1]) * 60 + Number(mHM[2] || 0);
  const mMin = /^(\d{1,4})min$/.exec(s);
  if (mMin) return Number(mMin[1]);
  const mNum = /^(\d{1,4})$/.exec(s);
  if (mNum) return Number(mNum[1]);
  return null;
}

/**
 * O id do evento no Google, derivado do id do passeio.
 *
 * O Google aceita id fornecido na criação, mas exige **base32hex**: só
 * `a-v` minúsculas e `0-9`, de 5 a 1024 caracteres. O id do passeio
 * (`ride_<base36>_<rand>`, js/storage.js:79) tem `_` e não serve. O sha1
 * em hex dá 40 caracteres dentro do alfabeto permitido, é determinístico
 * e dispensa tabela de mapeamento: o mesmo passeio sempre aponta para o
 * mesmo evento, então upsert e delete são idempotentes de graça.
 */
function eventIdDeRide(rideId) {
  return crypto.createHash('sha1').update(String(rideId)).digest('hex');
}

/**
 * @return {string|null} motivo de não dar para sincronizar, ou null.
 */
function validar(ride) {
  if (!ride || !ride.id) return 'passeio sem id';
  if (!dataValida(ride.data)) return `data invalida: ${JSON.stringify(ride.data || '')}`;
  const h = String(ride.horaInicio || '').trim();
  if (h && horaEmMinutos(h) === null) return `hora de inicio invalida: ${JSON.stringify(h)}`;
  return null;
}

/**
 * Este passeio entra no calendário?
 *
 * FONTE ÚNICA da regra de futuro-vs-passado, consumida pelas rotas e pelo
 * resync. Passado não vai: o import de um backup traz histórico, e
 * encher o Google com passeios de meses atrás não serve a ninguém — a
 * decisão registrada é "só os futuros".
 */
function deveSincronizar(ride, hojeISO) {
  if (validar(ride)) return false;
  return String(ride.data) >= String(hojeISO);
}

function descricao(ride) {
  const linhas = [];
  const dist = Number(ride.distancia);
  const alt = Number(ride.altitude);
  if (isFinite(dist) && dist > 0) linhas.push(`Distância: ${dist} km`);
  if (isFinite(alt) && alt > 0) linhas.push(`Altimetria: ${alt} m`);
  const label = DIFICULDADE_LABEL[ride.dificuldade];
  if (label) linhas.push(`Esforço: ${label}`);
  const notas = String(ride.notas || '').trim();
  if (notas) linhas.push('', notas);
  linhas.push('', '— Veloce');
  return linhas.join('\n');
}

/**
 * @param  {Object} ride
 * @param  {string} [opts.timeZone]
 * @return {{ok: true, event: Object}|{ok: false, motivo: string}}
 */
function montarEvento(ride, { timeZone = TZ_PADRAO } = {}) {
  const motivo = validar(ride);
  if (motivo) return { ok: false, motivo };

  const destino = String(ride.destino || '').trim();
  const event = {
    id: eventIdDeRide(ride.id),
    summary: destino ? `🚲 ${destino}` : '🚲 Passeio de bike',
    description: descricao(ride),
    // ⚠️ Sem isto, um resync de dezenas de passeios futuros dispara dezenas
    // de alarmes no celular de uma vez — o calendário aplicaria os
    // lembretes padrão da conta a cada evento criado.
    reminders: { useDefault: false, overrides: [] },
    // O evento é escrito por uma service account; o organizer é ela, e não
    // há convidado nenhum. Explícito para nunca disparar e-mail.
    transparency: 'opaque',
  };

  const iniMin = horaEmMinutos(ride.horaInicio);
  if (iniMin === null) {
    // Sem horário de largada: evento de DIA INTEIRO.
    // ⚠️ No Google o `end.date` de all-day é EXCLUSIVO — tem de ser o dia
    // seguinte. Com `end.date === start.date` o evento é inválido.
    event.start = { date: ride.data };
    event.end = { date: somaDias(ride.data, 1) };
    return { ok: true, event };
  }

  const dur = parseDuracaoMin(ride.tempoEstimado) || DURACAO_PADRAO_MIN;
  const fim = instante(ride.data, iniMin + dur);
  const ini = instante(ride.data, iniMin);
  // `dateTime` LOCAL + `timeZone` nomeada. Nunca um instante com `Z` ou
  // offset embutido: aí o resultado passaria a depender do fuso da LXC.
  event.start = { dateTime: `${ini.data}T${ini.hora}:00`, timeZone };
  event.end = { dateTime: `${fim.data}T${fim.hora}:00`, timeZone };
  return { ok: true, event };
}

/**
 * Erro do Google → 'permanente' (não insista) ou 'transitorio' (retente).
 *
 * ⚠️ O default é TRANSITÓRIO, e isso é deliberado. A lição do #194 foi
 * "não carimbe falha, porque o carimbo é o guard e você silencia a
 * retentativa"; aqui o mesmo erro aparece invertido — marcar como
 * permanente o que era transitório silencia a retentativa com as próprias
 * mãos. Na dúvida, retente.
 *
 * `permanente` é só para o que nunca vai mudar de resposta: dado inválido.
 * Credencial (401/403) é transitória DE PROPÓSITO: o conserto é externo
 * (recompartilhar o calendário, trocar a chave) e o retry passa a
 * funcionar sozinho depois dele.
 */
function classificarErro(status, corpo) {
  const txt = String(corpo || '').toLowerCase();
  const rateLimit = /ratelimit|quota|userratelimit/.test(txt);
  if (status === 400 && !rateLimit) return 'permanente';
  if (status === 404 || status === 410) return 'permanente';
  return 'transitorio';
}

module.exports = {
  montarEvento, validar, deveSincronizar, classificarErro,
  parseDuracaoMin, eventIdDeRide, dataValida, horaEmMinutos, instante, somaDias,
  DURACAO_PADRAO_MIN, TZ_PADRAO,
};
