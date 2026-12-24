/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/profile (perfil singleton) + /api/user/avatar
═══════════════════════════════════════════════════════════════════════ */
const path = require('path');
const config = require('../config');
const fs   = require('fs');
const { requireAuth } = require('../middleware/auth');

// Campos conhecidos do perfil (singleton). PUT /api/profile descarta chaves
// fora desta lista E valor com tipo/faixa invalidos — antes so a chave era
// checada, entao uma string arbitraria chegava crua ao banco e voltava para
// dentro de atributos HTML no frontend (BUG-056, XSS armazenado).
// Cada validador devolve o valor NORMALIZADO ou undefined para descartar.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const num = (min, max) => (v) => {
  const n = typeof v === 'number' ? v : Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : undefined;
};
const str = (max) => (v) =>
  typeof v === 'string' && v.length <= max ? v : undefined;
const isoDate = (v) =>
  typeof v === 'string' && ISO_DATE.test(v) ? v : undefined;
const enumVal = (valores) => (v) => (valores.includes(v) ? v : undefined);
// Array com itens dentro do enum, sem duplicatas, até `max` itens. Array
// vazio é um valor LEGÍTIMO (usuário desmarcou tudo — "limpar o campo"),
// diferente de um item fora do enum, que invalida o array inteiro (mesmo
// rigor do resto do arquivo: nao tenta "salvar o que der", descarta o campo).
const arrEnum = (valores, max) => (v) => {
  if (!Array.isArray(v) || v.length > max) return undefined;
  if (v.length === 0) return v;
  const unicos = [...new Set(v)];
  return unicos.length === v.length && v.every((x) => valores.includes(x)) ? v : undefined;
};

// Treino IA (IDEIA-7, Issue #1) — intake novo do perfil, usado para montar o
// prompt de geracao do Plano de Treino Semanal. Sem FTP/potencia: tudo
// baseado em FC/percepcao (ver GET /garmin/calibration).
const DIAS_SEMANA = ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado', 'domingo'];
const OBJETIVOS_TREINO_IA = ['condicionamento', 'performance', 'perdaPeso'];
const NIVEIS_EXPERIENCIA = ['iniciante', 'intermediario', 'avancado'];

const PROFILE_FIELDS = {
  nome:            str(120),
  dataNascimento:  isoDate,
  dataInicioPlano: isoDate,
  sexo:            (v) => (v === 'm' || v === 'f' ? v : undefined),
  altura:          num(50, 300),
  pesoAtual:       num(10, 600),
  pesoMeta:        num(10, 600),
  bikePeso:        num(1, 100),
  bikeModelo:      str(120),
  fcMax:           num(80, 250),
  hasAvatar:       (v) => (typeof v === 'boolean' ? v : undefined),
  // ISO string vinda do proprio POST /api/user/avatar (nao e' numero); vai
  // parar num ?ts= de cache-busting, entao basta ser string curta.
  avatarUpdatedAt: str(40),
  // Treino IA — intake (ver comentario acima dos enums).
  objetivosPrioridade: arrEnum(OBJETIVOS_TREINO_IA, 3),
  diasDisponiveis:     arrEnum(DIAS_SEMANA, 7),
  duracaoSessaoMin:    num(15, 300),
  diaLongao:           enumVal(DIAS_SEMANA),
  nivelExperiencia:    enumVal(NIVEIS_EXPERIENCIA),
  // Relatório mensal pelo Telegram (#95 Fase 2) — toggle do envio automático.
  relatorioMensalTelegram: (v) => (typeof v === 'boolean' ? v : undefined),
  // Ativação por conexão (#135) — gateiam SÓ o sync automático do scheduler; o
  // sync manual e o login seguem disponíveis. Ausente = LIGADO (ver
  // syncAutoLigado em server/scheduler.js): quem nunca abriu o Perfil continua
  // sincronizando, ao contrário do toggle do Telegram, que é opt-in.
  stravaSyncAuto:  (v) => (typeof v === 'boolean' ? v : undefined),
  garminSyncAuto:  (v) => (typeof v === 'boolean' ? v : undefined),
  // Passeios no Google Calendar. OPT-IN como o do Telegram, e pelo mesmo
  // motivo: escreve em serviço de terceiro. Ausente = desligado.
  googleCalendarSync: (v) => (typeof v === 'boolean' ? v : undefined),
  // A VOLTA (#240 fatia 1), em toggle PRÓPRIO. Quem aceitou escrever no
  // Google não aceitou automaticamente que o Google escreva de volta: é o
  // sentido da volta que pode criar passeio que o usuário não criou aqui.
  // Opt-in, como o de ida. Ausente = desligado.
  googleCalendarImport: (v) => (typeof v === 'boolean' ? v : undefined),
};
const ALLOWED_PROFILE_KEYS = new Set(Object.keys(PROFILE_FIELDS));
const MAX_PROFILE_BYTES = 16 * 1024; // perfil e pequeno; teto generoso

// DATA_DIR vem do config, nao de path.resolve(__dirname, ...): o comentario em
// config.js:27-29 promete que DATA_DIR permite uma 2a instancia (demo) isolada,
// mas ate 2026-12-08 SO o banco (db/init.js) respeitava a variavel -- avatares,
// snapshots e o token do Strava iam para o data/ de producao de qualquer jeito.
// Em producao o valor e' identico (o default do config aponta para o mesmo
// diretorio), entao isto nao muda nada la; muda o isolamento de testes e da
// demo, e permite testar o fail-closed do avatar (#243 A1).
const AVATAR_DIR  = path.join(config.DATA_DIR, 'avatars');
const AVATAR_JPG  = path.join(AVATAR_DIR, 'avatar.jpg');
const AVATAR_PNG  = path.join(AVATAR_DIR, 'avatar.png');
const MAX_BYTES   = 3 * 1024 * 1024;        // 3 MB

if (!fs.existsSync(AVATAR_DIR)) fs.mkdirSync(AVATAR_DIR, { recursive: true });

// ── dimensoes via parse de header (sem dependencias) ─────────────
function pngDims(buf) {
  // Assinatura: 89 50 4E 47 0D 0A 1A 0A, IHDR comeca em offset 8
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504E47) return null;
  const w = buf.readUInt32BE(16);
  const h = buf.readUInt32BE(20);
  return { w, h };
}
function jpegDims(buf) {
  if (buf.length < 4 || buf[0] !== 0xFF || buf[1] !== 0xD8) return null;
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xFF) return null;
    const marker = buf[i + 1];
    i += 2;
    // SOF0..SOF15 exceto DHT(C4) DAC(CC) RST(C8 final) -> SOF: C0-CF excluindo C4, C8, CC
    if (marker >= 0xC0 && marker <= 0xCF && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC) {
      // segment: length(2) + precision(1) + height(2) + width(2)
      const h = buf.readUInt16BE(i + 3);
      const w = buf.readUInt16BE(i + 5);
      return { w, h };
    }
    const segLen = buf.readUInt16BE(i);
    i += segLen;
  }
  return null;
}

function clearAvatars() {
  for (const f of [AVATAR_JPG, AVATAR_PNG]) {
    try { fs.unlinkSync(f); } catch (_) {}
  }
}

/**
 * Caminho do avatar atual — FAIL-CLOSED contra symlink (#243 A1).
 *
 * `fs.existsSync` SEGUE symlink, então um `avatar.jpg -> server/.env` fazia
 * esta rota entregar o `.env` com `Content-Type: image/jpeg`. A porta de
 * entrada era o restore de ZIP (o `unzip` restaura symlink e o `cpSync` o
 * preserva), já fechada em routes/backup.js — isto é a segunda barreira, no
 * ponto onde o arquivo é LIDO, e vale também para um link criado por qualquer
 * outro caminho.
 *
 * `lstatSync` não segue o link, então symlink reprova no `isFile()`. Não uso
 * `realpathSync` comparando com o próprio caminho de propósito: qualquer
 * symlink no meio do caminho de deploy (ex.: `/home/prod/env/prod`) faria a
 * comparação falhar e o avatar legítimo desapareceria.
 */
function currentAvatarPath() {
  // O diretório também: `avatars` sendo um link levaria a leitura para fora.
  try { if (!fs.lstatSync(AVATAR_DIR).isDirectory()) return null; }
  catch (_) { return null; }

  for (const [file, mime] of [[AVATAR_PNG, 'image/png'], [AVATAR_JPG, 'image/jpeg']]) {
    try { if (fs.lstatSync(file).isFile()) return { file, mime }; }
    catch (_) { /* ausente: tenta o próximo */ }
  }
  return null;
}

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  fastify.get('/api/profile', async () => {
    const row = fastify.db
      .prepare('SELECT payload FROM user_profile WHERE id = 1')
      .get();
    if (!row) return {};
    try { return JSON.parse(row.payload); } catch (e) {
      fastify.log.warn({ err: e }, 'profile payload corrompido no banco — retornando vazio');
      return {};
    }
  });

  /* Semente legada do perfil (#365). O arquivo preenchido mora em `data/`, que o
     nginx NEGA (`location ^~ /data`, conferido na LXC em 23/12/2026) e cujos
     arquivos nascem 0600 — é a regra do CLAUDE.md de concentrar dado sensível
     ali. Antes o template mandava criar `docs/dados_usuario.txt` e o frontend o
     buscava com `fetch('docs/…')`: `docs/` NÃO tem `deny` (medido: um ADR
     responde 200 pela internet) e o nome preenchido não estava no `.gitignore`,
     num repositório público — dois vazamentos pelo mesmo ato.
     Como `data/` é negado, o navegador não alcança o arquivo direto; esta rota é
     a única porta, e ela já herda o `requireAuth` do preHandler acima.
     Devolve texto cru: quem interpreta é `parseLegacyTxt` no frontend, que já
     existia e é a fonte única do formato. */
  fastify.get('/api/profile/seed-legado', async (req, reply) => {
    const caminho = path.join(config.DATA_DIR, 'dados_usuario.txt');
    let texto;
    try {
      texto = fs.readFileSync(caminho, 'utf8');
    } catch (e) {
      // Ausência é o caso NORMAL — quase ninguém usa a semente. Só o que não for
      // "não existe" merece log, senão o journal enche de ruído a cada boot.
      if (e.code !== 'ENOENT') req.log.warn({ err: e }, 'seed legado ilegível');
      return reply.code(404).send({ error: 'sem semente' });
    }
    // Teto de tamanho: o template tem ~660 bytes; o que passa disso não é isto.
    if (texto.length > 64 * 1024) {
      req.log.warn({ bytes: texto.length }, 'seed legado grande demais — ignorado');
      return reply.code(413).send({ error: 'semente grande demais' });
    }
    return { texto };
  });

  fastify.put('/api/profile', async (req, reply) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return reply.code(400).send({ error: 'payload invalido' });
    }
    // Mantem apenas campos conhecidos COM valor valido; loga o que caiu, para
    // nao mascarar nem campo novo do frontend fora da whitelist nem valor que
    // o cliente acha que salvou. Chave nula/vazia limpa o campo (o modal de
    // perfil envia '' para "sem valor").
    const clean = {};
    const dropped = [];
    const invalid = [];
    for (const k of Object.keys(body)) {
      if (!ALLOWED_PROFILE_KEYS.has(k)) { dropped.push(k); continue; }
      const raw = body[k];
      if (raw === null || raw === undefined || raw === '') continue;
      const val = PROFILE_FIELDS[k](raw);
      if (val === undefined) invalid.push(k);
      else clean[k] = val;
    }
    if (dropped.length) {
      fastify.log.warn({ dropped }, 'PUT /api/profile: campos desconhecidos descartados');
    }
    if (invalid.length) {
      fastify.log.warn({ invalid }, 'PUT /api/profile: valores invalidos descartados');
    }
    const json = JSON.stringify(clean);
    if (Buffer.byteLength(json, 'utf8') > MAX_PROFILE_BYTES) {
      return reply.code(413).send({ error: 'perfil muito grande' });
    }
    fastify.db
      .prepare(`INSERT INTO user_profile (id, payload, updated_at) VALUES (1, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(id) DO UPDATE SET payload = excluded.payload, updated_at = CURRENT_TIMESTAMP`)
      .run(json);
    return clean;
  });

  // ── GET /api/user/avatar — serve a foto (publico-ish; precisa de auth) ──
  fastify.get('/api/user/avatar', async (req, reply) => {
    const cur = currentAvatarPath();
    if (!cur) return reply.code(404).send({ error: 'sem avatar' });
    reply.header('Content-Type', cur.mime);
    reply.header('Cache-Control', 'private, max-age=60');
    return reply.send(fs.createReadStream(cur.file));
  });

  // ── POST /api/user/avatar — upload base64 ────────────────────────
  // Body: { data: "<base64>", mime: "image/jpeg" | "image/png" }
  fastify.post('/api/user/avatar', {
    bodyLimit: 5 * 1024 * 1024,
    config: { rateLimit: { max: 10, timeWindow: '1 minute' } },
  }, async (req, reply) => {
    const { data, mime } = req.body || {};
    if (!data || typeof data !== 'string') return reply.code(400).send({ error: 'data ausente' });
    if (mime !== 'image/jpeg' && mime !== 'image/png') {
      return reply.code(400).send({ error: 'mime invalido (use jpeg ou png)' });
    }
    let buf;
    try { buf = Buffer.from(data, 'base64'); }
    catch { return reply.code(400).send({ error: 'base64 invalido' }); }
    if (!buf.length) return reply.code(400).send({ error: 'arquivo vazio' });
    if (buf.length > MAX_BYTES) {
      return reply.code(413).send({ error: `arquivo maior que 3MB (${buf.length} bytes)` });
    }
    // Valida cabecalho e dimensoes (evita decompression bomb)
    const dims = mime === 'image/png' ? pngDims(buf) : jpegDims(buf);
    if (!dims) return reply.code(400).send({ error: 'cabecalho de imagem invalido' });
    const MAX_DIM = 4096;
    if (dims.w <= 0 || dims.h <= 0 || dims.w > MAX_DIM || dims.h > MAX_DIM) {
      return reply.code(400).send({ error: `dimensoes invalidas (${dims.w}x${dims.h}, max ${MAX_DIM}x${MAX_DIM})` });
    }
    clearAvatars();
    const dest = mime === 'image/png' ? AVATAR_PNG : AVATAR_JPG;
    fs.writeFileSync(dest, buf);
    const updatedAt = new Date().toISOString();
    return { ok: true, mime, bytes: buf.length, updatedAt };
  });

  // ── DELETE /api/user/avatar ──────────────────────────────────────
  fastify.delete('/api/user/avatar', async () => {
    clearAvatars();
    return { ok: true };
  });
}

module.exports = routes;
