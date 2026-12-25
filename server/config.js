/* ═══════════════════════════════════════════════════════════════════════
   CONFIG — leitura e validacao do .env
═══════════════════════════════════════════════════════════════════════ */
const path = require('path');
// ENV_FILE permite que uma 2a instancia (ex.: demo) carregue um arquivo de
// ambiente proprio SEM ler o server/.env de producao (que tem tokens reais
// Strava/Garmin). Sem ENV_FILE, comportamento padrao: carrega ./.env.
require('dotenv').config(process.env.ENV_FILE ? { path: process.env.ENV_FILE } : undefined);

const required = ['ADMIN_USER', 'ADMIN_PASS_HASH', 'JWT_SECRET'];
const missing = required.filter(k => !process.env[k]);
if (missing.length) {
  console.error(`[config] Variaveis obrigatorias ausentes no .env: ${missing.join(', ')}`);
  console.error('Veja server/.env.example para referencia.');
  process.exit(1);
}

module.exports = {
  ADMIN_USER:      process.env.ADMIN_USER,
  ADMIN_PASS_HASH: process.env.ADMIN_PASS_HASH,
  JWT_SECRET:      process.env.JWT_SECRET,
  SESSION_DAYS:    parseInt(process.env.SESSION_DAYS || '7', 10),
  PORT:            parseInt(process.env.PORT || '3000', 10),
  HOST:            process.env.HOST || '127.0.0.1',
  COOKIE_SECURE:   process.env.COOKIE_SECURE === 'true',

  // Banco/cookie parametrizaveis (default = comportamento single-user atual).
  // Permite rodar uma 2a instancia (ex.: demo) apontando para outro DB_PATH
  // e com COOKIE_NAME distinto, sem tocar no codigo. Ver docs/instancia demo.
  DATA_DIR:        process.env.DATA_DIR || path.resolve(__dirname, '..', 'data'),
  DB_PATH:         process.env.DB_PATH || path.join(process.env.DATA_DIR || path.resolve(__dirname, '..', 'data'), 'training.db'),
  COOKIE_NAME:     process.env.COOKIE_NAME || 'tb_session',
  COOKIE_PATH:     process.env.COOKIE_PATH || '/',

  // Origens permitidas pelo CORS (hardening — mesmo servindo same-origin via
  // nginx). Lista separada por virgula no .env; default cobre producao + dev.
  ALLOWED_ORIGINS: (process.env.ALLOWED_ORIGINS ||
    'https://veloce.arkhamcloud.net,https://bike.arkhamcloud.net,http://localhost:8000,http://127.0.0.1:8000')
    .split(',').map(s => s.trim()).filter(Boolean),

  // Strava (opcional — se nao configurado, /api/strava/* retorna disconnected)
  STRAVA_CLIENT_ID:     process.env.STRAVA_CLIENT_ID || '',
  STRAVA_CLIENT_SECRET: process.env.STRAVA_CLIENT_SECRET || '',
  STRAVA_REFRESH_TOKEN: process.env.STRAVA_REFRESH_TOKEN || '',

  // Gemini (opcional — se nao configurado, POST /api/performance-analysis
  // retorna erro e a UI cai no fallback de cache/mensagem de erro simples)
  GEMINI_API_KEY: process.env.GEMINI_API_KEY || '',

  // Groq (opcional — fallback da Analise de Performance quando o Gemini
  // falha ou fica sem chave/cota; ver server/services/ai-providers.js)
  GROQ_API_KEY: process.env.GROQ_API_KEY || '',

  // Telegram (opcional — relatorio mensal resumido em PNG, #95 Fase 2). Sem
  // token/chat_id, o envio automatico e' pulado. Setup: scripts/telegram-setup.sh.
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_CHAT_ID:   process.env.TELEGRAM_CHAT_ID || '',

  // Web Push / VAPID (opcional — push ativo no celular, #3 Nivel B). Sem o par
  // de chaves, o envio e' pulado (mesmo padrao opt-in do Telegram). Gere o par
  // com: node scripts/vapid-setup.js — cole as 3 linhas no .env.
  VAPID_PUBLIC_KEY:  process.env.VAPID_PUBLIC_KEY  || '',
  VAPID_PRIVATE_KEY: process.env.VAPID_PRIVATE_KEY || '',
  // VAPID_SUBJECT e' o contato que o servico de push usa para falar com quem
  // envia (spec exige mailto: ou https:). O default era o e-mail PESSOAL do
  // dono, num repositorio PUBLICO — endereco pessoal em pagina publica e' alvo
  // de spam e de credential stuffing, e nao ha ganho nenhum: a URL do proprio
  // site identifica o remetente igual. Quem quiser um contato real poe no .env,
  // que nao e' publico.
  //
  // ⚠️ Trocar aqui NAO apaga o endereco do historico do git — e e' por isso que
  // a razao acima continua valendo: o repositorio segue publico.
  //
  // ⚠️ Este comentario dizia "num arquivo que o nginx serve (/server/config.js
  // responde 200)". Isso deixou de ser verdade na #294, que aplicou
  // `deny ^~ /server` — e a frase envelhecida ja produziu UM falso-positivo de
  // revisao (o de numero 10 em BUGS.md), porque e' lida como estado atual.
  // Medido pela internet em 25/12/2026, que e' o unico metodo que vale para
  // exposicao: /server/config.js 404, /server/package.json 404, /server/.env e
  // /.env 403. Ler a config do nginx nao serve — foi assim que o furo de 08/12
  // passou batido.
  VAPID_SUBJECT:     process.env.VAPID_SUBJECT     || 'https://veloce.arkhamcloud.net',

  // Google Calendar (opcional — reflete os passeios num calendario dedicado).
  // ⚠️ A credencial e' uma chave privada RSA, PEM MULTILINHA: nao cabe no .env,
  // mora em arquivo 0600 (mesmo padrao do data/strava_token.json). Sem o par
  // arquivo+calendar_id, o envio e' pulado — opt-in, como Telegram e VAPID.
  //
  // O default fica em DATA_DIR de proposito, junto dos outros segredos
  // (strava_token.json, garmin_session/), e NAO fora do repo: o webroot do
  // nginx e' a raiz do repositorio, entao qualquer lugar dentro dele seria
  // igualmente servido — concentrar em data/ e' o que torna um unico
  // `deny ^~ /data` suficiente para todos. A defesa que nao depende da config
  // de borda e' o fail-closed por permissao em services/google-calendar.js.
  GOOGLE_SA_KEY_FILE: process.env.GOOGLE_SA_KEY_FILE
    || path.join(process.env.DATA_DIR || path.resolve(__dirname, '..', 'data'), 'google-sa.json'),
  GOOGLE_CALENDAR_ID: process.env.GOOGLE_CALENDAR_ID || '',
  GOOGLE_CALENDAR_TZ: process.env.GOOGLE_CALENDAR_TZ || 'America/Sao_Paulo',
};
