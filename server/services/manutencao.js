/* ═══════════════════════════════════════════════════════════════════════
   MANUTENÇÃO — o primeiro expurgo periódico do projeto

   Até aqui toda poda do projeto era *inline*, dentro do INSERT que a causa:
   `podarHistorico` dos planos semanais (services/weekly-training-plan.js:300),
   o DELETE de `weekly_plan_tentativas` (:535), o teto de 200 do cache de clima
   (routes/weather.js:150). Isso funciona bem e continua valendo — mas nenhuma
   dessas podas alcança ARQUIVO EM DISCO, e nenhuma dá `VACUUM`.

   O que a medição em produção (2026-12-08) mostrou:

     data/garmin_cache/cache.sqlite3   46,0 MB — 4.703 de 4.708 entradas
                                       EXPIRADAS (99,9%), nunca podadas
     data/backups/pre-restore-*.db      1,9 MB — 2 arquivos de 31/08 que
                                       ninguém nunca apagou
     data/training.db                   1,74 MB — o banco do app é o MENOR
                                       item relevante de data/

   Ou seja: o problema nunca foi o banco. Era um cache de terceiro 27× maior
   que ele, e um arquivo de rollback sem dono.

   ⚠️ O QUE ESTE JOB DELIBERADAMENTE NÃO FAZ: pôr teto nas séries diárias de
   saúde da Garmin (`garmin_fitness_scores`, `garmin_daily_health`,
   `garmin_training_readiness`, `garmin_training_status`). Elas crescem ~365
   linhas/ano cada, a ~200 B por linha — dezenas de KB ao ano — e são
   exatamente o histórico que torna CTL/ATL/TSB e a análise de tendência
   possíveis. Apagar histórico de saúde para economizar kilobyte é a
   "limpeza" que só se revela burra no dia em que se quer comparar com dois
   anos atrás. Se algum dia virar problema, o teto tem de ser uma decisão
   consciente, não um efeito colateral deste arquivo.

   ⚠️ E NÃO varre `data/` inteiro fechando permissão. `data/pistas/*.png` é
   PÚBLICO de propósito (o guia de terreno em js/ferramentas.js:5-14 consome
   as 10 imagens, e o nginx as serve direto). Um `chmod 600` recursivo aqui
   quebraria a Ferramentas. O alvo é só `data/backups/`, que é segredo por
   natureza: cada ZIP carrega o `training.db` inteiro.

   Contrato: NENHUM passo derruba o scheduler, e um passo que falha não
   impede os outros. Cada um devolve números, e o job loga o consolidado —
   expurgo que falha calado é o #194 outra vez.
═══════════════════════════════════════════════════════════════════════ */
const fsReal = require('fs');
const path = require('path');
const config = require('../config');
const { diaLocalKey } = require('../utils/datas');

// Mantém 2 cópias pré-restore: zero deixaria sem rede quem fez um restore
// que "passou" mas trouxe o banco errado, e é justamente nessa hora que o
// arquivo serve. O teto existe porque hoje não há nenhum.
const RETENCAO_PRE_RESTORE = 2;

// `push_sent` só serve para não notificar duas vezes no mesmo dia. Uma semana
// já bastaria; 30 dias é folga para investigar "porque não recebi o push de
// terça". É a única tabela append-only do banco sem poda nenhuma.
const PUSH_SENT_DIAS = 30;

/* Retencao do soft delete da #248. 90 dias e o numero da propria issue, e a
   razao e' simples: a exclusao vem de fora (alguem mexeu no Google), entao a
   janela tem de cobrir "voltei de viagem e percebi". Depois disso a linha vai
   embora de verdade -- soft delete sem expurgo e so crescimento com outro
   nome. */
const RIDES_EXCLUIDOS_DIAS = 90;

const MODO_SEGREDO = 0o600;
// Produzido por routes/backup.js:283. O `pruneSnapshots()` de lá NÃO o vê: o
// filtro da listagem (backup.js:27) casa só `*-data-*.zip`. Não é decisão, é
// omissão — daí a poda morar aqui.
const RE_PRE_RESTORE = /^pre-restore-.+\.db$/;

/* Diretórios de rollback de avatar, criados pelo restore desde a v2.12.97
   (#344): o swap RENOMEIA `data/avatars` para `avatars.rollback-<ts>` em vez de
   apagar, para que a falha seja reversível. Funciona — mas nada os removia
   depois, e cada um é uma cópia integral do diretório de avatares. Dívida criada
   pela própria correção, e esta é a poda que faltava.
   Retenção 1 porque o único uso é desfazer o restore que ACABOU de falhar; o
   anterior não serve para nada. */
const RE_AVATARS_ROLLBACK = /^avatars\.rollback-.+$/;
const RETENCAO_AVATARS_ROLLBACK = 1;

/* Linha de fila do Calendar que morreu (esgotou MAX_TENTATIVAS). O
   `calendar-outbox.js` só faz DELETE no SUCESSO, então `status='morto'` fica
   para sempre. Crescimento lento e quase limitado (a PK é `ride_id`), mas sem
   teto em princípio — e a tabela está VAZIA em produção hoje, então isto é
   prevenção, não limpeza. 30 dias dá tempo de sobra para alguém investigar a
   causa da morte antes de o registro sumir. */
const CALENDAR_OUTBOX_MORTO_DIAS = 30;
const RE_SNAPSHOT = /^(?:veloce|treino-bike)-data-.+\.zip$/;

/** Soma dias a uma data local 'YYYY-MM-DD' sem passar por UTC (BUG-#88). */
function diasAtras(n, hoje = new Date()) {
  const d = new Date(hoje.getTime());
  d.setDate(d.getDate() - n);
  return diaLocalKey(d);
}

/** Soma do .db + -wal + -shm: é isso que ocupa disco de fato. */
function tamanhoTotal(arquivo, fs = fsReal) {
  let t = 0;
  for (const suf of ['', '-wal']) {
    try { t += fs.statSync(arquivo + suf).size; } catch (_) { /* pode não existir */ }
  }
  return t;
}

/**
 * Apaga marcas de push mais velhas que PUSH_SENT_DIAS.
 *
 * O corte é calculado em JS com `diaLocalKey`, NÃO com `date('now','-30 day')`
 * do SQLite: aquele resolve em UTC e, perto da meia-noite, cortaria o dia
 * errado — a proibição do BUG-#88.
 */
function podarPushSent(db, hoje = new Date()) {
  const corte = diasAtras(PUSH_SENT_DIAS, hoje);
  try {
    const info = db.prepare('DELETE FROM push_sent WHERE dia < ?').run(corte);
    return { removidas: info.changes, corte };
  } catch (err) {
    return { erro: String(err && err.message || err), removidas: 0, corte };
  }
}

/**
 * Expurga de `rides_excluidos` o que passou de RIDES_EXCLUIDOS_DIAS (#248).
 *
 * Mesmo corte em JS do `podarPushSent`, pelo mesmo motivo (BUG-#88) — mas
 * aqui comparando ISO completo com ISO completo: `excluido_em` é o instante
 * UTC da exclusão, não um dia local, então o corte vira o início do dia-limite
 * em ISO. Um dia de folga a mais nunca apagou nada cedo demais.
 */
function podarExcluidos(db, hoje = new Date()) {
  const corte = `${diasAtras(RIDES_EXCLUIDOS_DIAS, hoje)}T00:00:00.000Z`;
  try {
    const info = db.prepare('DELETE FROM rides_excluidos WHERE excluido_em < ?').run(corte);
    return { removidos: info.changes, corte };
  } catch (err) {
    // Banco anterior à #248 não tem a tabela — não é falha do ciclo.
    return { erro: String(err && err.message || err), removidos: 0, corte };
  }
}

/**
 * Expurga da fila do Calendar o que morreu há mais de CALENDAR_OUTBOX_MORTO_DIAS.
 *
 * Mesmo molde do `podarPushSent`. `updated_at` é ISO completo (o instante em que
 * a linha foi marcada), então o corte é o início do dia-limite em ISO — igual ao
 * `podarExcluidos`, e pelo mesmo motivo (BUG-#88).
 */
function podarOutboxMorto(db, hoje = new Date()) {
  const corte = `${diasAtras(CALENDAR_OUTBOX_MORTO_DIAS, hoje)}T00:00:00.000Z`;
  try {
    const info = db.prepare("DELETE FROM calendar_outbox WHERE status = 'morto' AND updated_at < ?").run(corte);
    return { removidas: info.changes, corte };
  } catch (err) {
    // Banco anterior ao Calendar não tem a tabela — não é falha do ciclo.
    return { erro: String(err && err.message || err), removidas: 0, corte };
  }
}

/** Mantém só os RETENCAO_AVATARS_ROLLBACK diretórios de rollback mais recentes. */
function podarAvatarsRollback({ dir, fs = fsReal } = {}) {
  const alvo = dir || config.DATA_DIR;
  try {
    const nomes = fs.readdirSync(alvo)
      .filter((n) => RE_AVATARS_ROLLBACK.test(n))
      // O nome carrega o timestamp (backup.js), então ordem lexicográfica
      // decrescente = mais novo primeiro — mesma regra do pre-restore.
      .sort((a, b) => b.localeCompare(a));
    const sobrando = nomes.slice(RETENCAO_AVATARS_ROLLBACK);
    const apagados = [];
    for (const nome of sobrando) {
      try {
        fs.rmSync(path.join(alvo, nome), { recursive: true, force: true });
        apagados.push(nome);
      } catch (_) { /* um diretório preso não impede os outros */ }
    }
    return { apagados, mantidos: nomes.length - apagados.length };
  } catch (err) {
    return { erro: String(err && err.message || err), apagados: [], mantidos: 0 };
  }
}

/** Mantém só as RETENCAO_PRE_RESTORE cópias mais recentes. */
function podarPreRestore({ dir, fs = fsReal } = {}) {
  const alvo = dir || path.join(config.DATA_DIR, 'backups');
  try {
    const arquivos = fs.readdirSync(alvo)
      .filter(n => RE_PRE_RESTORE.test(n))
      // O nome carrega o timestamp ISO (backup.js:282), então ordem
      // lexicográfica decrescente = mais novo primeiro. Não depende de mtime,
      // que um `cp` desatento embaralharia.
      .sort((a, b) => b.localeCompare(a));
    const sobrando = arquivos.slice(RETENCAO_PRE_RESTORE);
    const apagados = [];
    let bytes = 0;
    for (const nome of sobrando) {
      const p = path.join(alvo, nome);
      try {
        bytes += fs.statSync(p).size;
        fs.unlinkSync(p);
        apagados.push(nome);
      } catch (_) { /* um arquivo preso não impede os outros */ }
    }
    return { apagados, bytes, mantidos: arquivos.length - apagados.length };
  } catch (err) {
    return { erro: String(err && err.message || err), apagados: [], bytes: 0, mantidos: 0 };
  }
}

/**
 * Fecha a permissão de tudo em data/backups/.
 *
 * Achado de 2026-12-08: os 8 snapshots e um `pre-restore` estavam **644**
 * dentro de um diretório que o nginx servia — e cada ZIP contém o
 * `training.db` inteiro. Pior que a chave do Google Calendar exposta no dia
 * anterior, porque o nome NÃO era aleatório: o prefixo `veloce-data-` e o
 * diretório estão em routes/backup.js:19,27, **e o repositório é público**.
 * Com snapshot semanal de domingo, a URL era efetivamente publicada.
 *
 * O `deny ^~ /data` do nginx fechou a porta; isto é a segunda barreira, a que
 * sobrevive a alguém mexer na config de borda — mesma lógica do fail-closed
 * da chave em services/google-calendar.js.
 */
function fecharPermissoes({ dir, fs = fsReal } = {}) {
  const alvo = dir || path.join(config.DATA_DIR, 'backups');
  try {
    const nomes = fs.readdirSync(alvo).filter(n => RE_PRE_RESTORE.test(n) || RE_SNAPSHOT.test(n));
    const corrigidos = [];
    for (const nome of nomes) {
      const p = path.join(alvo, nome);
      try {
        const modo = fs.statSync(p).mode & 0o777;
        // Qualquer bit para grupo ou outros é frouxo demais para um arquivo
        // que carrega o banco inteiro.
        if ((modo & 0o077) !== 0) {
          fs.chmodSync(p, MODO_SEGREDO);
          corrigidos.push({ nome, de: modo.toString(8) });
        }
      } catch (_) { /* segue nos demais */ }
    }
    return { conferidos: nomes.length, corrigidos };
  } catch (err) {
    return { erro: String(err && err.message || err), conferidos: 0, corrigidos: [] };
  }
}

/**
 * VACUUM no training.db — não existia em lugar nenhum do projeto.
 *
 * Sem ele, o espaço liberado por qualquer poda (planos, atividades, pesagens)
 * fica como free pages dentro do arquivo e o `.db` nunca encolhe. O
 * `wal_checkpoint(TRUNCATE)` depois é o que faz o ganho aparecer no arquivo em
 * vez de ficar no -wal — mesmo motivo do checkpoint em db/init.js:127.
 */
function vacuumBanco(db, { dbPath, fs = fsReal } = {}) {
  const arquivo = dbPath || config.DB_PATH;
  const antes = tamanhoTotal(arquivo, fs);
  try {
    // VACUUM reescreve o banco e não roda dentro de transação. better-sqlite3
    // é síncrono: nada aqui atravessa um await.
    db.exec('VACUUM');
    try { db.pragma('wal_checkpoint(TRUNCATE)'); } catch (_) { /* não fatal */ }
    const depois = tamanhoTotal(arquivo, fs);
    return { antes, depois, liberados: antes - depois };
  } catch (err) {
    return { erro: String(err && err.message || err), antes, depois: antes, liberados: 0 };
  }
}

/**
 * Roda o ciclo completo. Cada passo é independente e nenhum lança.
 *
 * `deps.garmin` existe para o teste não spawnar Python: é o único passo que
 * sai do processo.
 */
/* Coleta os `{ erro }` que cada passo devolve (#352). `error` e não `warn`: um
   passo que não rodou não é aviso, é trabalho que o ciclo afirma ter feito e não
   fez. A chave é o nome do passo, para o log dizer QUAL falhou. */
function errosDosPassos(r) {
  return Object.entries(r)
    .filter(([, v]) => v && typeof v === 'object' && v.erro)
    .map(([passo, v]) => `${passo}: ${v.erro}`);
}

async function rodar(db, log, deps = {}) {
  const hoje = deps.hoje || new Date();
  const fs = deps.fs || fsReal;
  const dirBackups = deps.dirBackups || path.join(config.DATA_DIR, 'backups');
  const r = {};

  // Ordem importa só num ponto: fechar permissão ANTES de podar não adianta,
  // e podar antes de fechar deixa menos arquivo para conferir. Fica poda
  // primeiro, permissão depois.
  r.preRestore = podarPreRestore({ dir: dirBackups, fs });
  r.permissoes = fecharPermissoes({ dir: dirBackups, fs });
  r.avatarsRollback = podarAvatarsRollback({ dir: config.DATA_DIR, fs });
  r.pushSent = podarPushSent(db, hoje);
  r.excluidos = podarExcluidos(db, hoje);
  r.outboxMorto = podarOutboxMorto(db, hoje);

  // O cache do Garmin é outro processo (Python) e é o passo mais demorado.
  try {
    const garmin = deps.garmin || require('./garmin');
    r.garminCache = await garmin.podarCache();
  } catch (err) {
    r.garminCache = { erro: String(err && err.message || err) };
  }

  // VACUUM por último: depois das podas acima, para recolher o que elas
  // liberaram na mesma passada.
  r.vacuum = vacuumBanco(db, { dbPath: deps.dbPath, fs });

  const liberados = (r.vacuum.liberados || 0) + (r.preRestore.bytes || 0)
    + ((r.garminCache && r.garminCache.bytes_liberados) || 0);
  r.bytesLiberados = liberados;

  if (log && log.info) {
    log.info({
      bytesLiberados: liberados,
      mb: +(liberados / 1048576).toFixed(1),
      preRestore: r.preRestore.apagados.length,
      permissoesCorrigidas: r.permissoes.corrigidos.length,
      pushSent: r.pushSent.removidas,
      ridesExcluidos: r.excluidos.removidos,
      garminCacheRemovidas: (r.garminCache && r.garminCache.removidas) ?? null,
      vacuumLiberados: r.vacuum.liberados,
      // Contadores zerados por FALHA ficavam indistinguíveis de "nada a fazer"
      // (#352). `passosComErro` separa os dois no mesmo log.
      passosComErro: errosDosPassos(r).length,
    }, '[manutencao] ciclo concluido');
  }

  /* Nenhum `{ erro }` era lido (#352): `fecharPermissoes`, `podarPreRestore`,
     `vacuumBanco` e `podarCache` devolviam o erro no objeto de retorno e o log
     saía em `info` com contadores zerados. O cabeçalho deste arquivo diz
     "expurgo que falha calado é o #194 outra vez" — era literalmente o que
     acontecia.
     Pesa mais porque um dos passos é de SEGURANÇA: o `chmod 600` dos ZIPs, que
     carregam o banco inteiro. Falhar calado ali deixa o arquivo frouxo e o log
     dizendo "ciclo concluído". */
  const erros = errosDosPassos(r);
  if (log && log.error && erros.length) {
    log.error({ erros }, '[manutencao] PASSOS FALHARAM — o ciclo não fez tudo o que diz');
  }

  // Permissão frouxa encontrada é achado de segurança, não rotina: fala alto.
  if (log && log.warn && r.permissoes.corrigidos.length) {
    log.warn({ corrigidos: r.permissoes.corrigidos },
      '[manutencao] backups com permissao frouxa foram fechados');
  }
  r.erros = erros;
  return r;
}

module.exports = {
  rodar,
  podarPushSent, podarExcluidos, podarPreRestore, fecharPermissoes, vacuumBanco,
  podarOutboxMorto, podarAvatarsRollback, errosDosPassos,
  diasAtras, tamanhoTotal,
  RETENCAO_PRE_RESTORE, PUSH_SENT_DIAS, RIDES_EXCLUIDOS_DIAS, MODO_SEGREDO,
};
