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
    // ⚠️ A MARCA DE ORIGEM (#240 fatia 1). Sem ela, a leitura não tem como
    // distinguir "evento que nós escrevemos" de "evento que o usuário criou
    // no Google", e o primeiro pull importaria de volta tudo o que acabamos
    // de exportar. O id derivado (`eventIdDeRide`) é a rede de segurança
    // para os eventos da v2.12.45, que nasceram ANTES desta marca existir —
    // mas depender só dele deixaria o evento sem como se explicar se o banco
    // local fosse perdido e restaurado de um backup antigo.
    //
    // Fica em `private`: só a própria service account lê. Valores têm de ser
    // string (a API rejeita número), e o Google preserva o que gravamos aqui
    // em toda edição feita na interface dele.
    extendedProperties: { private: { veloce: '1', veloceRideId: String(ride.id) } },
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

/* ═══════════════════════════════════════════════════════════════════════
   A VOLTA — evento do Google → campos de passeio (#240 fatia 1)

   Espelho de `montarEvento`, e tão puro quanto ele: sem rede, sem banco.
   Tudo o que é difícil na importação — o fuso de um evento criado em outro
   país, o `end` exclusivo do dia inteiro, o `🚲` que nós mesmos pusemos no
   título — se decide aqui e se testa sem tocar no Google.

   ── A LISTA FECHADA ────────────────────────────────────────────────────
   A volta altera CINCO campos, e só eles: `data`, `horaInicio`,
   `tempoEstimado`, `destino` e `notas`. Nunca `distancia`, `altitude` ou
   `dificuldade` — um evento do Google não tem como saber esses números, e
   deixá-los no escopo significaria zerar silenciosamente o que o usuário
   digitou no Veloce a cada edição feita no calendário.
═══════════════════════════════════════════════════════════════════════ */

const CAMPOS_DA_VOLTA = ['data', 'horaInicio', 'tempoEstimado', 'destino', 'notas'];
const PREFIXO_SUMMARY = '🚲';
const SUMMARY_PADRAO = 'Passeio de bike';

/* Tetos do texto que vem de FORA. O Google aceita `summary` da ordem de 1 KB
   e `description` de 8 KB, e este é o único caminho do projeto que escreve
   texto de terceiro em `rides` — compare com o `MAX_PROFILE_BYTES` de 16 KB
   do perfil. Uma recorrência de granularidade fina multiplicaria isso por
   milhares de linhas.

   ⚠️ O corte mora AQUI, na projeção, e não em quem grava no banco. O
   `marcador` é calculado sobre a projeção: cortar depois dela faria o hash
   do que está no banco nunca bater com o hash do que o Google devolve, e o
   passeio apareceria "editado" em TODO pull, para sempre. Cortar antes é
   determinístico — o mesmo evento sempre dá o mesmo hash. */
const MAX_DESTINO = 200;
const MAX_NOTAS = 4000;

/**
 * Minutos → o MESMO formato que o cliente escreve em `tempoEstimado`
 * (js/rides.js:34): "2h 39min", "1h 05min" com o minuto preenchido com
 * zero, "45min" quando não chega a uma hora.
 *
 * ⚠️ Tem de bater caractere por caractere com o do cliente. Se divergir, o
 * round-trip Veloce → Google → Veloce reescreveria o campo a cada pull e o
 * `marcador` nunca estabilizaria — o passeio apareceria "editado" para
 * sempre, sem ninguém ter editado nada.
 */
function formatarDuracao(min) {
  const total = Math.max(0, Math.round(Number(min) || 0));
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}min` : `${m}min`;
}

/**
 * O instante absoluto de um `dateTime` do Google, lido como hora de PAREDE
 * no fuso do calendário.
 *
 * ⚠️ Por que não basta recortar a string. O Google devolve
 * `2026-04-02T08:00:00-03:00`, e na maior parte dos casos o offset é o
 * nosso — mas não sempre: um evento criado pelo celular em outro país vem
 * com o offset de lá, e recortar `T08:00` gravaria 08:00 no passeio quando
 * o usuário vai largar às 03:00 aqui. `Intl` converte o instante para o
 * fuso nomeado sem dependência e sem tabela de horário de verão nossa.
 */
function instanteNoFuso(dateTime, timeZone = TZ_PADRAO) {
  const txt = String(dateTime || '');
  // ⚠️ Sem offset na string, a hora JÁ É a hora de parede do calendário —
  // é exatamente a forma que `montarEvento` escreve (`dateTime` local +
  // `timeZone` nomeada). Passar por `Date.parse` aqui leria a string no fuso
  // do PROCESSO: numa LXC em UTC, "08:00" viraria 05:00 no fuso do
  // calendário e o marcador do que acabamos de escrever nunca bateria com o
  // que o Google devolve. Recortar é o certo neste caso, não um atalho.
  const semOffset = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?$/.exec(txt);
  if (semOffset) return { data: semOffset[1], hora: `${semOffset[2]}:${semOffset[3]}` };

  const t = Date.parse(txt);
  if (!isFinite(t)) return null;
  let partes;
  try {
    partes = new Intl.DateTimeFormat('en-CA', {
      timeZone, year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit', hour12: false,
    }).formatToParts(new Date(t));
  } catch (_) {
    return null;   // fuso inválido na config: não adivinha
  }
  const p = {};
  for (const parte of partes) p[parte.type] = parte.value;
  // hourCycle h24 devolve "24" para a meia-noite em algumas versões do ICU.
  const hora = p.hour === '24' ? '00' : p.hour;
  if (!p.year || !p.month || !p.day || !hora || !p.minute) return null;
  return { data: `${p.year}-${p.month}-${p.day}`, hora: `${hora}:${p.minute}` };
}

/** Duração em minutos entre dois `dateTime`; null se não der para medir. */
function duracaoEntreMin(inicio, fim) {
  const a = Date.parse(String(inicio || ''));
  const b = Date.parse(String(fim || ''));
  if (!isFinite(a) || !isFinite(b)) return null;
  const min = Math.round((b - a) / 60000);
  return min > 0 ? min : null;
}

/**
 * `summary` → `destino`, desfazendo o que `montarEvento` fez.
 *
 * ⚠️ O `🚲` TEM de sair. Ele é decoração nossa, não dado: sem remover, cada
 * round-trip empilharia um emoji ("🚲 🚲 🚲 Serra") e o `destino` do passeio
 * mudaria sozinho a cada pull.
 *
 * Um evento do Google chamado literalmente "Passeio de bike" vira `destino`
 * vazio, que é o que o Veloce mostra como "Passeio de bike" de novo — o
 * round-trip é estável, e é por isso que o caso não é tratado como perda.
 */
function destinoDeSummary(summary) {
  let txt = String(summary || '').trim();
  while (txt.startsWith(PREFIXO_SUMMARY)) txt = txt.slice(PREFIXO_SUMMARY.length).trim();
  return txt === SUMMARY_PADRAO ? '' : txt;
}

/**
 * `description` → `notas`, desfazendo o rodapé que `descricao()` monta.
 *
 * Remove o bloco "— Veloce" (e tudo depois dele) e as linhas de resumo
 * `Distância:`/`Altimetria:`/`Esforço:` do começo. Numa descrição escrita
 * por uma pessoa no Google nada disso casa, e o texto volta inteiro.
 */
function notasDeDescricao(description) {
  const linhas = String(description || '').replace(/\r\n?/g, '\n').split('\n');
  const rodape = linhas.findIndex((l) => /^—\s*Veloce\s*$/.test(l.trim()));
  const corpo = rodape >= 0 ? linhas.slice(0, rodape) : linhas.slice();
  while (corpo.length && /^(Distância|Altimetria|Esforço):/.test(corpo[0].trim())) corpo.shift();
  while (corpo.length && !corpo[0].trim()) corpo.shift();
  while (corpo.length && !corpo[corpo.length - 1].trim()) corpo.pop();
  return corpo.join('\n');
}

/* Teto do intervalo de um evento de dia inteiro (#251). Um evento de um ano
   criaria 365 passeios; acima deste teto o evento não é importado, e isso é
   deliberado: recusar é reversível (basta encurtar o evento, ou criar o
   passeio à mão), desfazer 365 passeios na interface não é. Um mês cobre o
   Festive 500 e qualquer bloco de treino plausível; acima disso o evento é
   mais provavelmente férias ou viagem do que plano de pedal. */
const MAX_DIAS_SPAN = 31;

/**
 * Evento do Google → UM CONJUNTO de campos de passeio, um por dia (#251).
 *
 * Evento com hora é sempre um dia. Evento de DIA INTEIRO pode cruzar vários:
 * o `end.date` do Google é EXCLUSIVO, então `[start.date, end.date)` são os
 * dias que ele cobre — 24/12→01/01 são os oito dias de 24 a 31.
 *
 * Até a #251 o `end.date` era descartado inteiro, com a justificativa (certa)
 * de que ele não dá duração DENTRO do dia. O que passava calado era o
 * intervalo ENTRE dias: "Rapha 500 (60km/dia)", de 24/12 a 31/12, virava um
 * único passeio no dia 24.
 *
 * @return {{ok: true, campos: Object[], span: number}|{ok: false, motivo: string}}
 */
function eventoParaRides(event, { timeZone = TZ_PADRAO } = {}) {
  const r = eventoParaRide(event, { timeZone });
  if (!r.ok) return r;

  const inicio = event.start || {};
  const fim = event.end || {};
  // Só dia inteiro tem intervalo em DIAS. Com hora, `end` é fim no mesmo dia
  // (ou a virada de madrugada, que `duracaoEntreMin` já trata como duração).
  if (!inicio.date || !dataValida(fim.date || '')) {
    return { ok: true, campos: [r.campos], span: 1 };
  }

  const dias = [];
  for (let d = inicio.date; d < fim.date; d = somaDias(d, 1)) {
    dias.push(d);
    if (dias.length > MAX_DIAS_SPAN) {
      return { ok: false, motivo: `intervalo de mais de ${MAX_DIAS_SPAN} dias: ${inicio.date}..${fim.date}` };
    }
  }
  // `end.date` igual ou anterior ao `start.date` é evento degenerado; vale o
  // dia do início, que é o que o Google mostra na agenda.
  if (!dias.length) return { ok: true, campos: [r.campos], span: 1 };

  return {
    ok: true,
    campos: dias.map((data) => ({ ...r.campos, data })),
    span: dias.length,
  };
}

/**
 * Evento do Google → os cinco campos de passeio (o PRIMEIRO dia, quando o
 * evento cruza vários). Quem importa quer `eventoParaRides`; esta segue sendo
 * a base da projeção e o que o marcador de um passeio usa, que é sempre de um
 * dia só.
 *
 * @return {{ok: true, campos: Object}|{ok: false, motivo: string}}
 */
function eventoParaRide(event, { timeZone = TZ_PADRAO } = {}) {
  if (!event || typeof event !== 'object') return { ok: false, motivo: 'evento vazio' };
  // 'cancelled' é como o sync incremental anuncia exclusão. Ignorar aqui é
  // DELIBERADO: apagar passeio por causa do Google é a fatia 2, a única
  // parte desta feature que destrói dado de treino.
  if (event.status === 'cancelled') return { ok: false, motivo: 'evento cancelado' };

  const inicio = event.start || {};
  const fim = event.end || {};
  const comuns = {
    destino: destinoDeSummary(event.summary).slice(0, MAX_DESTINO),
    notas: notasDeDescricao(event.description).slice(0, MAX_NOTAS),
  };

  // Dia inteiro: `start.date` presente. O `end.date` do Google é EXCLUSIVO,
  // então não dá para tirar duração dele — e não faz sentido: passeio sem
  // horário de largada é justamente o que o Veloce representa com
  // `horaInicio` vazio.
  if (inicio.date) {
    if (!dataValida(inicio.date)) {
      return { ok: false, motivo: `data invalida: ${JSON.stringify(inicio.date)}` };
    }
    return { ok: true, campos: { data: inicio.date, horaInicio: '', tempoEstimado: '', ...comuns } };
  }

  const ini = instanteNoFuso(inicio.dateTime, timeZone);
  if (!ini) return { ok: false, motivo: 'evento sem inicio legivel' };
  const dur = duracaoEntreMin(inicio.dateTime, fim.dateTime);
  return {
    ok: true,
    campos: {
      data: ini.data, horaInicio: ini.hora,
      tempoEstimado: dur == null ? '' : formatarDuracao(dur),
      ...comuns,
    },
  };
}

/**
 * O hash dos cinco campos, como estavam na última reconciliação.
 *
 * ⚠️ É calculado sobre a PROJEÇÃO em campos de passeio, nunca sobre o JSON
 * do evento. O Google normaliza o que recebe: mandamos
 * `{dateTime:'2026-04-02T08:00:00', timeZone:'America/Sao_Paulo'}` e ele
 * devolve `2026-04-02T08:00:00-03:00`. Hash do texto cru nunca bateria com
 * o que acabamos de escrever, e todo evento nosso voltaria do pull como
 * "editado no Google" — o eco que esta marca existe para suprimir.
 */
function marcadorDeCampos(campos) {
  const c = campos || {};
  const canon = JSON.stringify(CAMPOS_DA_VOLTA.map((k) => String(c[k] == null ? '' : c[k])));
  return crypto.createHash('sha1').update(canon).digest('hex');
}

/** O marcador de um evento como o Google o devolve; null se ilegível. */
function marcadorDeEvento(event, opts) {
  const r = eventoParaRide(event, opts);
  return r.ok ? marcadorDeCampos(r.campos) : null;
}

/** O passeio é nosso e o evento diz isso? (a marca de `montarEvento`) */
function rideIdMarcado(event) {
  const priv = event && event.extendedProperties && event.extendedProperties.private;
  const id = priv && priv.veloceRideId;
  return id ? String(id) : null;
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
  // A volta (#240 fatia 1)
  eventoParaRide, eventoParaRides, MAX_DIAS_SPAN,
  marcadorDeCampos, marcadorDeEvento, rideIdMarcado,
  formatarDuracao, instanteNoFuso, duracaoEntreMin, destinoDeSummary, notasDeDescricao,
  DURACAO_PADRAO_MIN, TZ_PADRAO, CAMPOS_DA_VOLTA, MAX_DESTINO, MAX_NOTAS,
};
