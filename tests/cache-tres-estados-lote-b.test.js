'use strict';
/* Lote B — cache: dado, ausência e falha são TRÊS coisas (#356, #357, #371,
 * #372, #374, #376).
 *
 * Lendo as seis juntas aparece uma tese só: o cache não distinguia os três
 * estados. Ele guardava FALHA como se fosse dado (#356 — `Bikes.load` engolia o
 * erro e o `MShell.cached` guardava a lista vazia por 5 min; #372 — a chave do
 * Google cacheava o resultado negativo para sempre), NÃO guardava AUSÊNCIA
 * (#371 — polyline de atividade sem GPS era rebuscada a cada acesso), não
 * invalidava depois de mutação (#357, #374) e deixava resultado velho cobrir o
 * novo (#376).
 *
 * A regra que sai disso, e que os casos abaixo fixam:
 *   • dado      → cacheia;
 *   • ausência CONFIRMADA pela fonte → cacheia (é informação);
 *   • falha     → NÃO cacheia, e não vira estado vazio na tela;
 *   • mutação   → invalida;
 *   • resposta de render mais velha que a tela → descarta.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const { semComentarios } = require('./sem-comentarios.js');
const ler = (rel) => fs.readFileSync(path.join(RAIZ, rel), 'utf8');
const codigo = (rel) => semComentarios(ler(rel));

// ── #356 · falha não vira lista vazia cacheada ────────────────────────

test('Bikes.load propaga a falha em vez de produzir lista vazia', () => {
  const src = codigo('js/bikes.js');
  const fn = src.slice(src.indexOf('async function load()'), src.indexOf('function render()'));
  assert.ok(!/catch\s*\(e\)\s*\{[^}]*_bikes\s*=\s*\[\]/.test(fn),
    'o catch que engolia o erro e zerava a lista voltou (#356)');
  assert.match(fn, /return true;/, 'o wrapper precisa de um valor para cachear');
});

test('o wrapper mobile deixa a rejeição chegar ao MShell.cached', () => {
  /* `data-cache.js` só descarta a entrada quando a função REJEITA. Com o
     `async () => { await Bikes.load(); return true; }` antigo, a falha era
     engolida dentro do load e o wrapper resolvia — guardando o vazio. */
  const src = codigo('js/mobile/bikes-mobile.js');
  assert.match(src, /MShell\.cached\('bikes', MShell\.TTL_DADOS, \(\) => Bikes\.load\(\)\)/);
  assert.ok(!/async \(\) => \{ await Bikes\.load\(\); return true; \}/.test(src),
    'o wrapper que sempre resolve voltou');
});

// ── #371 · ausência confirmada É informação ──────────────────────────

test('polyline ausente é cacheada como sentinela, nos dois call sites', () => {
  const src = codigo('server/routes/garmin.js');
  // Unitária: grava sempre, com `|| ''`.
  assert.match(src, /UPDATE garmin_activities SET polyline = \? WHERE id_garmin = \?'\)\s*\n\s*\.run\(polyline \|\| '', id\)/);
  // Lote: idem.
  assert.match(src, /updPoly\.run\(p \|\| '', id\)/);
  // E a leitura trata `''` como "já sei que não tem".
  assert.match(src, /row\.polyline != null/);
  assert.match(src, /polyline == null/, 'o faltaPoly tem de usar == null, não truthiness');
});

test('a sentinela sobrevive à leitura do lote — o `||` a destruía', () => {
  /* `let polyline = row.polyline || null` convertia `''` em `null` e o lote
     voltava a perguntar à Garmin a cada acesso, anulando a correção uma linha
     depois de ela ser escrita. */
  const src = codigo('server/routes/garmin.js');
  assert.match(src, /let polyline = row\.polyline \?\? null;/);
  assert.ok(!/let polyline = row\.polyline \|\| null;/.test(src));
});

test('falha de busca NÃO é cacheada como ausência', () => {
  /* A distinção da #299: `error: 'fetch_failed'` significa "não consegui
     perguntar", e cachear isso apagaria o mapa de uma atividade que TEM rota. */
  const src = codigo('server/routes/garmin.js');
  const lote = src.slice(src.indexOf('faltaPoly ? garmin.getActivityPolyline'), src.indexOf('faltaZonas ?'));
  // Desde a #362 o erro é classificado: `busy` quando a FILA estava ocupada
  // (a Garmin nem foi consultada), `fetch_failed` quando a busca falhou mesmo.
  assert.match(lote, /'busy' : 'fetch_failed'/);
  assert.ok(!/catch[^}]*updPoly\.run/.test(lote), 'o catch não pode gravar sentinela');
});

// ── #372 · negativo com TTL, positivo para sempre ────────────────────

test('a chave do Google religa sozinha depois do conserto', () => {
  const src = codigo('server/services/google-calendar.js');
  assert.match(src, /TTL_NEGATIVO_MS/);
  assert.match(src, /if \(_chave\) return _chave;/, 'o positivo continua valendo para sempre');
  assert.ok(!/if \(_chaveLida\) return _chave;\s*$/m.test(src),
    'o cache eterno do negativo voltou — o conserto do chmod só pegaria no restart');
});

test('a mensagem de erro diz que o conserto pega sozinho', () => {
  /* Antes ela orientava "Corrija com: chmod 600" sem dizer que era preciso
     reiniciar — mandava fazer algo que não resolvia. */
  const src = ler('server/services/google-calendar.js');
  assert.match(src, /volta sozinha em ate 60s/);
});

// ── #357 e #374 · mutação invalida ───────────────────────────────────

test('excluir atividade na Home invalida o cache de seção', () => {
  const src = codigo('js/home.js');
  const bloco = src.slice(src.indexOf("Api.del(`/activities/"), src.indexOf('Atividade excluída'));
  assert.match(bloco, /UnifiedActivities\?\.invalidate\(\)/);
  assert.match(bloco, /DataCache\?\.invalidate\(\)/,
    'sem isto, Atividades, Insights e Bikes mostram os totais antigos por 5 min');
});

test('as seis mutações do Storage invalidam as seções', () => {
  /* O router guarda cada seção por 5 min e as seções LEEM o Storage: editar
     idade, peso ou meta não mudava nada em Insights, Atividades e Desempenho —
     o `app.js` só chamava `renderAll()`, que repinta o resultado cacheado. */
  const src = codigo('js/storage.js');
  assert.match(src, /function _invalidarSecoes\(\)/);
  const n = (src.match(/_invalidarSecoes\(\);/g) || []).length;
  assert.ok(n >= 6, `esperava as seis mutações cobertas, achei ${n}`);
  for (const mut of ['setUser', 'addWeight', 'deleteWeight', 'addTrainingEntry',
                     'updateTrainingEntry', 'deleteTrainingEntry']) {
    const i = src.indexOf(`${mut}:`);
    assert.ok(i > 0, `mutação não encontrada: ${mut}`);
    const corpo = src.slice(i, i + 700);
    assert.match(corpo, /_invalidarSecoes\(\)/, `${mut} não invalida (#374)`);
  }
});

// ── #376 · resposta velha não cobre a tela nova ──────────────────────

test('o Treino IA descarta o load que chega depois do gerar', () => {
  /* O caso mais concreto da #376: o usuário clica em Gerar, vê o plano novo, e
     o GET do `load()` em voo pinta o plano VELHO por cima — sem erro nenhum. */
  const src = codigo('js/weekly-training-plan.js');
  assert.match(src, /_guardaPlano = window\.RenderGuard\.criar/);
  assert.match(src, /const meu = _guardaPlano\.novo\(\);[\s\S]{0,400}if \(!meu\.valido\(\)\) return;/);
  // `gerar()` assume a geração, invalidando o load em voo.
  const gerar = src.slice(src.indexOf('async function gerar()'), src.indexOf('async function gerar()') + 300);
  assert.match(gerar, /_guardaPlano\.novo\(\)/);
});

test('a view mobile de atividades ganhou guarda — era a única sem', () => {
  const src = codigo('js/mobile/activities-mobile.js');
  assert.match(src, /_guardaView = window\.RenderGuard\.criar\('atividades-mobile'\)/);
  // `valido(view)` confere também que o nó continua no DOM.
  assert.match(src, /if \(!meu\.valido\(view\)\) return;/);
});

test('todas as views mobile com gráfico têm guarda', () => {
  /* Guarda de CLASSE: a #376 existia porque o padrão era aplicado à mão, e a
     view que ficava de fora não falhava — só vazava Chart.js em silêncio. */
  const dir = path.join(RAIZ, 'js', 'mobile');
  const semGuarda = [];
  for (const f of fs.readdirSync(dir).filter((x) => x.endsWith('.js'))) {
    const src = codigo(path.join('js', 'mobile', f));
    /* `MShell.` na frente: o `shell.js` DEFINE `mChart`/`ensureChart` e não é uma
       view — a primeira versão desta guarda o acusava por isso, confundindo
       definição com uso. */
    const temGrafico = /MShell\.mChart\(|MShell\.ensureChart\(/.test(src);
    if (!temGrafico) continue;
    if (!/RenderGuard\.criar/.test(src)) semGuarda.push(f);
  }
  assert.deepStrictEqual(semGuarda, [],
    `view mobile com gráfico e sem RenderGuard: ${semGuarda.join(', ')}`);
});
