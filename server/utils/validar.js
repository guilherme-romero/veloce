/* ═══════════════════════════════════════════════════════════════════════
   VALIDAR — forma e faixa do que chega pela borda HTTP (#366, #367, #368)

   Por que existe: a regex de data ISO estava copiada em QUATRO lugares
   (`weights.js:11`, `profile.js:14`, `weather.js:288` e o `activate` do
   `bikes.js`), e as rotas que NÃO a copiaram aceitavam `String(body.data)
   .slice(0,10)` — então `"banana"` virava `data` de log de manutenção e
   `data_install` de componente. É a mesma classe da #151 (data local) e da #348
   (FC máxima): regra copiada diverge, e a cópia que falta é a que erra.

   ⚠️ Regex não basta para data. `"9999-99"` e `"0000-00"` passam em
   `/^\d{4}-\d{2}-\d{2}$/` — a #367 cita os dois. Aqui a data é reconstruída e
   comparada de volta, então 31/02 e mês 13 caem.

   Convenção: cada função devolve o valor NORMALIZADO ou `null`. Quem chama
   decide o status (400 na maioria), porque só o chamador sabe se o campo é
   obrigatório.
═══════════════════════════════════════════════════════════════════════ */
'use strict';

const RE_DATA = /^(\d{4})-(\d{2})-(\d{2})$/;
const RE_MES  = /^(\d{4})-(\d{2})$/;

/** `YYYY-MM-DD` que EXISTE no calendário. Devolve a string ou null. */
function dataISO(v) {
  if (typeof v !== 'string') return null;
  const m = RE_DATA.exec(v);
  if (!m) return null;
  const [, a, mes, dia] = m.map(Number);
  // Reconstrói e compara: pega 2026-02-31 e 2026-13-01, que a regex aceita.
  const d = new Date(Date.UTC(a, mes - 1, dia));
  if (d.getUTCFullYear() !== a || d.getUTCMonth() !== mes - 1 || d.getUTCDate() !== dia) return null;
  // Faixa de sanidade: fora disto é dedo escorregado ou sonda, não dado.
  if (a < 1900 || a > 2200) return null;
  return v;
}

/** `YYYY-MM` com mês de 01 a 12 (o `"9999-99"` da #367 cai aqui). */
function mesISO(v) {
  if (typeof v !== 'string') return null;
  const m = RE_MES.exec(v);
  if (!m) return null;
  const [, a, mes] = m.map(Number);
  if (mes < 1 || mes > 12 || a < 1900 || a > 2200) return null;
  return v;
}

/** String com teto de tamanho. Vazia depois do trim devolve null. */
function texto(v, max = 200) {
  if (typeof v !== 'string') return null;
  const t = v.trim();
  if (!t || t.length > max) return null;
  return t;
}

/** Número finito dentro da faixa, inclusive. Aceita string numérica. */
function numeroEntre(v, min, max) {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n) || n < min || n > max) return null;
  return n;
}

/** Inteiro dentro da faixa. `"3.7"` cai — não é inteiro. */
function inteiroEntre(v, min, max) {
  const n = numeroEntre(v, min, max);
  if (n === null || !Number.isInteger(n)) return null;
  return n;
}

/** Valor que pertence a um conjunto fechado. */
function umDe(v, permitidos) {
  return permitidos.includes(v) ? v : null;
}

/** Lista de valores de um conjunto fechado, sem repetição e com teto. */
function listaDe(v, permitidos, maxItens = 10) {
  if (!Array.isArray(v) || v.length === 0 || v.length > maxItens) return null;
  const out = [];
  for (const item of v) {
    if (!permitidos.includes(item)) return null;
    if (!out.includes(item)) out.push(item);
  }
  return out;
}

/* Distingue "já existe" de "o banco está em apuros" (#368).
   O padrão `catch (e) { return reply.code(409) }` aparecia em cinco rotas e
   engolia TUDO: `SQLITE_FULL`, `SQLITE_READONLY`, `SQLITE_BUSY` e TypeError de
   bind viravam "bike já existe" — falha nossa mascarada de falha do cliente,
   e o diagnóstico perdido junto. */
function ehConflitoDeChave(e) {
  const code = e && e.code;
  return code === 'SQLITE_CONSTRAINT_PRIMARYKEY'
      || code === 'SQLITE_CONSTRAINT_UNIQUE';
}

module.exports = {
  dataISO, mesISO, texto, numeroEntre, inteiroEntre, umDe, listaDe,
  ehConflitoDeChave,
};
