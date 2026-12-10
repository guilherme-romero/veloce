/* ═══════════════════════════════════════════════════════════════════════
   CALENDAR-OUTBOX — a fila entre o passeio e o Google. As rotas de
   /api/rides não chamam o Google no caminho da requisição: enfileiram
   aqui, e a drenagem acontece depois.

   ── Por que fila, e não chamada direta ─────────────────────────────────
   Três motivos, todos medidos no código e não hipotéticos:

   1. O passeio é o produto; o calendário é acessório. Google fora não pode
      fazer o POST /api/rides falhar.
   2. **Burst.** `clampWeeks` tem teto 52 (js/core/rides-schedule.js) e os
      mutators do Storage são fire-and-forget (js/storage.js:236-255): um
      clique em "repetir 52 semanas" dispara 53 POSTs EM PARALELO. O import
      de backup chega a 1000 (js/storage.js:417). Chamada direta viraria
      1000 requisições simultâneas ao mesmo calendário — rate limit na
      certa, e cada falha contaminando o passeio que a causou.
   3. **Retentativa.** 5xx, timeout e rate limit precisam de uma segunda
      chance que o caminho da requisição não tem como dar.

   ── A chave do desenho: ride_id é PRIMARY KEY ──────────────────────────
   A tabela é um MAPA DE ESTADO DESEJADO por passeio, não um log de
   operações. `INSERT ... ON CONFLICT(ride_id) DO UPDATE` faz o último
   estado ganhar, e isso resolve de graça o que numa fila append-only seria
   ordenação e conflito:

     • criar + editar + editar antes de drenar  → UMA escrita no Google
     • criar + excluir antes de drenar          → sobra só o delete, e
                                                  nenhum evento chega a existir
     • re-import do mesmo backup                → não duplica

   ── E a fila não guarda o payload ──────────────────────────────────────
   O drenador lê o passeio de `rides` na hora. Assim nunca envia estado
   velho, e três edições viram um upsert do estado final. Só é possível
   porque o id do evento é DERIVÁVEL do id do passeio sem precisar do
   payload (calendar-event.eventIdDeRide).

   ⚠️ Nada de `claimed_at` persistido para controlar concorrência. Seria o
   carimbo-que-é-guard do #194 de novo: um crash no meio da drenagem
   deixaria linhas reivindicadas para sempre, silenciando a própria
   retentativa. Com um processo só (um Fastify por veloce-api.service), o
   single-flight em memória basta.
═══════════════════════════════════════════════════════════════════════ */
'use strict';
const CE = require('./calendar-event');
const googleCalendar = require('./google-calendar');
const config = require('../config');
// `diaLocalKey` delega em Utils.dataLocalISO (js/utils.js), a fonte única de
// "hoje no fuso local". ⚠️ Nunca `toISOString().slice(0,10)` aqui: num fuso
// -03:00, das 21h à meia-noite ele devolve o dia seguinte, e um passeio de
// hoje passaria a contar como passado (é o BUG-#88).
const { diaLocalKey } = require('../utils/datas');

// Teto de operações por passada. Mantém o burst de 1000 sob controle sem
// precisar de agendamento fino: o resto sai nas passadas seguintes.
const DRAIN_MAX_OPS = 25;
// Depois deste número de falhas transitórias a linha vira 'morto'. Com o
// backoff abaixo, dá algumas horas de janela para consertar o que é
// externo (chave girada, calendário descompartilhado). Saída manual:
// POST /api/calendar/resync reenfileira tudo e zera as tentativas.
const MAX_TENTATIVAS = 8;
const BACKOFF_MIN = [5, 10, 20, 40, 60, 60, 60, 60];
// Debounce do gatilho imediato: 53 POSTs em 200ms têm de virar UMA passada.
const DEBOUNCE_MS = 1500;

let _drenando = null;        // Promise da passada em voo (single-flight)
let _pedidoPendente = false; // enqueue chegou durante a passada
let _timerDebounce = null;

function _agoraISO() { return new Date().toISOString(); }

function _proximaTentativaISO(tentativas) {
  const min = BACKOFF_MIN[Math.min(tentativas, BACKOFF_MIN.length - 1)];
  return new Date(Date.now() + min * 60 * 1000).toISOString();
}

/** O toggle do Perfil. Opt-in: ausente = DESLIGADO (molde do Telegram). */
function toggleLigado(db) {
  try {
    const row = db.prepare('SELECT payload FROM user_profile WHERE id = 1').get();
    if (!row || !row.payload) return false;
    return !!JSON.parse(row.payload).googleCalendarSync;
  } catch (_) {
    // Falha de leitura NÃO liga a integração por acidente — escrever em
    // serviço de terceiro é opt-in, e o modo de falha certo é não escrever.
    return false;
  }
}

function habilitado(db) {
  return googleCalendar.isConfigured() && toggleLigado(db);
}

/* ── O id do evento, e por que ele não é SÓ o sha1 (#240 fatia 1) ──────
   Enquanto a sincronização era de ida, `event_id = sha1(ride_id)` bastava:
   todo evento tinha nascido aqui. Com a volta, existe passeio cujo evento
   nasceu NO GOOGLE, com id aleatório do Google — e para ele o sha1 aponta
   para um evento que não existe.

   ⚠️ Sem esta consulta, editar no Veloce um passeio importado criaria um
   SEGUNDO evento (o do id derivado) e deixaria o original intocado: o
   passeio apareceria duplicado no calendário, e para sempre. O vínculo é a
   fonte da verdade quando existe; o sha1 é o default de quem nasceu aqui. */
function eventIdDe(db, rideId) {
  try {
    const l = db.prepare('SELECT event_id FROM calendar_links WHERE ride_id = ? LIMIT 1')
      .get(rideId);
    if (l && l.event_id) return l.event_id;
  } catch (_) { /* banco antigo sem a tabela: cai no derivado */ }
  return CE.eventIdDeRide(rideId);
}

/**
 * Registra o vínculo depois de escrever no Google, com o marcador do estado
 * que acabamos de gravar.
 *
 * É o que SUPRIME O ECO: no pull seguinte, o evento volta com exatamente
 * estes cinco campos, o hash bate e o Veloce não importa de volta o que
 * acabou de exportar. O marcador é calculado sobre a PROJEÇÃO do evento em
 * campos de passeio — nunca sobre o JSON, que o Google normaliza.
 */
function _vincularAposUpsert(db, rideId, event) {
  try {
    const marcador = CE.marcadorDeEvento(event, { timeZone: config.GOOGLE_CALENDAR_TZ });
    const atual = db.prepare('SELECT origem FROM calendar_links WHERE ride_id = ?').get(rideId);
    const dia = CE.eventoParaRide(event, { timeZone: config.GOOGLE_CALENDAR_TZ });
    db.prepare(`INSERT INTO calendar_links
        (ride_id, event_id, origem, marcador, dia, span_dias, updated_at)
        VALUES (?, ?, ?, ?, ?, 1, ?)
      ON CONFLICT(ride_id) DO UPDATE SET
        event_id = excluded.event_id, marcador = excluded.marcador,
        dia = excluded.dia, span_dias = excluded.span_dias,
        updated_at = excluded.updated_at`)
      .run(rideId, event.id, (atual && atual.origem) || 'veloce', marcador,
        dia.ok ? dia.campos.data : null, _agoraISO());
  } catch (_) { /* vínculo é reconciliação, não entrega: nunca falha o upsert */ }
}

/** O passeio pertence a um evento de dia inteiro multi-dia? (#251) */
function _ehDeSpan(db, rideId) {
  try {
    const l = db.prepare('SELECT span_dias FROM calendar_links WHERE ride_id = ?').get(rideId);
    return !!(l && (l.span_dias | 0) > 1);
  } catch (_) {
    // Banco antigo sem a coluna: nenhum passeio é de span, e a ida segue como
    // era. Na dúvida NÃO bloquear — travar a ida calada seria pior que o
    // colapso, que pelo menos é visível no calendário.
    return false;
  }
}

/** De onde veio o evento deste vínculo: 'veloce' | 'google' | null. */
function _origemDoEvento(db, eventId) {
  try {
    // LIMIT 1: desde o #251 um evento multi-dia tem uma linha por dia, e
    // todas carregam a MESMA origem — o evento nasceu num lado só.
    const l = db.prepare('SELECT origem FROM calendar_links WHERE event_id = ? LIMIT 1').get(eventId);
    return l ? l.origem : null;
  } catch (_) { return null; }
}

function _desvincular(db, rideId) {
  try { db.prepare('DELETE FROM calendar_links WHERE ride_id = ?').run(rideId); }
  catch (_) { /* idem */ }
}

/**
 * Registra o estado desejado de um passeio. Barato e local: um UPSERT.
 *
 * @param {'upsert'|'delete'|'sync'} op
 *   'upsert' — criação: fora do escopo (passado, data podre) não enfileira
 *              nada, porque um passeio que acaba de nascer não tem evento.
 *   'sync'   — edição: fora do escopo vira **delete**. ⚠️ Sem isso, mover um
 *              passeio de amanhã para o mês passado deixaria o evento órfão
 *              no Google para sempre — o único caminho que tiraria o passeio
 *              do escopo é exatamente o que precisa limpar o que já existe.
 *              O delete é idempotente (404 conta como sucesso), então custa
 *              no máximo uma chamada inócua se nunca houve evento.
 *   'delete' — exclusão.
 * @param {Object} [ride] — o passeio normalizado; obrigatório em 'upsert'/'sync'
 */
function enfileirar(db, { rideId, op, ride }) {
  if (!habilitado(db)) return { enfileirado: false, motivo: 'desligado' };
  if (!rideId) return { enfileirado: false, motivo: 'sem id' };

  /* ⚠️ Passeio que nasceu de evento de dia inteiro MULTI-DIA é somente
     leitura em direção ao Google (#251), e o ponto de recusa é aqui porque
     `enfileirar` é a única porta de entrada da ida — rota de passeio, resync e
     resolução de conflito do inbox passam todos por ela.

     Um evento tem UM título e UM intervalo. Os oito dias do "Rapha 500"
     viraram oito passeios, e escrever qualquer um deles de volta diria ao
     Google "este evento é de 26/12 das 00:00" — o evento de oito dias
     colapsaria num dia, apagando o que o usuário montou no calendário dele.
     Um `delete` é pior ainda: apagaria o evento inteiro porque um dos oito
     dias saiu daqui. */
  if (_ehDeSpan(db, rideId)) {
    return { enfileirado: false, motivo: 'passeio de evento multi-dia (#251)' };
  }

  // Passado e passeio malformado: a MESMA regra do resync, por isso mora em
  // calendar-event.deveSincronizar e não aqui.
  const noEscopo = op === 'delete' || CE.deveSincronizar(ride, diaLocalKey(new Date()));
  if (!noEscopo && op === 'upsert') {
    return { enfileirado: false, motivo: 'fora do escopo de sincronizacao' };
  }
  op = op === 'delete' || !noEscopo ? 'delete' : 'upsert';

  db.prepare(`INSERT INTO calendar_outbox
      (ride_id, op, event_id, status, tentativas, next_at, ultimo_erro, updated_at)
      VALUES (?, ?, ?, 'pendente', 0, NULL, NULL, ?)
    ON CONFLICT(ride_id) DO UPDATE SET
      op = excluded.op, event_id = excluded.event_id, status = 'pendente',
      tentativas = 0, next_at = NULL, ultimo_erro = NULL,
      updated_at = excluded.updated_at`)
    .run(rideId, op, eventIdDe(db, rideId), _agoraISO());
  return { enfileirado: true };
}

/** Dispara uma passada em breve, coalescendo os gatilhos do mesmo burst. */
function agendarDrenagem(db, log) {
  if (!habilitado(db)) return;
  if (_timerDebounce) return;
  _timerDebounce = setTimeout(() => {
    _timerDebounce = null;
    drenar(db, log).catch((e) => log && log.warn({ err: e }, '[calendar] drenagem falhou'));
  }, DEBOUNCE_MS);
  // Não segurar o processo por causa de uma drenagem pendente.
  if (_timerDebounce.unref) _timerDebounce.unref();
}

/**
 * Processa a fila. Single-flight: chamadas concorrentes compartilham a
 * mesma passada, e um pedido que chega no meio dela reexecuta ao fim — sem
 * isso, um enqueue a 1ms do início esperaria o próximo tick do scheduler.
 */
function drenar(db, log, deps = {}) {
  if (_drenando) { _pedidoPendente = true; return _drenando; }
  _drenando = _passada(db, log, deps).finally(() => {
    _drenando = null;
    if (_pedidoPendente) { _pedidoPendente = false; drenar(db, log, deps).catch(() => {}); }
  });
  return _drenando;
}

async function _passada(db, log, deps = {}) {
  const cal = deps.calendar || googleCalendar;
  if (!habilitado(db)) return { pulado: 'desligado' };

  // ⚠️ A query NUNCA pode ser bloqueada por uma linha ruim: 'morto' sai do
  // conjunto, e o backoff tira as que ainda estão de castigo. Sem isso, um
  // passeio com data podre entope a fila atrás dele.
  const lote = db.prepare(`SELECT * FROM calendar_outbox
      WHERE status = 'pendente' AND (next_at IS NULL OR next_at <= ?)
      ORDER BY updated_at ASC LIMIT ?`).all(_agoraISO(), DRAIN_MAX_OPS);
  if (!lote.length) return { ok: 0, falhas: 0, vazio: true };

  let ok = 0; let falhas = 0; let mortos = 0;
  for (const item of lote) {
    // better-sqlite3 é síncrono: ler e escrever acontece em ticks próprios,
    // nunca com transação aberta atravessando o await do fetch.
    const ride = db.prepare('SELECT * FROM rides WHERE id = ?').get(item.ride_id);
    // Corrida real: a drenagem leu a fila e o DELETE da rota chegou depois.
    // Um upsert de passeio que já não existe é um delete, não um erro.
    const op = item.op === 'upsert' && !ride ? 'delete' : item.op;

    try {
      if (op === 'delete') {
        await cal.deleteEvent(item.event_id);
        // O evento não existe mais: o vínculo tem de sair junto, senão um
        // passeio novo que caísse no mesmo id herdaria um marcador velho.
        // Por `ride_id` desde o #251 — por evento levaria embora os vínculos
        // dos outros dias de um evento multi-dia.
        _desvincular(db, item.ride_id);
      } else {
        // ⚠️ O id do EVENTO vem da fila, não do sha1: passeio importado do
        // Google tem evento com id do Google (ver `eventIdDe`).
        const r = CE.montarEvento(_rowToRide(ride), { timeZone: config.GOOGLE_CALENDAR_TZ });
        if (!r.ok) {
          // Dado que o Google rejeitaria sempre: morre aqui, sem gastar rede.
          _marcarMorto(db, item.ride_id, r.motivo);
          mortos++;
          continue;
        }
        const evento = { ...r.event, id: item.event_id };
        /* ⚠️ PUT substitui o RECURSO INTEIRO. Num evento que o usuário criou
           na interface do Google — e desde a fatia 1 da #240 existe passeio
           assim — o PUT apagaria convidados, local, cor e anexos: dado dele,
           no calendário dele, destruído por uma edição feita aqui. Para
           esses, PATCH só do que é nosso.

           Para evento que NASCEU aqui o PUT continua certo: somos a fonte
           inteira do recurso, e é o PUT que ressuscita evento cancelado
           (o POST devolveria 409). */
        if (_origemDoEvento(db, item.event_id) === 'google') {
          const existe = await cal.patchEvent(evento.id, {
            summary: evento.summary, description: evento.description,
            start: evento.start, end: evento.end,
          });
          // 404: o usuário apagou o evento no Google. Recria com o id dele —
          // o passeio continua existindo aqui, e é ele que manda.
          if (!existe) await cal.upsertEvent(evento);
        } else {
          await cal.upsertEvent(evento);
        }
        _vincularAposUpsert(db, item.ride_id, evento);
      }
      db.prepare('DELETE FROM calendar_outbox WHERE ride_id = ?').run(item.ride_id);
      ok++;
    } catch (e) {
      // ⚠️ Falha na fase de TOKEN é sempre transitória, independente do
      // status. O endpoint de token do Google responde 400 `invalid_grant`
      // exatamente quando a credencial está quebrada (relógio da LXC, chave
      // girada, conta de serviço removida), e 400 é o único status que
      // `classificarErro` trata como permanente — sem esta linha, um relógio
      // adiantado mataria a fila inteira como "dado inválido", 25 linhas por
      // passada, sem retentar depois do conserto.
      const classe = e.tokenPhase ? 'transitorio'
        : CE.classificarErro(e.upstreamStatus, e.upstreamBody || e.message);
      const tentativas = item.tentativas + 1;
      if (classe === 'permanente' || tentativas >= MAX_TENTATIVAS) {
        _marcarMorto(db, item.ride_id, e.message);
        mortos++;
      } else {
        db.prepare(`UPDATE calendar_outbox SET tentativas = ?, next_at = ?,
            ultimo_erro = ?, updated_at = ? WHERE ride_id = ?`)
          .run(tentativas, _proximaTentativaISO(tentativas),
            String(e.message || '').slice(0, 300), _agoraISO(), item.ride_id);
        falhas++;
      }
    }
  }

  if (ok) _carimbarOk(db);
  // ⚠️ Falha tem de FALAR. O #194 passou cinco semanas em branco porque
  // nada aparecia; uma fila que para de andar em silêncio é o mesmo erro.
  if ((falhas || mortos) && log) {
    log.warn({ ok, falhas, mortos }, '[calendar] fila com itens nao entregues');
  }
  return { ok, falhas, mortos };
}

function _marcarMorto(db, rideId, motivo) {
  db.prepare(`UPDATE calendar_outbox SET status = 'morto', ultimo_erro = ?, updated_at = ?
      WHERE ride_id = ?`).run(String(motivo || '').slice(0, 300), _agoraISO(), rideId);
}

function _carimbarOk(db) {
  // Upsert, nunca UPDATE: a linha 1 pode não existir (regra da casa).
  try {
    db.prepare(`INSERT INTO calendar_sync_meta (id, last_ok_at) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET last_ok_at = excluded.last_ok_at`).run(_agoraISO());
  } catch (_) { /* meta é diagnóstico: nunca derruba a drenagem */ }
}

/** O mesmo shape camelCase que routes/rides.js devolve. */
function _rowToRide(r) {
  return {
    id: r.id, data: r.data, destino: r.destino || '',
    distancia: r.distancia ?? 0, altitude: r.altitude ?? 0,
    horaInicio: r.hora_inicio || '', tempoEstimado: r.tempo_estimado || '',
    dificuldade: r.dificuldade || 'media', notas: r.notas || '',
  };
}

/**
 * Reenfileira todos os passeios futuros. É o backfill do deploy E a saída
 * manual quando algo deu errado — por isso é uma rota, e não um script que
 * roda uma vez na vida e falha silenciosamente nessa única vez.
 *
 * Só escreve local: não chama o Google. A entrega fica com a fila, que já
 * sabe retentar. Assim o carimbo não corre o risco do #194 — enfileirar
 * não falha pela metade.
 */
function resync(db, log) {
  if (!habilitado(db)) return { pulado: 'desligado', enfileirados: 0 };
  const hoje = diaLocalKey(new Date());
  const futuros = db.prepare('SELECT * FROM rides WHERE data >= ? ORDER BY data ASC').all(hoje);
  let enfileirados = 0; let ignorados = 0;
  for (const row of futuros) {
    const ride = _rowToRide(row);
    const r = enfileirar(db, { rideId: ride.id, op: 'upsert', ride });
    if (r.enfileirado) enfileirados++; else ignorados++;
  }
  // "Lista vazia não é falha": zero passeios futuros CARIMBA normalmente.
  try {
    db.prepare(`INSERT INTO calendar_sync_meta (id, resync_at) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET resync_at = excluded.resync_at`).run(_agoraISO());
  } catch (_) { /* diagnóstico */ }
  if (log) log.info({ enfileirados, ignorados }, '[calendar] resync enfileirado');
  return { enfileirados, ignorados };
}

/**
 * Para o card de Conexões: é aqui que uma fila travada fica visível.
 *
 * ⚠️ QUEM FOR RENDERIZAR `ultimoErro` TEM DE PASSAR POR `esc()`. O corpo de
 * erro 400 do Google **ecoa valores do payload** ("Invalid value for: ..."),
 * e o payload carrega `summary`/`description` montados a partir de `destino`
 * e `notas` — texto livre do usuário. Jogar isso em `innerHTML` cru é XSS por
 * via indireta: dado do usuário → Google → nosso status → DOM. Hoje nenhuma
 * tela lê esta rota, e é por isso que o aviso está escrito aqui e não lá.
 *
 * `contaDeServico` e `calendarioId` são expostos de propósito: o primeiro é o
 * e-mail que o usuário precisa autorizar no compartilhamento do calendário, e
 * nenhum dos dois é segredo. A rota exige sessão.
 */
/**
 * ⚠️ CONTRATO XSS (#243): `ultimoErro` sai CRU, e quem renderizar DEVE escapar.
 *
 * Hoje nenhum arquivo do front consome GET /api/calendar/status, então não há
 * XSS — mas a armadilha está armada: num 400 do Calendar o corpo do Google
 * ECOA valores do payload que enviamos, e esse payload carrega `summary` e
 * `description`, montados de `destino` e `notas` do usuário (texto livre). Uma
 * UI de diagnóstico da fila que interpole isto em HTML sem `esc()` tem XSS por
 * caminho indireto. Mesmo padrão de aviso de js/notifications.js:155-157.
 */
function status(db) {
  const base = {
    configurado: googleCalendar.isConfigured(),
    ligado: toggleLigado(db),
    contaDeServico: googleCalendar.contaDeServico(),
    // Alerta de permissão: a chave privada mora no webroot do nginx.
    chaveExposta: googleCalendar.chaveExposta(),
    calendarioId: config.GOOGLE_CALENDAR_ID,
    pendentes: 0, mortos: 0, lastOkAt: null, resyncAt: null, ultimoErro: null,
  };
  try {
    const c = db.prepare(`SELECT
        SUM(CASE WHEN status = 'pendente' THEN 1 ELSE 0 END) AS pendentes,
        SUM(CASE WHEN status = 'morto'    THEN 1 ELSE 0 END) AS mortos
      FROM calendar_outbox`).get() || {};
    base.pendentes = c.pendentes || 0;
    base.mortos = c.mortos || 0;
    const ruim = db.prepare(`SELECT ultimo_erro FROM calendar_outbox
        WHERE ultimo_erro IS NOT NULL ORDER BY updated_at DESC LIMIT 1`).get();
    if (ruim) base.ultimoErro = ruim.ultimo_erro;
    const meta = db.prepare('SELECT last_ok_at, resync_at FROM calendar_sync_meta WHERE id = 1').get();
    if (meta) { base.lastOkAt = meta.last_ok_at || null; base.resyncAt = meta.resync_at || null; }
  } catch (_) { /* tabela ausente num banco antigo não derruba o status */ }
  return base;
}

/** Só para teste: zera o single-flight e o debounce entre casos. */
function _reset() {
  _drenando = null; _pedidoPendente = false;
  if (_timerDebounce) { clearTimeout(_timerDebounce); _timerDebounce = null; }
}

module.exports = {
  enfileirar, drenar, agendarDrenagem, resync, status, habilitado, toggleLigado,
  eventIdDe, _reset, _rowToRide, DRAIN_MAX_OPS, MAX_TENTATIVAS, DEBOUNCE_MS,
};
