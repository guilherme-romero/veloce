/* ═══════════════════════════════════════════════════════════════════════
   JOB-META — estado durável de job em background (#351, #353)

   Por que existe: os jobs do scheduler guardavam dedup e saúde em `Set` de
   memória, e o projeto já aprendeu três vezes o que isso custa:
     • #194 — carimbo cego, que dizia "rodou" quando nada chegou;
     • #228 — carimbo antes do sucesso, que impedia a retentativa;
     • #351 — `_relatorioEnviado` zerado no restart (PNG duplicado) ou marcado
       antes do envio (mês inteiro sem relatório, só um log.error).

   A regra aqui é uma só: `ultimo_ok` é carimbado SOMENTE em sucesso. Quem
   pergunta "esse job funcionou?" lê o banco, não a memória de um processo que
   pode ter subido há dois minutos.
═══════════════════════════════════════════════════════════════════════ */
'use strict';

/** Carimba sucesso. `marca` é opcional (ex.: "2026-12" para o relatório mensal). */
function marcarOk(db, job, marca = null) {
  try {
    db.prepare(`INSERT INTO job_meta (job, ultimo_ok, ultimo_erro, erro_em, erro_desde)
                VALUES (?, ?, NULL, NULL, NULL)
                ON CONFLICT(job) DO UPDATE SET
                  ultimo_ok = excluded.ultimo_ok,
                  -- Sucesso ENCERRA a sequência de falhas: sem isto, o
                  -- "desde quando" de um problema já resolvido ficaria para
                  -- sempre na tela.
                  ultimo_erro = NULL, erro_em = NULL, erro_desde = NULL`)
      .run(job, marca || new Date().toISOString());
    return true;
  } catch (_) { return false; }   // meta é diagnóstico: nunca derruba o job
}

/** Registra falha preservando `erro_desde` (a PRIMEIRA da sequência). */
function marcarErro(db, job, mensagem) {
  const agora = new Date().toISOString();
  try {
    db.prepare(`INSERT INTO job_meta (job, ultimo_erro, erro_em, erro_desde)
                VALUES (?, ?, ?, ?)
                ON CONFLICT(job) DO UPDATE SET
                  ultimo_erro = excluded.ultimo_erro,
                  erro_em     = excluded.erro_em,
                  -- COALESCE no valor EXISTENTE: a primeira falha é a que
                  -- responde "desde quando", e cada ciclo novo não pode
                  -- reiniciá-la (é o defeito que a #163 documentou).
                  erro_desde  = COALESCE(job_meta.erro_desde, excluded.erro_desde)`)
      .run(job, String(mensagem || '').slice(0, 500), agora, agora);
    return true;
  } catch (_) { return false; }
}

function ler(db, job) {
  try { return db.prepare('SELECT * FROM job_meta WHERE job = ?').get(job) || null; }
  catch (_) { return null; }
}

function lerTodos(db) {
  try { return db.prepare('SELECT * FROM job_meta ORDER BY job').all(); }
  catch (_) { return []; }
}

/** `true` se o job já teve sucesso com esta marca (dedup persistente). */
function jaFez(db, job, marca) {
  const r = ler(db, job);
  return !!(r && r.ultimo_ok === marca);
}

module.exports = { marcarOk, marcarErro, ler, lerTodos, jaFez };
