/* ═══════════════════════════════════════════════════════════════════════
   VELOCE — Backend Fastify

   `buildApp()` monta a instância Fastify (plugins + rotas + db) SEM escutar
   porta nem subir o scheduler — é o que os testes de integração usam via
   `app.inject()` contra um DB_PATH temporário. O servidor real (listen +
   scheduler + handlers de sinal) só sobe quando este arquivo é o entrypoint
   (`require.main === module`).
═══════════════════════════════════════════════════════════════════════ */
const config = require('./config');
const net = require('net');
const path = require('path');
const fs   = require('fs');
const { requireAuth } = require('./middleware/auth');

// Health check ampliado (Fase 13.3.1) — helpers puros, sem a instância.
const HEALTH_DATA_DIR    = path.resolve(__dirname, '..', 'data');
const HEALTH_DB_FILE     = path.join(HEALTH_DATA_DIR, 'training.db');
const HEALTH_BACKUPS_DIR = path.join(HEALTH_DATA_DIR, 'backups');

function _safeStat(p) {
  try { return fs.statSync(p); } catch { return null; }
}
function _dirSize(dir) {
  try {
    let total = 0;
    const stack = [dir];
    while (stack.length) {
      const cur = stack.pop();
      const entries = fs.readdirSync(cur, { withFileTypes: true });
      for (const e of entries) {
        const full = path.join(cur, e.name);
        if (e.isDirectory()) stack.push(full);
        else { const st = _safeStat(full); if (st) total += st.size; }
      }
    }
    return total;
  } catch { return null; }
}
function _diskFree(dir) {
  // statvfs não está exposto direto no Node; usa df -k para o filesystem do dir.
  // execFileSync (sem shell) + timeout previne /api/health de travar quando
  // FS está bloqueado (BUG-020) e evita qualquer risco de injeção.
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync('df', ['-k', '--output=avail', dir], {
      encoding: 'utf8',
      timeout: 1000,
    });
    const lines = out.trim().split('\n');
    const kb = parseInt(lines[lines.length - 1].trim(), 10);
    return isNaN(kb) ? null : kb * 1024;
  } catch { return null; }
}

function buildApp(opts = {}) {
  const fastify = require('fastify')({
    logger: opts.logger !== undefined ? opts.logger : { level: 'info' },
    // UM hop de proxy: o nginx local. Com `true`, o Fastify confiava na cadeia
    // inteira e tirava o req.ip da PRIMEIRA entrada de X-Forwarded-For — que o
    // nginx ANEXA ao valor mandado pelo cliente ($proxy_add_x_forwarded_for).
    // Dava para rotacionar o header e cair num bucket novo do rate-limit a cada
    // tentativa de login (BUG-058).
    // Precisa ser a CONTAGEM, nao uma lista de IPs confiaveis: como o nginx roda
    // no mesmo host, ele anexa 127.0.0.1: se o loopback estivesse na lista, o
    // proxy-addr seguiria andando na cadeia e chegaria ao valor forjado
    // (verificado na pratica). Com `1` ele para no primeiro hop, que e' o
    // endereco que o nginx realmente enxergou — fora do controle do cliente.
    trustProxy: 1,
    bodyLimit: 524288,  // 512 KB — avatar usa bodyLimit próprio de 5MB
  });

  // Cookies (httpOnly de sessao)
  fastify.register(require('@fastify/cookie'), {
    secret: config.JWT_SECRET, // assinatura opcional, nao usada (JWT ja assina)
  });

  // CORS — restrito as origens conhecidas (hardening). Same-origin (nginx) nem
  // precisa dos headers; requisicoes de outras origens sao recusadas.
  fastify.register(require('@fastify/cors'), {
    origin: config.ALLOWED_ORIGINS,
    credentials: true,
  });

  // Rate-limit — registrado como opt-in (global:false). Só rotas que declaram
  // `config.rateLimit` sao limitadas, para nao estrangular a API do app
  // single-user.
  //
  // ⚠️ keyGenerator — o conserto do #243 A2, e ele tem um pre-requisito.
  //
  // Com o default (`req.ip`) o balde era UNICO PARA O MUNDO: o nginx roda num
  // host e o tunnel noutro, entao `trustProxy: 1` (ver o comentario acima)
  // resolve sempre no endereco do proxy. Medido: dois IPs diferentes somavam
  // 5 tentativas e ambos tomavam 429. Qualquer pessoa, de qualquer lugar,
  // mantinha o login em 429 com 5 POSTs por minuto — lockout de custo zero.
  //
  // `CF-Connecting-IP` e' posto pela Cloudflare e ela RECUSA (403) requisicao
  // em que o cliente manda o header — verificado na borda. Isso o torna
  // confiavel, MAS SO ENQUANTO o nginx aceitar conexao apenas do host do
  // tunnel: alcancado o nginx por fora da Cloudflare, o header volta a ser
  // forjavel e o BUG-058 reabre por outra porta. O `allow`/`deny` na config do
  // nginx faz parte DESTA correcao, nao e' detalhe de operacao.
  //
  // Sem o header (smoke em localhost, dev) cai no `req.ip` de sempre.
  fastify.register(require('@fastify/rate-limit'), {
    global: false,
    keyGenerator: (req) => {
      const h = req.headers['cf-connecting-ip'];
      // Uma unica string, e um IP de verdade: array (header repetido) ou lista
      // separada por virgula sao sinal de manipulacao e caem no fallback.
      if (typeof h === 'string' && net.isIP(h.trim())) return h.trim();
      return req.ip;
    },
  });

  // DB — abre/cria training.db e expoe em fastify.db
  const db = require('./db/init');
  fastify.decorate('db', db);

  /* Traz a falha da Personal API do banco para a memória (#349). Sem isto, o
     primeiro sync depois de cada deploy gravava NULL por cima do diagnóstico,
     porque o Map de falhas nasce vazio — e o comentário da rota de status
     prometia exatamente o contrário. */
  try {
    const hidratada = require('./services/garmin').hidratarFalhasPersonal(db);
    if (hidratada) {
      fastify.log.warn(hidratada, '[garmin] falha da Personal API recuperada do banco no boot');
    }
  } catch (err) {
    fastify.log.warn({ err }, '[garmin] não foi possível hidratar a falha da Personal API');
  }

  // Rotas
  fastify.register(require('./routes/auth'));
  fastify.register(require('./routes/profile'));
  fastify.register(require('./routes/weights'));
  fastify.register(require('./routes/rides'));
  fastify.register(require('./routes/training-log'));
  fastify.register(require('./routes/gpx-routes'));
  fastify.register(require('./routes/strava'));
  fastify.register(require('./routes/garmin'));
  fastify.register(require('./routes/activities'));
  fastify.register(require('./routes/bikes'));
  fastify.register(require('./routes/component-types'));
  fastify.register(require('./routes/weather'));
  fastify.register(require('./routes/push'));
  fastify.register(require('./routes/calendar'));
  fastify.register(require('./routes/backup'));
  fastify.register(require('./routes/performance-analysis'));
  fastify.register(require('./routes/weekly-training-plan'));
  fastify.register(require('./routes/report'));

  const _safeCount = (sql) => {
    try { return fastify.db.prepare(sql).get().c; } catch { return null; }
  };

  fastify.get('/api/health', { preHandler: requireAuth }, async () => {
    const version = require('./package.json').version;
    const dbStat = _safeStat(HEALTH_DB_FILE);

    // Contagens das tabelas principais
    const counts = {
      weights:        _safeCount('SELECT COUNT(*) AS c FROM weights'),
      rides:          _safeCount('SELECT COUNT(*) AS c FROM rides'),
      trainingLog:    _safeCount('SELECT COUNT(*) AS c FROM training_log'),
      routes:         _safeCount('SELECT COUNT(*) AS c FROM routes'),
      bikes:          _safeCount('SELECT COUNT(*) AS c FROM bikes'),
      stravaActs:     _safeCount('SELECT COUNT(*) AS c FROM strava_activities'),
      garminActs:     _safeCount('SELECT COUNT(*) AS c FROM garmin_activities'),
    };

    // Último sync Garmin/Strava (lê meta tables, tolera ausência)
    let lastGarminSync = null, lastStravaSync = null;
    try {
      const r = fastify.db.prepare('SELECT last_sync AS m FROM garmin_sync_meta WHERE id=1').get();
      lastGarminSync = r?.m || null;
    } catch {}
    try {
      const r = fastify.db.prepare('SELECT last_sync AS m FROM strava_sync_meta WHERE id=1').get();
      lastStravaSync = r?.m || null;
    } catch {}

    // Último snapshot
    let lastBackup = null;
    try {
      if (fs.existsSync(HEALTH_BACKUPS_DIR)) {
        const files = fs.readdirSync(HEALTH_BACKUPS_DIR)
          .filter(n => /^(?:veloce|treino-bike)-data-.+\.zip$/.test(n))
          .map(n => ({ name: n, mtime: fs.statSync(path.join(HEALTH_BACKUPS_DIR, n)).mtime }))
          .sort((a, b) => b.mtime - a.mtime);
        if (files.length) {
          const f = files[0];
          const ageDays = Math.floor((Date.now() - f.mtime.getTime()) / 86400000);
          lastBackup = { name: f.name, mtime: f.mtime.toISOString(), ageDays, count: files.length };
        }
      }
    } catch {}

    return {
      ok: true,
      version,
      db: {
        size: dbStat ? dbStat.size : null,
        mtime: dbStat ? dbStat.mtime.toISOString() : null,
      },
      counts,
      sync: {
        garminLast: lastGarminSync,
        stravaLast: lastStravaSync,
      },
      backup: lastBackup,
      disk: {
        dataDirSize: _dirSize(HEALTH_DATA_DIR),
        freeBytes: _diskFree(HEALTH_DATA_DIR),
      },
    };
  });

  // 404 generico para /api/*
  /* Handler global de erro (#368). O Fastify 5 serializa `message: error.message`
     TAMBÉM em 500 — medido: `POST /api/auth/login` com `{"user":"x","pass":123}`
     respondia 500 com "data and hash must be strings", numa rota PÚBLICA.
     Outros casos confirmados: JPEG truncado em `profile.js` (RangeError) e
     `report: asset ausente /home/prod/...`, que vaza caminho absoluto.

     A regra: ≥ 500 é falha NOSSA — loga inteiro (com stack) e responde uma frase
     genérica. Abaixo de 500 é resposta de contrato (400, 401, 404, 409, 413,
     429), e aí a mensagem é informação legítima para o cliente, então passa.

     ⚠️ `reply.sent` não existe no Fastify 5; o guard é `reply.raw.headersSent`,
     para não tentar responder duas vezes num erro ocorrido durante o stream de
     um arquivo (o `data-zip` manda o ZIP como stream). */
  fastify.setErrorHandler((err, req, reply) => {
    const status = err.statusCode || 500;
    if (status >= 500) {
      req.log.error({ err, url: req.url, method: req.method }, 'erro nao tratado');
      if (reply.raw.headersSent) return;
      return reply.code(status).send({ error: 'Erro interno' });
    }
    if (reply.raw.headersSent) return;
    return reply.code(status).send({ error: err.message || 'Requisicao invalida' });
  });

  fastify.setNotFoundHandler((req, reply) => {
    if (req.url.startsWith('/api/')) {
      reply.code(404).send({ error: 'Rota nao encontrada' });
    } else {
      reply.code(404).send({ error: 'Not found' });
    }
  });

  return fastify;
}

// Entrypoint real: só escuta porta e sobe o scheduler quando este arquivo é
// executado diretamente (node server/index.js), não quando é importado nos
// testes de integração.
if (require.main === module) {
  const app = buildApp();
  const scheduler = require('./scheduler');

  const start = async () => {
    try {
      await app.listen({ port: config.PORT, host: config.HOST });
      app.log.info(`Veloce API rodando em http://${config.HOST}:${config.PORT}`);
      scheduler.setup(app.db, app.log);
    } catch (err) {
      app.log.error(err);
      process.exit(1);
    }
  };

  start();

  // Shutdown limpo (fecha também o Chromium do Playwright, se estiver aberto)
  const reportRender = require('./services/report-render');
  const shutdown = (sig) => {
    app.log.info(`${sig} recebido`);
    reportRender.close().finally(() => app.close().then(() => process.exit(0)));
  };
  process.on('SIGINT',  () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = { buildApp };
