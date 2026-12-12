/* ═══════════════════════════════════════════════════════════════════════
   CALENDAR-INBOX — a volta: o que mudou no Google entra no Veloce (#240).
   Cria passeio para evento novo, aplica edição em passeio que já existe e,
   desde a #248 (fatia 2), **exclui** passeio futuro cujo evento foi apagado
   no Google.

   ── A exclusão é a única parte que destrói dado de treino ──────────────
   Daí as três travas, nenhuma delas higiene:
     • SOFT DELETE — a linha vai para `rides_excluidos`, com 90 dias de
       retenção antes do expurgo (services/manutencao.js);
     • SÓ PASSEIO FUTURO — passado é histórico de planejamento;
     • TETO POR CAUSA — ver TETO_GRUPOS_EXCLUSAO. Estourar o teto põe a
       passada em QUARENTENA: nada é excluído e o cursor não avança, então as
       lápides voltam na passada seguinte em vez de se perderem.

   ── Por que NÃO é uma fila, ao contrário do outbox ─────────────────────
   O `calendar-outbox` é fila porque existe um TERCEIRO para quem retentar:
   o Google pode estar fora, e o estado desejado tem de sobreviver até ele
   voltar. Aqui não há terceiro — o pull lê, decide e grava em `rides` na
   mesma passada, tudo local. Uma tabela de entrada só adicionaria um
   estado intermediário para alguém esquecer de drenar.

   Se o Google estiver fora, o pull falha e a próxima passada tenta de
   novo com o mesmo `syncToken`: o cursor só avança quando a leitura dá
   certo, então nada se perde por não haver fila.

   ── ⚠️ A ARMADILHA PRINCIPAL: o eco dos nossos próprios 26 eventos ─────
   A v2.12.45 exportou 26 passeios para o calendário SEM a marca de
   origem — aquela versão não a escrevia. No primeiro pull, a supressão de
   eco por `extendedProperties` não reconheceria nenhum deles e os 26
   passeios voltariam DUPLICADOS.

   O que salva é o id: para todo evento que nós criamos,
   `event_id = sha1(ride_id)`. Então, antes de importar qualquer coisa, o
   pull confere o id do evento contra o sha1 dos ids de passeio que já
   existem (`_mapaDerivado`). Bate = é nosso, e nunca vira criação.

   E quando um evento nosso aparece sem `marcador` registrado, o pull
   **ADOTA** o marcador atual sem tocar no passeio. Isso é uma decisão, não
   um descuido: o estado do Veloce é o autoritativo (foi ele que escreveu o
   evento), e a alternativa — aplicar — significaria importar o nosso
   próprio export como se fosse edição de alguém. O custo honesto: se o
   usuário editou um desses 26 eventos no Google ANTES desta versão, essa
   edição não entra. Antes desta versão ela também não entrava, então nada
   se perde em relação a hoje.

   ── O teto de janela, e por que ele mora aqui ──────────────────────────
   Recorrência criada no Google é expandida em instâncias
   (`singleEvents=true`), e uma recorrência sem data final é INFINITA.
   A chamada incremental não aceita `timeMax`, então o teto não pode viver
   só no filtro da API: ele é aplicado aqui, por evento, e vale para os
   dois caminhos. Quem quiser 52 semanas cria pelo Veloce, onde esse teto
   já existe e é consciente.
═══════════════════════════════════════════════════════════════════════ */
'use strict';
const crypto = require('crypto');
const CE = require('./calendar-event');
const googleCalendar = require('./google-calendar');
const outbox = require('./calendar-outbox');
const config = require('../config');
const { diaLocalKey } = require('../utils/datas');

// Teto da janela de importação, em dias à frente de hoje.
const JANELA_DIAS = 180;

/* Teto de passeios CRIADOS por passada.
   ⚠️ O teto de 180 dias limita a JANELA, não a quantidade dentro dela: uma
   recorrência de 15 em 15 minutos (criada por engano, ou por uma conta
   comprometida que tenha escrita no calendário) expande para ~17 mil
   instâncias, todas dentro da janela. Sem este teto, uma passada inseriria
   5.000 linhas — e `GET /api/rides` não pagina, então a aba de Passeios
   ficaria inutilizável muito antes de o disco encher.
   Bater no teto NÃO avança o cursor: a passada seguinte relê o mesmo trecho,
   e aí os já importados são reconhecidos pelo vínculo. Progresso sem engolir
   o excedente. */
const MAX_IMPORTADOS_POR_PASSADA = 200;

/* Idade máxima do último FULL sync antes de forçar outro.
   ⚠️ Não é higiene: o `syncToken` do Google carrega CONGELADAS as restrições
   do pedido que o originou. Medido contra a API real em 09/12/2026 —
   `syncToken` junto de `timeMin` devolve **400 syncTokenWithRequestRestrictions**,
   que é a API dizendo que as restrições são dela agora. Logo o
   `timeMax = hoje + 180d` do primeiro full vale enquanto o token viver, e o
   horizonte PARA de andar: em março, "180 dias à frente" ainda significaria
   junho. Um full por semana mantém o horizonte a no máximo 7 dias de atraso,
   ao custo de uma listagem semanal. */
const FULL_MAX_DIAS = 7;

// Defaults do passeio importado. Um evento do Google não tem como saber
// distância nem altimetria, e `dificuldade` tem CHECK no schema.
// ⚠️ `distancia: 0` NÃO contamina CTL/ATL/TSB — verificado: a carga de
// treino vem de `UnifiedActivities` (js/insights.js:166 e :1015, via
// `trimpDeAtividade`), nunca de `rides`. Passeio é planejamento;
// atividade é o que foi pedalado.
const IMPORT_DISTANCIA = 0;
const IMPORT_ALTITUDE = 0;
const IMPORT_DIFICULDADE = 'media';

/* ── Tetos da exclusão vinda do Google (#248, fatia 2) ──────────────────
   Esta é a única parte da feature que destrói dado de treino, então o teto
   não é higiene: é o que impede um acidente no Google (um "limpar
   calendário", uma conta comprometida) de varrer a agenda inteira numa
   passada.

   ⚠️ O TETO É POR CAUSA, não por lápide, e essa é a decisão central. Uma
   exclusão legítima produz N lápides de uma vez:

     editar o mestre de uma recorrência   → N instâncias canceladas
     encurtar um evento multi-dia (#251)  → um passeio por dia que saiu

   Um teto por passada dispararia em cima das duas, e aí o passeio ficaria
   divergente do Google até alguém intervir — trocando "apaga demais" por
   "não apaga nada", que não é melhor. Agrupar por `recurringEventId` (ou,
   na falta dele, pelo `event_id`) faz cada uma dessas contar como UMA causa,
   enquanto doze eventos avulsos contam como doze.

   O teto de passeios é backstop para o caso patológico de causa única (uma
   recorrência diária de um ano). */
const TETO_GRUPOS_EXCLUSAO = 3;
const TETO_PASSEIOS_EXCLUSAO = 20;

let _puxando = null;   // single-flight: o scheduler e a rota compartilham a passada

function _agoraISO() { return new Date().toISOString(); }

/** Id de passeio no formato do cliente (js/storage.js:79), sem colisão. */
function novoRideId() {
  // 4 bytes de aleatoriedade em vez dos 3 caracteres base36 do cliente: um
  // pull pode criar dezenas de passeios no MESMO milissegundo (recorrência
  // expandida), e aí os 46.656 valores do sufixo do cliente deixam de ser
  // folgados — colisão viraria INSERT recusado e evento perdido em silêncio.
  return `ride_${Date.now().toString(36)}_${crypto.randomBytes(4).toString('hex')}`;
}

/* ── Gates ──────────────────────────────────────────────────────────────
   Toggle PRÓPRIO, separado do `googleCalendarSync`. A decisão registrada:
   quem aceitou escrever no Google não aceitou automaticamente que o Google
   escreva de volta — o sentido da volta é o que pode criar passeio que o
   usuário não criou. Opt-in, como todo toggle que envolve terceiro. */

function toggleLigado(db) {
  try {
    const row = db.prepare('SELECT payload FROM user_profile WHERE id = 1').get();
    if (!row || !row.payload) return false;
    return !!JSON.parse(row.payload).googleCalendarImport;
  } catch (_) {
    return false;   // falha de leitura nunca LIGA a importação por acidente
  }
}

function habilitado(db) {
  return googleCalendar.isConfigured() && toggleLigado(db);
}

/* ── Meta (cursor + diagnóstico) ────────────────────────────────────── */

function _lerMeta(db) {
  try {
    return db.prepare('SELECT * FROM calendar_sync_meta WHERE id = 1').get() || {};
  } catch (_) { return {}; }
}

function _salvarToken(db, token) {
  try {
    db.prepare(`INSERT INTO calendar_sync_meta (id, sync_token) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET sync_token = excluded.sync_token`).run(token || null);
  } catch (_) { /* meta é diagnóstico: nunca derruba o pull */ }
}

function _salvarFullAt(db) {
  try {
    db.prepare(`INSERT INTO calendar_sync_meta (id, inbox_full_at) VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET inbox_full_at = excluded.inbox_full_at`).run(_agoraISO());
  } catch (_) { /* idem */ }
}

/** O último full sync é velho demais? (ver FULL_MAX_DIAS) */
function _fullVencido(quando) {
  const t = Date.parse(String(quando || ''));
  if (!isFinite(t)) return true;   // nunca carimbado = vencido
  return (Date.now() - t) > FULL_MAX_DIAS * 24 * 3600 * 1000;
}

function _carimbar(db, c) {
  try {
    /* `inbox_cancelados_total` ACUMULA, e é o único campo aqui que não é
       "o último pull": uma lápide aparece numa passada e nunca mais (o
       `syncToken` já não a devolve), então o por-passada lê 0 quase sempre e
       não responde a pergunta da #248 — "isto tem demanda real?". */
    /* `inbox_excluidos_total` acumula pelo mesmo motivo, e com um a mais: é
       registro de dado de treino destruído. "Quantos passeios o Google já
       apagou aqui?" é pergunta que se faz depois do fato, não durante.
       `inbox_quarentena` é JSON do último teto estourado, ou NULL — NULL
       significa "a última passada não recusou nada". */
    db.prepare(`INSERT INTO calendar_sync_meta
        (id, inbox_at, inbox_importados, inbox_atualizados, inbox_ignorados, inbox_erro,
         inbox_cancelados, inbox_cancelados_total,
         inbox_excluidos, inbox_excluidos_total, inbox_quarentena)
        VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        inbox_at = excluded.inbox_at, inbox_importados = excluded.inbox_importados,
        inbox_atualizados = excluded.inbox_atualizados,
        inbox_ignorados = excluded.inbox_ignorados, inbox_erro = excluded.inbox_erro,
        inbox_cancelados = excluded.inbox_cancelados,
        inbox_cancelados_total = COALESCE(calendar_sync_meta.inbox_cancelados_total, 0)
                                 + excluded.inbox_cancelados,
        inbox_excluidos = excluded.inbox_excluidos,
        inbox_excluidos_total = COALESCE(calendar_sync_meta.inbox_excluidos_total, 0)
                                + excluded.inbox_excluidos,
        inbox_quarentena = excluded.inbox_quarentena`)
      .run(_agoraISO(), c.importados | 0, c.atualizados | 0, c.ignorados | 0,
        c.erro ? String(c.erro).slice(0, 300) : null,
        c.cancelados | 0, c.cancelados | 0,
        c.excluidos | 0, c.excluidos | 0,
        c.quarentena ? JSON.stringify(c.quarentena) : null);
  } catch (_) { /* idem */ }
}

/* ── Vínculos ───────────────────────────────────────────────────────── */

/* `event_id` → os vínculos daquele evento. É LISTA desde a #251: um evento de
   dia inteiro que cruza vários dias tem um vínculo (e um passeio) por dia. */
function _lerVinculos(db) {
  const m = new Map();
  try {
    for (const l of db.prepare('SELECT * FROM calendar_links').all()) {
      const lista = m.get(l.event_id);
      if (lista) lista.push(l); else m.set(l.event_id, [l]);
    }
  } catch (_) { /* banco antigo sem a tabela: tudo vira "sem vínculo" */ }
  return m;
}

/* O vínculo de um evento de UM dia. `null` quando o evento não tem nenhum —
   e, num evento multi-dia, o do primeiro dia não serve para o caminho de um
   dia só, que é por isso desviado antes de chegar aqui. */
function _vinculoUnico(vinculos, eventId) {
  const lista = vinculos.get(eventId);
  return lista && lista.length === 1 ? lista[0] : null;
}

/**
 * sha1(ride_id) → ride_id, para TODO passeio do banco.
 *
 * É a rede de segurança da armadilha do eco descrita no topo, e vale
 * também quando o banco foi restaurado de um backup que não tinha a tabela
 * de vínculos. Custa um SELECT de uma coluna e um sha1 por passeio —
 * `rides` é tabela de planejamento, da ordem de centenas de linhas.
 */
function _mapaDerivado(db) {
  const m = new Map();
  for (const r of db.prepare('SELECT id FROM rides').all()) {
    m.set(CE.eventIdDeRide(r.id), r.id);
  }
  return m;
}

/* A forma do id que NÓS derivamos: sha1 em hex, 40 caracteres. Id do Google
   tem ~26 e usa letras fora do alfabeto hexadecimal (medido em produção:
   `0v572q0k8s0bblrmrivgsp9v93`). A coincidência é teoricamente possível e
   custaria um evento do Google não importado — contra o risco de ressuscitar
   um passeio apagado, é a troca certa. */
const RE_ID_DERIVADO = /^[0-9a-f]{40}$/;

/** Este passeio já está vinculado a OUTRO evento? */
function _rideJaVinculado(db, rideId, exceto) {
  try {
    return !!db.prepare('SELECT 1 FROM calendar_links WHERE ride_id = ? AND event_id <> ?')
      .get(rideId, exceto);
  } catch (_) { return false; }
}

/** Há exclusão deste passeio ainda na fila de saída? */
function _exclusaoPendente(db, rideId) {
  try {
    return !!db.prepare(`SELECT 1 FROM calendar_outbox
        WHERE ride_id = ? AND op = 'delete' AND status = 'pendente'`).get(rideId);
  } catch (_) { return true; }   // na dúvida, NÃO desvincula
}

/* Por `ride_id`, nao por `event_id` (#251): num evento multi-dia, apagar por
   evento levaria embora os vinculos dos OUTROS dias, e cada um deles voltaria
   do pull seguinte como passeio novo. */
function _desvincular(db, rideId) {
  try { db.prepare('DELETE FROM calendar_links WHERE ride_id = ?').run(rideId); }
  catch (_) { /* vínculo órfão não impede nada */ }
}

function _gravarVinculo(db, { eventId, rideId, origem, marcador, dia = null, span = 1 }) {
  db.prepare(`INSERT INTO calendar_links
      (ride_id, event_id, origem, marcador, dia, span_dias, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(ride_id) DO UPDATE SET
      event_id = excluded.event_id, origem = excluded.origem,
      marcador = excluded.marcador, dia = excluded.dia,
      span_dias = excluded.span_dias, updated_at = excluded.updated_at`)
    .run(rideId, eventId, origem, marcador || null, dia, span | 0, _agoraISO());
}

/* ── Exclusão vinda do Google (#248, fatia 2) ───────────────────────── */

/* A "causa" de uma lápide: o que de fato o usuário mexeu no Google.
   `recurringEventId` agrupa as instâncias de uma mesma recorrência; sem ele,
   o próprio evento é a causa — e isso já cobre o multi-dia, porque os N
   passeios de um evento de N dias compartilham o mesmo `event_id`. */
function _causaDaLapide(ev) {
  return ev.recurringEventId || ev.id;
}

/**
 * SOFT DELETE: a linha sai de `rides` e entra em `rides_excluidos`.
 *
 * ⚠️ NÃO passa por `routes/rides.js` nem enfileira nada na ida. O evento já
 * não existe no Google — enfileirar um `delete` pediria ao Google que
 * apagasse o que ele mesmo acabou de apagar, e um 404/410 na drenagem
 * marcaria a fila como doente sem motivo.
 *
 * `INSERT OR REPLACE` e não `INSERT`: um passeio pode ter sido excluído,
 * recriado com o mesmo id (o id é nosso, `novoRideId`) e excluído de novo.
 * A exclusão mais recente é a que vale.
 */
function _excluirRide(db, rideId, motivo = 'google-cancelled') {
  const tx = db.transaction(() => {
    db.prepare(`INSERT OR REPLACE INTO rides_excluidos
        (id, data, destino, distancia, altitude, duracao, hora_inicio, tempo_estimado,
         dificuldade, nota, notas, created_at, updated_at, excluido_em, motivo)
      SELECT id, data, destino, distancia, altitude, duracao, hora_inicio, tempo_estimado,
             dificuldade, nota, notas, created_at, updated_at, ?, ?
        FROM rides WHERE id = ?`).run(_agoraISO(), motivo, rideId);
    db.prepare('DELETE FROM rides WHERE id = ?').run(rideId);
    db.prepare('DELETE FROM calendar_links WHERE ride_id = ?').run(rideId);
    // O dedup do digest de push não tem mais passeio a que se referir.
    try { db.prepare('DELETE FROM push_sent WHERE ride_id = ?').run(rideId); } catch (_) {}
  });
  tx();
}

/**
 * Lápide lida: decide o que fazer com cada passeio vinculado àquele evento e
 * acumula os candidatos em `lapides` (Map causa → Set de ride_id). Nada é
 * excluído aqui — o teto só pode ser avaliado com a passada inteira lida.
 */
function _coletarExclusao(db, ev, { hoje, vinculos, lapides, c, log }) {
  const lista = vinculos.get(ev.id) || [];
  // Lápide de evento que nunca virou passeio aqui: nada a fazer. O caso mais
  // comum é o eco das nossas próprias exclusões (o Veloce apagou, o outbox
  // apagou no Google, e o pull seguinte vê a lápide).
  if (!lista.length) return;

  for (const link of lista) {
    const ride = db.prepare('SELECT id, data FROM rides WHERE id = ?').get(link.ride_id);

    // Passeio já não existe: o vínculo é uma mentira, e o evento também já
    // não existe lá. Desvincular é seguro — não há o que ressuscitar.
    if (!ride) {
      _desvincular(db, link.ride_id);
      c.ignorados++;
      continue;
    }

    /* ⚠️ PASSADO NÃO É EXCLUÍDO, e o vínculo FICA. "Só passeio futuro" é o
       escopo acordado na #248: passeio passado é histórico de planejamento, e
       apagá-lo porque alguém limpou o calendário de dezembro seria destruir
       registro. O vínculo permanece de propósito — ele é a memória que impede
       o passeio de voltar como novidade num full sync. */
    if (ride.data < hoje) {
      c.foraDaJanela++;
      if (log) log.debug({ eventId: ev.id, rideId: ride.id, data: ride.data },
        '[calendar] lapide de passeio passado — preservado');
      continue;
    }

    const causa = _causaDaLapide(ev);
    if (!lapides.has(causa)) lapides.set(causa, new Set());
    lapides.get(causa).add(ride.id);
  }
}

/**
 * Aplica (ou recusa) as exclusões coletadas na passada.
 * @returns {{excluidos:number, quarentena:Object|null}}
 */
function _aplicarExclusoes(db, lapides, { confirmar = false, log } = {}) {
  const grupos = [...lapides.values()].filter(s => s.size);
  const passeios = grupos.reduce((n, s) => n + s.size, 0);
  if (!passeios) return { excluidos: 0, quarentena: null };

  if (!confirmar && (grupos.length > TETO_GRUPOS_EXCLUSAO || passeios > TETO_PASSEIOS_EXCLUSAO)) {
    const quarentena = {
      grupos: grupos.length, passeios,
      tetoGrupos: TETO_GRUPOS_EXCLUSAO, tetoPasseios: TETO_PASSEIOS_EXCLUSAO,
    };
    if (log) {
      log.warn(quarentena,
        '[calendar] exclusoes acima do teto — NADA excluido, passada em quarentena ' +
        '(POST /api/calendar/pull {"confirmarExclusoes":true} para liberar)');
    }
    return { excluidos: 0, quarentena };
  }

  let excluidos = 0;
  for (const set of grupos) {
    for (const rideId of set) {
      try { _excluirRide(db, rideId); excluidos++; }
      catch (e) { if (log) log.warn({ err: e, rideId }, '[calendar] exclusao falhou'); }
    }
  }
  if (log && excluidos) {
    log.info({ excluidos, grupos: grupos.length, confirmado: !!confirmar },
      '[calendar] passeios excluidos por exclusao no Google (soft delete, 90 dias)');
  }
  return { excluidos, quarentena: null };
}

/* ── Conflito ───────────────────────────────────────────────────────── */

/**
 * A edição do Google é mais nova que a do Veloce?
 *
 * Last-write-wins com o **Veloce ganhando o empate** — a decisão do refino.
 * `updated_at` NULL significa passeio que ninguém tocou desde que a coluna
 * existe: aí a edição do Google é, por definição, a mais recente. E um
 * evento sem `updated` legível não ganha de nada: na dúvida, não sobrescreve
 * o que o usuário digitou aqui.
 */
function _googleGanha(event, ride) {
  const g = Date.parse(String(event && event.updated || ''));
  if (!isFinite(g)) return false;
  const v = Date.parse(String(ride && ride.updated_at || ''));
  if (!isFinite(v)) return true;
  return g > v;
}

/* ── Escrita em `rides` ─────────────────────────────────────────────── */

function _criarRide(db, campos, quando) {
  const id = novoRideId();
  db.prepare(`INSERT INTO rides
      (id, data, destino, distancia, altitude, hora_inicio, tempo_estimado,
       dificuldade, notas, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, campos.data, campos.destino, IMPORT_DISTANCIA, IMPORT_ALTITUDE,
      campos.horaInicio, campos.tempoEstimado, IMPORT_DIFICULDADE, campos.notas, quando);
  return id;
}

const COLUNA_DE = {
  data: 'data', horaInicio: 'hora_inicio', tempoEstimado: 'tempo_estimado',
  destino: 'destino', notas: 'notas',
};

/**
 * A projeção do passeio como ELE está agora — o lado de cá da comparação.
 *
 * Monta o evento que o passeio GERARIA e o projeta de volta. Parece uma
 * volta inútil, e é o oposto: é o único jeito de comparar maçã com maçã. O
 * campo cru do passeio e o campo que volta do Google passam por conversões
 * diferentes, e comparar os dois direto acusaria diferença onde não há.
 */
function _projecaoDoRide(row, tz) {
  const r = CE.montarEvento(outbox._rowToRide(row), { timeZone: tz });
  if (!r.ok) return null;
  const p = CE.eventoParaRide(r.event, { timeZone: tz });
  return p.ok ? p.campos : null;
}

/**
 * Só os campos que o Google REALMENTE mudou.
 *
 * ⚠️ Aplicar os cinco campos de uma vez APAGA DADO, e isto não é hipótese —
 * está medido: passeio com `horaInicio` vazio e `tempoEstimado` "2h" sai
 * como evento de DIA INTEIRO, cuja projeção de volta tem `tempoEstimado`
 * vazio (o `end.date` do dia inteiro é exclusivo, não carrega duração).
 * Então uma edição de TÍTULO no Google zeraria a duração do passeio. Idem
 * para `tempoEstimado` ilegível ("tarde toda" vira "1h 30min", o default).
 *
 * Comparando com a projeção do próprio passeio, campo que o Google não
 * tocou não entra no UPDATE, e o que a ida perde no caminho fica onde está.
 */
function _delta(camposGoogle, projRide) {
  const d = {};
  for (const k of CE.CAMPOS_DA_VOLTA) {
    // Sem projeção (passeio que nem gera evento válido) não há com o que
    // comparar: aplica tudo, que é o comportamento conservador aqui.
    if (!projRide || camposGoogle[k] !== projRide[k]) d[k] = camposGoogle[k];
  }
  return d;
}

/**
 * Aplica o delta. Nunca `distancia`, `altitude` nem `dificuldade`.
 *
 * O SQL é montado, mas os nomes de coluna saem de `COLUNA_DE` — uma lista
 * fixa no código, nunca do request. Os VALORES seguem parametrizados.
 */
function _aplicarEdicao(db, rideId, delta, quando) {
  const cols = Object.keys(delta).filter((k) => COLUNA_DE[k]);
  if (!cols.length) return false;
  const sets = cols.map((k) => `${COLUNA_DE[k]} = ?`).join(', ');
  db.prepare(`UPDATE rides SET ${sets}, updated_at = ? WHERE id = ?`)
    .run(...cols.map((k) => delta[k]), quando, rideId);
  return true;
}

/* ── Evento de dia inteiro que cruza vários dias (#251) ──────────────── */

/**
 * Reconcilia UM evento multi-dia: um passeio por dia do intervalo.
 *
 * A identificação é por DIA, e é o `dia` do vínculo que a sustenta — não a
 * data do passeio. A diferença importa: o passeio pode ter sido apagado, e é
 * justamente nesse caso que precisamos saber que aquele dia já existiu.
 *
 * ⚠️ NENHUM caminho daqui enfileira na ida. Um evento tem um título e um
 * intervalo: escrever um dos dias de volta colapsaria o evento de oito dias
 * num dia só, destruindo o que o usuário montou no calendário dele. O
 * `enfileirar` do outbox recusa esses passeios na origem (#251), e o conflito
 * aqui apenas se registra.
 */
function _aplicarSpan(db, ev, proj, { tz, hoje, limite, vinculos, c, log }) {
  const links = vinculos.get(ev.id) || [];

  /* O intervalo pode ter MUDADO desde a última passada, e o `span_dias` do
     vínculo é o que a ida consulta para saber que não pode escrever. Um
     vínculo com o número velho (ou com 1, herdado da migração do #251, que é
     o caso do passeio de 24/12 já em produção) deixaria a ida colapsar o
     evento. Então o número se alinha ANTES de qualquer decisão. */
  if (links.some((l) => (l.span_dias | 0) !== proj.span)) {
    try {
      db.prepare('UPDATE calendar_links SET span_dias = ?, updated_at = ? WHERE event_id = ?')
        .run(proj.span, _agoraISO(), ev.id);
      for (const l of links) l.span_dias = proj.span;
    } catch (_) { /* o alinhamento é diagnóstico; não pode derrubar a passada */ }
  }

  const porDia = new Map();
  for (const l of links) {
    // `dia` nulo é vínculo de antes do #251 cujo passeio a migração não
    // achou. Cair no `data` do passeio evita o pior: sem isso o dia não
    // seria reconhecido e nasceria um SEGUNDO passeio para ele.
    let dia = l.dia;
    if (!dia) {
      const r = db.prepare('SELECT data FROM rides WHERE id = ?').get(l.ride_id);
      dia = r ? r.data : null;
    }
    if (dia) porDia.set(dia, l);
  }

  const diasDoEvento = new Set(proj.campos.map((x) => x.data));

  for (const campos of proj.campos) {
    if (campos.data < hoje || campos.data > limite) { c.foraDaJanela++; continue; }
    const marcador = CE.marcadorDeCampos(campos);
    const link = porDia.get(campos.data) || null;

    if (!link) {
      if (c.importados >= MAX_IMPORTADOS_POR_PASSADA) { c.tetoAtingido = true; c.ignorados++; continue; }
      db.transaction(() => {
        const novoId = _criarRide(db, campos, String(ev.updated || _agoraISO()));
        _gravarVinculo(db, {
          eventId: ev.id, rideId: novoId, origem: 'google', marcador,
          dia: campos.data, span: proj.span,
        });
      })();
      c.importados++;
      continue;
    }

    const ride = db.prepare('SELECT * FROM rides WHERE id = ?').get(link.ride_id);
    if (!ride) {
      /* ⚠️ Este dia JÁ existiu e o usuário o apagou no Veloce. Recriar seria
         ressurreição — o pior defeito de uma sincronização de ida e volta, e
         aqui ele viria de graça, porque o dia continua no intervalo do
         evento. O vínculo FICA: ele é a única memória de que este dia já
         nasceu, e apagá-lo faria a passada seguinte criar o passeio de novo. */
      c.ignorados++;
      continue;
    }

    if (!link.marcador) {
      _gravarVinculo(db, {
        eventId: ev.id, rideId: ride.id, origem: link.origem, marcador,
        dia: campos.data, span: proj.span,
      });
      c.adotados++;
      continue;
    }

    if (link.marcador === marcador) { c.ignorados++; continue; }   // eco / nada mudou

    if (_googleGanha(ev, ride)) {
      const delta = _delta(campos, _projecaoDoRide(ride, tz));
      const quando = String(ev.updated || _agoraISO());
      db.transaction(() => {
        const mexeu = _aplicarEdicao(db, ride.id, delta, quando);
        _gravarVinculo(db, {
          eventId: ev.id, rideId: ride.id, origem: link.origem, marcador,
          dia: campos.data, span: proj.span,
        });
        if (mexeu) c.atualizados++; else c.ignorados++;
      })();
    } else {
      // O Veloce é mais novo. No caminho de um dia só o estado dele voltaria
      // para o Google pela fila; aqui não há como — ver o aviso no topo. A
      // divergência fica, e é o conflito que a registra.
      c.conflitos++;
      if (log) {
        log.warn({ eventId: ev.id, rideId: ride.id, dia: campos.data },
          '[calendar] edicao local em dia de evento multi-dia: o Google NAO e atualizado (#251)');
      }
    }
  }

  /* Intervalo ENCURTADO: o evento de oito dias virou três e sobraram cinco
     passeios. Eles FICAM. Apagar passeio porque o Google mudou é a #248, a
     única parte desta feature que destrói dado de treino — e aqui seria pior
     ainda, porque bastaria arrastar a borda de um evento para varrer uma
     semana de planejamento. */
  const soltos = links.filter((l) => l.dia && !diasDoEvento.has(l.dia));
  if (soltos.length) {
    c.ignorados += soltos.length;
    if (log) {
      log.warn({ eventId: ev.id, dias: soltos.map((l) => l.dia) },
        '[calendar] dias que sairam do intervalo do evento — passeios PRESERVADOS (#251)');
    }
  }
}

/* ── A passada ──────────────────────────────────────────────────────── */

/**
 * Lê o calendário e reconcilia. Single-flight: o slot do scheduler e a rota
 * manual compartilham a mesma passada.
 *
 * @return {Promise<Object>} contadores, ou `{pulado}`/`{erro}`
 */
function puxar(db, log, deps = {}) {
  /* ⚠️ Pedido EXPLÍCITO não pode pegar carona na passada em voo. O
     single-flight devolve a promessa de quem chegou primeiro — e a passada do
     scheduler NÃO tem `confirmarExclusoes` nem `full`. Devolvê-la aqui faria a
     rota responder "ok" sobre uma passada que ignorou o que foi pedido: a
     quarentena continuaria de pé e o usuário veria sucesso. Então estes dois
     ESPERAM a passada em voo e rodam a sua depois. */
  const explicito = !!(deps.confirmarExclusoes || deps.full);
  if (_puxando && !explicito) return _puxando;

  const anterior = _puxando || Promise.resolve();
  _puxando = anterior
    .catch(() => {})                       // falha da anterior não cancela esta
    .then(() => _passada(db, log, deps))
    .finally(() => { _puxando = null; });
  return _puxando;
}

async function _passada(db, log, deps = {}) {
  const cal = deps.calendar || googleCalendar;
  if (!habilitado(db)) return { pulado: 'desligado' };

  const tz = config.GOOGLE_CALENDAR_TZ;
  const meta = _lerMeta(db);
  // Full sync quando não há cursor OU quando o último full envelheceu —
  // ver FULL_MAX_DIAS: é o que faz o horizonte de 180 dias continuar andando.
  /* `deps.full` é o full sync SOB DEMANDA. Existe porque mudança no código de
     projeção só alcança o que o sync incremental devolve: depois da v2.12.52
     o evento multi-dia continuou como um passeio só, e o conserto foi um
     `UPDATE calendar_sync_meta SET sync_token = NULL` à mão no banco de
     produção. Ao mexer na projeção, o full é parte do deploy. */
  const forcarFull = !!deps.full || _fullVencido(meta.inbox_full_at);
  const token = forcarFull ? null : (meta.sync_token || null);

  let r;
  try {
    r = await cal.listarEventos({ syncToken: token, janelaDias: JANELA_DIAS });
    if (r.expirado) {
      // 410 `fullSyncRequired` (medido contra a API real): o token morreu de
      // velho. Não é falha — é "recomece do zero". Sem este caminho, toda
      // passada seguinte repetiria o mesmo token morto, em silêncio.
      if (log) log.warn('[calendar] syncToken expirado (410) — recomecando com full sync');
      _salvarToken(db, null);
      r = await cal.listarEventos({ syncToken: null, janelaDias: JANELA_DIAS });
    }
  } catch (e) {
    // ⚠️ O cursor NÃO avança: a próxima passada tenta a mesma leitura. É o
    // que dispensa fila de entrada — nada se perde numa falha de rede.
    const msg = String(e && e.message || 'falha ao ler o calendario').slice(0, 300);
    _carimbar(db, { erro: msg });
    if (log) log.warn({ err: e }, '[calendar] pull falhou');
    return { erro: msg };
  }

  // Hoje no fuso do CALENDÁRIO, não no do processo. `campos.data` sai do fuso
  // do calendário; comparar com o dia local da LXC erraria um dia à noite se
  // alguém mudasse `GOOGLE_CALENDAR_TZ` (hoje os dois coincidem).
  const agoraNoFuso = CE.instanteNoFuso(new Date().toISOString(), tz);
  const hoje = agoraNoFuso ? agoraNoFuso.data : diaLocalKey(new Date());
  const limite = CE.somaDias(hoje, JANELA_DIAS);
  const vinculos = _lerVinculos(db);
  let derivado = null;   // só paga o sha1 de `rides` se algum evento precisar

  const c = {
    lidos: r.eventos.length, importados: 0, atualizados: 0, adotados: 0,
    conflitos: 0, cancelados: 0, foraDaJanela: 0, ignorados: 0, erros: 0,
    excluidos: 0, quarentena: null,
    full: !!r.full, truncado: !!r.truncado, tetoAtingido: false,
  };
  /* Candidatos a exclusão, agrupados por CAUSA. Acumular em vez de excluir na
     hora é o que torna o teto possível: "quantas causas distintas" só se sabe
     com a passada inteira lida. */
  const lapides = new Map();

  for (const ev of r.eventos) {
    // ⚠️ try/catch POR EVENTO. Sem ele, uma exceção numa linha (SQLITE_BUSY,
    // CHECK, disco cheio) abortava a passada inteira: `_carimbar` nunca
    // rodava, o diagnóstico ficava mudo e a falha aparecia só no log — o
    // modo de falha do #194 outra vez.
    try {
      if (!ev || !ev.id) { c.ignorados++; continue; }

      /* Exclusão feita no Google (#248, fatia 2). `cancelados` conta LÁPIDES
         VISTAS e segue valendo como telemetria — o full sync semanal
         reentrega a mesma lápide, então o número infla ~1 por semana. Quem
         conta exclusão aplicada é `excluidos`. */
      if (ev.status === 'cancelled') {
        c.cancelados++;
        _coletarExclusao(db, ev, { hoje, vinculos, lapides, c, log });
        continue;
      }

      const proj = CE.eventoParaRides(ev, { timeZone: tz });
      if (!proj.ok) {
        c.ignorados++;
        if (log) log.debug({ eventId: ev.id, motivo: proj.motivo }, '[calendar] evento ilegivel');
        continue;
      }

      /* Evento de dia inteiro que cruza vários dias: UM PASSEIO POR DIA
         (#251). Caminho próprio porque a identificação é outra — não é "qual
         passeio é este evento?", é "qual passeio é este DIA deste evento?" —,
         e porque a ida não pode escrever nenhum deles de volta. */
      if (proj.span > 1) {
        _aplicarSpan(db, ev, proj, { tz, hoje, limite, vinculos, c, log });
        continue;
      }

      const campos = proj.campos[0];

      // Teto da janela. Passado também fica fora: o escopo acordado é "só os
      // futuros", e importar histórico do Google não serve a ninguém.
      if (campos.data < hoje || campos.data > limite) { c.foraDaJanela++; continue; }

      const marcador = CE.marcadorDeCampos(campos);
      const vinculo = _vinculoUnico(vinculos, ev.id);

      // Quem é este evento? Vínculo, depois a marca que nós mesmos gravamos,
      // depois o id derivado (a rede de segurança dos eventos da v2.12.45).
      let rideId = vinculo ? vinculo.ride_id : null;
      if (!rideId) {
        const marcado = CE.rideIdMarcado(ev);
        // ⚠️ A marca é AFIRMAÇÃO DO EVENTO, não prova. Um evento novo criado
        // no Google com `veloceRideId` apontando para um passeio que já tem
        // outro evento sequestraria aquele passeio: a passada seguinte
        // aplicaria nele os cinco campos do evento intruso, e o evento
        // legítimo ficaria órfão. Com um vínculo já existente para aquele
        // passeio, a marca está disputada — e aí não se adivinha.
        if (marcado && !_rideJaVinculado(db, marcado, ev.id)) rideId = marcado;
        else if (marcado) {
          c.ignorados++;
          if (log) log.warn({ eventId: ev.id, rideId: marcado }, '[calendar] marca de passeio disputada');
          continue;
        }
      }
      if (!rideId) {
        if (!derivado) derivado = _mapaDerivado(db);
        rideId = derivado.get(ev.id) || null;
      }

      const ride = rideId
        ? db.prepare('SELECT * FROM rides WHERE id = ?').get(rideId)
        : null;

      if (!ride) {
        // Já conhecíamos este evento e o passeio não está mais lá: ele foi
        // excluído NO VELOCE, e o outbox cuida de apagar o evento.
        // ⚠️ Criar passeio aqui ressuscitaria o que o usuário apagou — é o
        // pior defeito possível numa sincronização de ida e volta.
        if (rideId) {
          // ⚠️ E o vínculo só sai DEPOIS que a exclusão no Google terminou.
          // Apagá-lo antes tiraria a própria proteção: o evento voltaria no
          // pull seguinte sem vínculo nenhum e viraria passeio novo. A
          // drenagem tem teto por passada e backoff, então essa janela
          // existe de verdade.
          if (!_exclusaoPendente(db, rideId)) _desvincular(db, rideId);
          c.ignorados++;
          continue;
        }
        // ⚠️ Evento com id de 40 hex é id DERIVADO POR NÓS (`sha1(ride_id)`),
        // e um id do Google não tem essa forma — o medido em produção é
        // `0v572q0k8s0bblrmrivgsp9v93`, 26 caracteres com letras fora do
        // alfabeto hexadecimal. Então "40 hex sem passeio correspondente" é
        // evento NOSSO cujo passeio já foi apagado: órfão da v2.12.45, de
        // antes da marca de origem existir. Importar seria ressurreição pela
        // porta de trás, a mesma do caso acima sem o vínculo para avisar.
        if (RE_ID_DERIVADO.test(ev.id)) {
          c.ignorados++;
          if (log) log.warn({ eventId: ev.id }, '[calendar] evento nosso sem passeio — orfao, nao importado');
          continue;
        }
        if (c.importados >= MAX_IMPORTADOS_POR_PASSADA) { c.tetoAtingido = true; c.ignorados++; continue; }
        // Evento nascido no Google: vira passeio. A criação e o vínculo numa
        // transação só — separados, uma exceção no meio deixaria o passeio
        // sem vínculo, e a passada seguinte (cursor não avançou) o importaria
        // DE NOVO, duplicando a cada tentativa.
        db.transaction(() => {
          const novoId = _criarRide(db, campos, String(ev.updated || _agoraISO()));
          _gravarVinculo(db, {
            eventId: ev.id, rideId: novoId, origem: 'google', marcador,
            dia: campos.data, span: 1,
          });
        })();
        c.importados++;
        // ⚠️ Nada de enfileirar upsert aqui: reescreveríamos o evento do
        // usuário com o nosso `🚲` e o rodapé "— Veloce" no mesmo instante em
        // que ele acabou de criá-lo no Google.
        continue;
      }

      // Evento nosso, ou já vinculado, e o passeio existe.
      if (!vinculo || !vinculo.marcador) {
        // Primeira vez que vemos este evento com vínculo registrado: ADOTA o
        // marcador e não toca no passeio (ver o bloco no topo do arquivo).
        _gravarVinculo(db, {
          eventId: ev.id, rideId: ride.id,
          origem: vinculo ? vinculo.origem : 'veloce', marcador,
          dia: campos.data, span: 1,
        });
        c.adotados++;
        continue;
      }

      if (vinculo.marcador === marcador) { c.ignorados++; continue; }   // eco / nada mudou

      if (_googleGanha(ev, ride)) {
        const delta = _delta(campos, _projecaoDoRide(ride, tz));
        const quando = String(ev.updated || _agoraISO());
        db.transaction(() => {
          const mexeu = _aplicarEdicao(db, ride.id, delta, quando);
          _gravarVinculo(db, {
            eventId: ev.id, rideId: ride.id, origem: vinculo.origem, marcador,
            dia: campos.data, span: 1,
          });
          if (mexeu) c.atualizados++; else c.ignorados++;   // só mudou formato
        })();
      } else {
        // O Veloce é mais novo (ou empatou): ele ganha, e o estado dele volta
        // para o Google pela fila de saída. Sem isto o calendário ficaria
        // divergente para sempre, e o próximo pull veria a mesma diferença.
        try { outbox.enfileirar(db, { rideId: ride.id, op: 'sync', ride: outbox._rowToRide(ride) }); }
        catch (_) { /* fila indisponível não pode derrubar o pull */ }
        c.conflitos++;
      }
    } catch (e) {
      c.erros++;
      if (log) log.warn({ err: e, eventId: ev && ev.id }, '[calendar] evento falhou, seguindo');
    }
  }

  /* As exclusões são aplicadas DEPOIS do laço, com a passada toda lida: o
     teto é por causa, e contar causas exige ter visto todas as lápides. */
  const res = _aplicarExclusoes(db, lapides, { confirmar: !!deps.confirmarExclusoes, log });
  c.excluidos = res.excluidos;
  c.quarentena = res.quarentena;

  /* O cursor só avança com a leitura INTEIRA e aproveitada:
       • `truncado` — a leitura não chegou ao fim (teto de páginas ou de tempo);
       • `tetoAtingido` — sobrou evento para importar nesta janela;
       • `erros` — alguma linha não foi aplicada.
     Em qualquer dos três, salvar o cursor ENGOLIRIA o que ficou de fora, e
     ele nunca mais seria visto. Reler custa uma listagem; perder evento em
     silêncio custa confiança na feature.

     ⚠️ `quarentena` entra na MESMA regra, e é o que faz o teto da #248
     funcionar: as lápides recusadas voltam na passada seguinte em vez de se
     perderem para sempre (o `syncToken` só devolve uma lápide uma vez). O
     resto da passada é idempotente por `marcador`, então reler reaplica como
     eco. O custo é uma listagem a cada 30 min até alguém liberar — barato
     diante de "apagou 12 passeios" ou "esqueceu 12 exclusões". */
  const aproveitada = !c.truncado && !c.tetoAtingido && !c.erros && !c.quarentena;
  if (r.nextSyncToken && aproveitada) _salvarToken(db, r.nextSyncToken);
  if (r.full && aproveitada) _salvarFullAt(db);

  if (!aproveitada) {
    c.erro = c.truncado ? 'leitura parcial (teto de paginas ou de tempo)'
      : c.tetoAtingido ? `teto de ${MAX_IMPORTADOS_POR_PASSADA} importacoes por passada atingido`
        : c.quarentena ? `${c.quarentena.passeios} exclusao(oes) em ${c.quarentena.grupos} `
          + `causa(s) acima do teto (${TETO_GRUPOS_EXCLUSAO} causas / `
          + `${TETO_PASSEIOS_EXCLUSAO} passeios) — nada excluido`
          : `${c.erros} evento(s) falharam`;
    if (log) log.warn(c, '[calendar] pull incompleto — cursor NAO avancado');
  }
  _carimbar(db, c);

  // Fila de saída pode ter ganhado linhas na resolução de conflito.
  if (c.conflitos) outbox.agendarDrenagem(db, log);

  if (log && (c.importados || c.atualizados || c.conflitos || c.excluidos)) {
    log.info(c, '[calendar] pull aplicado');
  }
  return c;
}

/**
 * Para o diagnóstico: o que o último pull fez. Sem isso a fatia 1 falha
 * CALADA, que é exatamente o erro do #194 — cinco semanas sem sincronizar
 * sem nada aparecer em tela nenhuma.
 */
function status(db) {
  const base = {
    ligado: toggleLigado(db),
    janelaDias: JANELA_DIAS,
    temSyncToken: false, vinculos: 0,
    ultimoPullAt: null, ultimoFullAt: null,
    importados: null, atualizados: null, ignorados: null,
    // #248: `cancelados` é o último pull, `canceladosTotal` é desde sempre —
    // e é o acumulado que diz se a fatia 2 (exclusão vinda do Google) tem
    // demanda. Vivendo em zero, a fatia 2 não tem por que existir.
    cancelados: null, canceladosTotal: null,
    /* #248 fatia 2: `excluidos` é a última passada, `excluidosTotal` acumula
       (é registro de dado de treino destruído), e `quarentena` é o último
       teto estourado — não-nulo significa que há exclusão PENDENTE, recusada,
       e que o cursor não avança até alguém liberar.

       ⚠️ Ao contrário do `canceladosTotal` logo acima, o `excluidosTotal` é
       EXATO: a exclusão só ocorre quando a lápide encontra VÍNCULO, e ela
       apaga o vínculo junto com o passeio — então a mesma lápide reentregue
       pelo full sync da semana seguinte não encontra nada e não conta nada.
       Medido em produção: uma exclusão real deixou `excluidosTotal = 1`
       enquanto o `canceladosTotal` foi de 2 a 4 com a MESMA lápide. */
    excluidos: null, excluidosTotal: null, quarentena: null,
    // ⚠️ CONTRATO XSS: `erro` sai CRU, e quem renderizar DEVE escapar — é a
    // mesma via indireta do `ultimoErro` do outbox (corpo de erro do Google
    // ecoa valores do payload, que carrega texto livre do usuário).
    erro: null,
  };
  try {
    const m = _lerMeta(db);
    base.temSyncToken = !!m.sync_token;
    base.ultimoPullAt = m.inbox_at || null;
    base.importados = m.inbox_importados == null ? null : m.inbox_importados;
    base.atualizados = m.inbox_atualizados == null ? null : m.inbox_atualizados;
    base.ignorados = m.inbox_ignorados == null ? null : m.inbox_ignorados;
    base.cancelados = m.inbox_cancelados == null ? null : m.inbox_cancelados;
    base.canceladosTotal = m.inbox_cancelados_total == null ? null : m.inbox_cancelados_total;
    base.excluidos = m.inbox_excluidos == null ? null : m.inbox_excluidos;
    base.excluidosTotal = m.inbox_excluidos_total == null ? null : m.inbox_excluidos_total;
    // JSON ilegível no banco não derruba o status — vira null, como se não
    // houvesse quarentena. O campo é diagnóstico, não decisão de código.
    try { base.quarentena = m.inbox_quarentena ? JSON.parse(m.inbox_quarentena) : null; }
    catch (_) { base.quarentena = null; }
    base.erro = m.inbox_erro || null;
    base.ultimoFullAt = m.inbox_full_at || null;
    const v = db.prepare('SELECT COUNT(*) AS n FROM calendar_links').get();
    base.vinculos = (v && v.n) || 0;
  } catch (_) { /* banco antigo sem as colunas não derruba o status */ }
  return base;
}

/** Só para teste: zera o single-flight entre casos. */
function _reset() { _puxando = null; }

module.exports = {
  puxar, status, habilitado, toggleLigado, novoRideId, _reset,
  JANELA_DIAS, IMPORT_DIFICULDADE, MAX_IMPORTADOS_POR_PASSADA, FULL_MAX_DIAS,
  TETO_GRUPOS_EXCLUSAO, TETO_PASSEIOS_EXCLUSAO,
};
