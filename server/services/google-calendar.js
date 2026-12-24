/* ═══════════════════════════════════════════════════════════════════════
   GOOGLE-CALENDAR — o único lugar que fala com a API do Google. Escreve
   eventos no calendário dedicado; nunca lê, nunca reconcilia (a
   sincronização é unidirecional, Veloce → Google, por decisão de produto).

   ── Por que service account, e não OAuth do usuário ────────────────────
   Em app com status "Testing" o refresh token do Google morre em 7 DIAS;
   ter token durável exigiria publicar o app. Service account não expira,
   não tem tela de consentimento e — o que mais importa aqui — não precisa
   de rota de callback: o projeto não tem nenhuma, e o Strava é "refresh
   token colado no .env por um script CLI".

   Em troca, o usuário compartilha o calendário dedicado com o e-mail da
   service account, dando "Fazer alterações nos eventos". Isso funciona em
   conta pessoal (@gmail.com) sem domain-wide delegation — que exigiria
   Workspace. ⚠️ O limite conhecido: a SA **não convida participantes** sem
   delegation. Irrelevante para passeio próprio, e é por isso que os
   eventos vão sem convidado e com `sendUpdates=none`.

   ── Sem dependência nova ───────────────────────────────────────────────
   O fluxo é um JWT RS256 trocado por access token num POST. `jsonwebtoken`
   já é dependência e assina RS256; o resto é `fetch` nativo. Mesmo
   precedente do services/telegram.js e do services/garmin-personal.js —
   `googleapis` são dezenas de MB para quatro chamadas HTTP.
═══════════════════════════════════════════════════════════════════════ */
'use strict';
const fs = require('fs');
const jwt = require('jsonwebtoken');
const config = require('../config');

const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const API = 'https://www.googleapis.com/calendar/v3';
// Escopo MÍNIMO: só eventos, não o calendário inteiro. Não dá para criar
// nem apagar calendário com ele, o que é exatamente o que queremos.
const SCOPE = 'https://www.googleapis.com/auth/calendar.events';

const CALL_TIMEOUT_MS = 20 * 1000;
// Páginas por leitura. 250 eventos por página × 20 = 5.000 — ordem de
// grandeza inalcançável para um calendário de passeios, e o teto existe só
// para que um `nextPageToken` que não termina nunca vire laço infinito.
const LISTA_MAX_PAGINAS = 20;
const LISTA_PAGE_SIZE = 250;
// Orçamento de tempo da leitura INTEIRA. Sem ele, 20 páginas × 20 s de
// timeout prendem a requisição de `POST /api/calendar/pull` por até ~400 s
// num upstream lento. Mesmo molde do CASCATA_BUDGET_MS de ai-providers.js.
const LISTA_BUDGET_MS = 60 * 1000;
const TOKEN_TTL_S = 3600;            // o teto do Google para o `exp` do JWT
const FOLGA_MS = 60 * 1000;          // renova antes de expirar de fato
// ⚠️ Relógio adiantado faz o Google devolver `invalid_grant` com mensagem
// que não diz nada. Nascer 30s no passado é o seguro contra skew da LXC.
const SKEW_S = 30;

let _chave = null;         // { client_email, private_key } — cache do arquivo
let _chaveLida = false;
let _modoChave = null;     // permissão do arquivo, em octal (ex.: '600')
let _token = null;         // { access_token, expMs }
let _tokenEmVoo = null;    // Promise — single-flight (ver abaixo)

/* Lê a chave 0600. Ausente ou podre = integração desligada.
 *
 * O resultado POSITIVO é cacheado para sempre (a chave não muda em processo
 * vivo); o NEGATIVO vale por TTL_NEGATIVO (#372).
 *
 * Antes, a primeira chamada marcava `_chaveLida = true` e cacheava tudo —
 * inclusive o negativo. Corrigir o `chmod 600`, ou colocar o arquivo depois, NÃO
 * religava a integração até o restart: `habilitado()` passava a devolver false e
 * `enfileirar` respondia `motivo: 'desligado'` sem log, com o `console.error`
 * saindo uma única vez. E a mensagem orienta "Corrija com: chmod 600" sem dizer
 * que é preciso reiniciar — ou seja, mandava fazer algo que não resolvia.
 *
 * 60 s é curto o bastante para o conserto pegar no próximo tick do scheduler
 * (que roda a cada 30 min) e longo o bastante para não transformar `habilitado()`
 * — chamado em todo enfileiramento — num `statSync` por chamada. */
const TTL_NEGATIVO_MS = 60 * 1000;
let _chaveNegativaEm = 0;

function lerChave() {
  if (_chave) return _chave;                       // positivo: vale para sempre
  if (_chaveLida && (Date.now() - _chaveNegativaEm) < TTL_NEGATIVO_MS) return null;
  _chaveLida = true;
  _chaveNegativaEm = Date.now();
  _modoChave = null;
  try {
    _modoChave = (fs.statSync(config.GOOGLE_SA_KEY_FILE).mode & 0o777).toString(8);
    // ⚠️ FAIL-CLOSED por permissão, e não só um aviso. O arquivo mora em
    // `data/`, que é o webroot do nginx: a chave privada legível por outro
    // usuário ali significa `GET /data/google-sa.json` entregando
    // autorização de escrita no calendário. O `deny ^~ /data` é a outra
    // barreira, mas vive numa config de borda NÃO VERSIONADA — esta é a que
    // sobrevive a alguém mexer nela, e por isso recusa em vez de avisar.
    //
    // O caminho em que isso acontece é banal: baixar o JSON do console do
    // Google e copiar com umask padrão dá 0644.
    if ((parseInt(_modoChave, 8) & 0o077) !== 0) {
      // A orientação diz o que fazer E que o conserto pega sozinho — antes do
      // TTL negativo, só reiniciando (#372).
      console.error('[calendar] google-sa.json legivel por outros usuarios — '
        + 'integracao DESLIGADA. Corrija com: chmod 600 <arquivo>; '
        + 'a integracao volta sozinha em ate 60s.');
      return (_chave = null);
    }
    const j = JSON.parse(fs.readFileSync(config.GOOGLE_SA_KEY_FILE, 'utf8'));
    if (j && j.client_email && j.private_key) _chave = j;
  } catch (_) {
    _chave = null;   // não logar: o erro pode carregar o caminho do segredo
  }
  return _chave;
}

/** A chave está legível por alguém além do dono? */
function chaveExposta() {
  lerChave();
  if (!_modoChave) return false;
  return (parseInt(_modoChave, 8) & 0o077) !== 0;
}

function isConfigured() {
  return !!(config.GOOGLE_CALENDAR_ID && lerChave());
}

/** O e-mail que o usuário tem de autorizar no calendário. Sem segredo. */
function contaDeServico() {
  const k = lerChave();
  return k ? k.client_email : '';
}

/**
 * Mensagem de erro segura. ⚠️ Nunca propagar corpo do Google nem `err.cause`
 * cru: o `cause` do undici carrega a URL da requisição, e a URL do endpoint
 * de token aparece junto do corpo que contém a assertion assinada. Truncado
 * porque o texto vai para `ultimo_erro` na fila e para o log.
 */
function resumirErro(status, corpo) {
  const txt = String(corpo || '').replace(/\s+/g, ' ').slice(0, 300);
  return status ? `HTTP ${status}: ${txt}` : txt || 'falha de transporte';
}

function erro(status, corpo, { tokenPhase = false } = {}) {
  const e = new Error(resumirErro(status, corpo));
  e.upstreamStatus = status;
  e.upstreamBody = String(corpo || '').slice(0, 300);
  // ⚠️ Marca a FASE, e isso é o que impede a fila de se matar sozinha.
  // O endpoint de token responde **400** `invalid_grant` justamente nos casos
  // de credencial: relógio da LXC fora de sincronia, chave girada, conta de
  // serviço removida. Sem esta marca, `classificarErro` veria "400" e diria
  // 'permanente' — e aí 25 linhas por passada virariam `morto` na PRIMEIRA
  // tentativa, sem retentar quando o problema externo fosse consertado. É
  // exatamente o modo de falha que o comentário de `classificarErro` diz
  // querer evitar; o status sozinho não distingue "dado ruim" de "não
  // consegui nem autenticar".
  if (tokenPhase) e.tokenPhase = true;
  return e;
}

/**
 * Access token, com cache e **single-flight**.
 *
 * ⚠️ O single-flight não é refinamento: um clique em "repetir 52 semanas"
 * dispara 53 POSTs em /api/rides em paralelo (os mutators de js/storage.js
 * são fire-and-forget), e o import de backup chega a 1000. Com o cache
 * ingênuo ("se expirou, busca"), todas essas chamadas encontram o cache
 * vazio ao mesmo tempo e viram 53 trocas de token simultâneas. Guardar a
 * PROMESSA faz as concorrentes esperarem a mesma ida — é o mesmo motivo
 * pelo qual js/core/data-cache.js memoiza promessa, e não valor.
 */
async function getAccessToken() {
  if (_token && Date.now() < _token.expMs - FOLGA_MS) return _token.access_token;
  if (_tokenEmVoo) return _tokenEmVoo;
  _tokenEmVoo = _buscarToken().finally(() => { _tokenEmVoo = null; });
  return _tokenEmVoo;
}

async function _buscarToken() {
  const chave = lerChave();
  if (!chave) throw erro(0, 'google calendar sem credencial', { tokenPhase: true });

  const agora = Math.floor(Date.now() / 1000) - SKEW_S;
  // Sem `sub`: não há domain-wide delegation numa conta pessoal. É por isso
  // que o calendário precisa estar COMPARTILHADO com a service account.
  let assertion;
  try {
    assertion = jwt.sign({
      iss: chave.client_email,
      scope: SCOPE,
      aud: TOKEN_URL,
      iat: agora,
      exp: agora + TOKEN_TTL_S,
    }, chave.private_key, { algorithm: 'RS256' });
  } catch (_) {
    // Único ponto da feature que TOCA a chave privada. A mensagem é
    // substituída de propósito: hoje as de jsonwebtoken/OpenSSL para PEM
    // podre não carregam material de chave, mas esta é a única superfície
    // em que uma troca de versão de lib poderia transformar isso num
    // vazamento — e o texto vai para `ultimo_erro` e para o log.
    throw erro(0, 'falha ao assinar a assertion', { tokenPhase: true });
  }

  const corpo = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  });

  // UM try para as três formas de falhar — transporte, status e corpo.
  // ⚠️ O resp.json() TEM de estar aqui dentro: o AbortSignal.timeout aborta
  // a operação inteira, leitura do corpo inclusive. Com ele fora, um
  // upstream que entrega headers e pendura o corpo lança um erro que o
  // catch não pega (foi a regressão da v2.12.44 em routes/weather.js).
  let dados;
  try {
    const resp = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: corpo,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const texto = await resp.text();
    if (!resp.ok) throw erro(resp.status, texto, { tokenPhase: true });
    // ⚠️ Mensagem FIXA. No Node 20+ o erro de `JSON.parse` inclui um trecho
    // do próprio input, e aqui o input é a resposta do endpoint de TOKEN: um
    // 200 com JSON malformado poria o começo do `access_token` no log e em
    // `ultimo_erro`. É a mesma disciplina que o resto deste arquivo segue —
    // nada da fase de token sai cru.
    try { dados = JSON.parse(texto); }
    catch (_) { throw erro(0, 'resposta de token ilegivel', { tokenPhase: true }); }
  } catch (e) {
    if (e.upstreamStatus) throw e;
    throw erro(0, e.name === 'TimeoutError' ? 'timeout ao obter token' : e.message,
      { tokenPhase: true });
  }

  if (!dados || !dados.access_token) {
    throw erro(0, 'resposta de token sem access_token', { tokenPhase: true });
  }
  _token = {
    access_token: dados.access_token,
    expMs: Date.now() + (Number(dados.expires_in) || TOKEN_TTL_S) * 1000,
  };
  return _token.access_token;
}

function urlEventos(sufixo = '') {
  const cal = encodeURIComponent(config.GOOGLE_CALENDAR_ID);
  return `${API}/calendars/${cal}/events${sufixo}?sendUpdates=none`;
}

/** Uma chamada autenticada. Devolve `{ status, corpo }` — nunca lança por status. */
async function _chamar(url, { method = 'GET', body } = {}) {
  const token = await getAccessToken();
  try {
    const resp = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    const texto = await resp.text();
    return { status: resp.status, corpo: texto };
  } catch (e) {
    throw erro(0, e.name === 'TimeoutError' ? 'timeout na chamada' : e.message);
  }
}

/**
 * Cria ou atualiza o evento, idempotente pelo id derivado do passeio.
 *
 * ⚠️ A ordem é **PUT primeiro**, e isso é deliberado. O caminho óbvio
 * (POST com id, 409 → PUT) encosta num comportamento que a documentação do
 * Google não fecha: id de evento EXCLUÍDO pode não ser reutilizável, e aí
 * um POST devolveria 409 para sempre — o passeio nunca mais teria evento.
 * O PUT não depende disso: atualiza se existe, e ressuscita um evento
 * cancelado quando mandamos `status: 'confirmed'`. Custa uma chamada extra
 * na criação, o que é irrisório no volume de passeios planejados.
 *
 * @return {string} o id do evento efetivamente gravado
 */
async function upsertEvent(event) {
  const corpoPut = { ...event, status: 'confirmed' };
  let r = await _chamar(urlEventos(`/${encodeURIComponent(event.id)}`), {
    method: 'PUT', body: corpoPut,
  });
  if (r.status === 200) return event.id;

  if (r.status === 404) {
    // Não existe ainda: cria com o id que derivamos.
    r = await _chamar(urlEventos(), { method: 'POST', body: event });
    if (r.status === 200 || r.status === 201) return event.id;
    // 409 aqui significa que o evento existe em algum estado que o PUT não
    // alcançou. Uma última tentativa de PUT confirmado antes de desistir.
    if (r.status === 409) {
      const r2 = await _chamar(urlEventos(`/${encodeURIComponent(event.id)}`), {
        method: 'PUT', body: corpoPut,
      });
      if (r2.status === 200) return event.id;
      throw erro(r2.status, r2.corpo);
    }
  }
  throw erro(r.status, r.corpo);
}

/**
 * Remove o evento.
 *
 * ⚠️ 404, 410 **e 409** contam como sucesso: o estado desejado ("não
 * existir") já vale. O 409 entra porque a documentação de erros do Google
 * avisa que excluir um evento já excluído pode devolvê-lo — tratar só o 404
 * deixaria a linha presa na fila para sempre, tentando apagar o que não
 * está lá.
 */
async function deleteEvent(eventId) {
  const r = await _chamar(urlEventos(`/${encodeURIComponent(eventId)}`), { method: 'DELETE' });
  if (r.status === 200 || r.status === 204) return true;
  if (r.status === 404 || r.status === 410 || r.status === 409) return true;
  throw erro(r.status, r.corpo);
}

/* ═══════════════════════════════════════════════════════════════════════
   LEITURA (#240 fatia 1) — Google → Veloce

   ── Por que `syncToken`, e não varrer a janela toda a cada pull ────────
   O token é o cursor do próprio Google: a chamada seguinte devolve só o que
   mudou desde ela. Sem ele, cada passada traria todos os eventos da janela
   e a decisão "mudou ou não" dependeria inteiramente do nosso `marcador` —
   que funciona, mas gastaria rede de graça a cada 30 min, para sempre.

   ⚠️ O token EXPIRA, e a resposta é **HTTP 410**. Isso não é erro: é o
   Google dizendo "faz tempo demais, recomece do zero". Quem trata 410 como
   falha transitória entra em retentativa eterna com o mesmo token morto; o
   certo é um full sync e um token novo, e é por isso que a função devolve
   `expirado: true` em vez de lançar.

   ── Os parâmetros não podem mudar no meio da corrente ──────────────────
   O Google invalida o `syncToken` se a chamada incremental vier com filtro
   diferente do full sync que o originou. Daí `_paramsBase()` ser UMA
   função, usada pelos dois caminhos: mudar filtro aqui sem pensar significa
   410 em toda passada seguinte, para sempre.
═══════════════════════════════════════════════════════════════════════ */

/** Filtros que TÊM de ser idênticos no full e no incremental. */
function _paramsBase() {
  return {
    // Recorrência EXPANDIDA em instâncias (decisão da fatia 1): um "toda
    // terça" criado no Google vira N passeios independentes, que é
    // exatamente o que a recorrência do próprio Veloce já faz. O teto de
    // janela — sem o qual uma recorrência sem data final é infinita — mora
    // no inbox, porque a chamada incremental não aceita `timeMax`.
    singleEvents: 'true',
    // Exclusão chega como `status: 'cancelled'`. A fatia 1 IGNORA, mas o
    // parâmetro entra desde já: tirá-lo depois invalidaria todo token em uso.
    showDeleted: 'true',
    maxResults: String(LISTA_PAGE_SIZE),
  };
}

function urlListar(params) {
  const cal = encodeURIComponent(config.GOOGLE_CALENDAR_ID);
  const qs = new URLSearchParams(params);
  return `${API}/calendars/${cal}/events?${qs}`;
}

/**
 * Lê o calendário, incremental quando há `syncToken` e completo quando não.
 *
 * @param  {string} [opts.syncToken]
 * @param  {number} [opts.janelaDias]  teto da janela do FULL sync
 * @return {{eventos: Array, nextSyncToken: string|null, expirado: boolean, full: boolean}}
 */
async function listarEventos({ syncToken = null, janelaDias = 180 } = {}) {
  const base = _paramsBase();
  const eventos = [];
  let pageToken = null;
  let nextSyncToken = null;

  const prazo = Date.now() + LISTA_BUDGET_MS;
  for (let pagina = 0; pagina < LISTA_MAX_PAGINAS; pagina++) {
    // Estourar o orçamento sai pela mesma porta que o teto de páginas: a
    // leitura é PARCIAL, e `truncado` impede que ela passe por completa.
    if (pagina > 0 && Date.now() > prazo) break;
    const params = { ...base };
    if (syncToken) {
      // ⚠️ Nada de `timeMin`/`timeMax` junto do token: a API recusa, e
      // mesmo que aceitasse o filtro diferente invalidaria a corrente.
      params.syncToken = syncToken;
    } else {
      // Instantes absolutos, de propósito: um dia para trás cobre o evento
      // de hoje que já começou, e o teto para frente limita a recorrência
      // infinita. Nenhuma aritmética de fuso aqui — a janela é grossa e a
      // precisão de borda não muda decisão nenhuma.
      const agora = Date.now();
      params.timeMin = new Date(agora - 24 * 3600 * 1000).toISOString();
      params.timeMax = new Date(agora + janelaDias * 24 * 3600 * 1000).toISOString();
    }
    if (pageToken) params.pageToken = pageToken;

    const r = await _chamar(urlListar(params));
    // 410 GONE: o token morreu. Sinal, não exceção — quem chama recomeça.
    if (r.status === 410) return { eventos: [], nextSyncToken: null, expirado: true, full: false };
    if (r.status !== 200) throw erro(r.status, r.corpo);

    let dados;
    try { dados = JSON.parse(r.corpo); } catch (_) { throw erro(0, 'resposta de lista ilegivel'); }
    for (const ev of (dados.items || [])) eventos.push(ev);

    pageToken = dados.nextPageToken || null;
    nextSyncToken = dados.nextSyncToken || nextSyncToken;
    if (!pageToken) break;
  }

  // ⚠️ Estourar o teto de páginas devolve leitura PARCIAL, e ela não pode
  // passar por completa: o `nextSyncToken` só vem na última página, então
  // uma parcial nem avançaria o cursor — ficaria relendo as mesmas páginas
  // a cada 30 min, para sempre, sem nunca chegar ao fim. É o tipo de parada
  // em silêncio que custou cinco semanas no #194, e por isso vira sinal.
  return {
    eventos, nextSyncToken, expirado: false,
    full: !syncToken, truncado: !!pageToken,
  };
}

/**
 * Altera APENAS os campos informados, preservando o resto do evento.
 *
 * ⚠️ Existe por causa do evento NASCIDO NO GOOGLE (#240 fatia 1). O `PUT` do
 * `upsertEvent` substitui o recurso inteiro: usado num evento que o usuário
 * criou na interface dele, apagaria convidados, local, cor e anexos — dado
 * dele, no calendário dele, destruído por uma edição feita aqui. O PATCH
 * mexe só no que é nosso (título, descrição, início e fim).
 *
 * Para evento que NASCEU aqui o PUT continua certo: nós somos a fonte
 * inteira do recurso, e o PUT é o que ressuscita evento cancelado.
 *
 * @return {boolean} false se o evento não existe mais (404) — quem chama cria
 */
async function patchEvent(eventId, campos) {
  const r = await _chamar(urlEventos(`/${encodeURIComponent(eventId)}`), {
    method: 'PATCH', body: campos,
  });
  if (r.status === 200) return true;
  if (r.status === 404 || r.status === 410) return false;
  throw erro(r.status, r.corpo);
}

/** Só para teste: zera os caches de módulo. */
function _reset() {
  _chave = null; _chaveLida = false; _modoChave = null; _token = null; _tokenEmVoo = null;
}

module.exports = {
  isConfigured, contaDeServico, chaveExposta, getAccessToken, upsertEvent, deleteEvent,
  listarEventos, patchEvent, urlListar,
  resumirErro, _reset, SCOPE, TOKEN_URL, CALL_TIMEOUT_MS,
  LISTA_PAGE_SIZE, LISTA_MAX_PAGINAS, LISTA_BUDGET_MS,
};
