'use strict';
/* "Marcar treino" abre no dia LOCAL, não no de UTC (#346 — BUG-#88 reincidente).
 *
 * O defeito: `js/home.js` chamava
 * `openMarkTrainingModal(new Date().toISOString().slice(0,10))`. O outro lado,
 * `saveTrainingEntry`, valida com `tbToday()` — que é `Utils.dataLocalISO`, a
 * fonte única da #151. Um lado migrou, o outro ficou para trás.
 *
 * Resultado: das 21h à meia-noite em São Paulo (UTC−3) o modal abria com a data
 * de AMANHÃ e o salvar respondia "A data não pode ser no futuro". Três horas por
 * dia, todo dia, o fluxo ficava inutilizável — e a mensagem culpava o usuário por
 * um defeito nosso.
 *
 * ⚠️ TZ FIXO antes do require, pelo motivo que `tests/data-local-iso.test.js`
 * documenta: o default de container é TZ=UTC, e é em UTC que este bug DESAPARECE
 * — local e UTC coincidem, o teste passa vazio e não prova nada. Com
 * America/Sao_Paulo a borda das 21h–24h volta a existir.
 */
process.env.TZ = 'America/Sao_Paulo';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');

// 22h30 de 22/12 em São Paulo — já é 01h30 de 23/12 em UTC. É a janela exata.
const NOITE = new Date(2026, 11, 22, 22, 30, 0);
const DIA_LOCAL = '2026-12-22';
const DIA_UTC   = '2026-12-23';

/* Ambiente mínimo: o módulo é um script de navegador, as referências livres
   (`Modals`, `Storage`, `esc`…) resolvem em `global` em tempo de chamada. */
global.window = global.window || {};
require(path.join(RAIZ, 'js', 'utils.js'));
global.tbToday = () => global.window.Utils.dataLocalISO(new Date());
global.esc = (s) => String(s);
global.escAttr = (s) => String(s);

let abertos = [];      // bodyHTML de cada modal aberto
let toasts = [];       // mensagens mostradas ao usuário
let gravados = [];     // entradas que chegaram ao Storage

global.Modals = { open: (cfg) => abertos.push(cfg), close: () => {} };
global.toast = (msg, opts) => toasts.push({ msg, kind: opts && opts.kind });
global.Storage = {
  getTrainingLog: () => [],
  addTrainingEntry: (e) => gravados.push(e),
  updateTrainingEntry: () => {},
  deleteTrainingEntry: () => {},
};

require(path.join(RAIZ, 'js', 'training-log.js'));
const TrainingLog = global.window.TrainingLog;

/** Valor do `<input id="tl-data">` no HTML do modal. */
function valorDoCampo(bodyHTML) {
  return (bodyHTML.match(/id="tl-data"[^>]*value="([^"]+)"/) || [])[1];
}
/** Atributo `max` do mesmo campo — o teto que a UI mostra. */
function maxDoCampo(bodyHTML) {
  return (bodyHTML.match(/id="tl-data"[^>]*max="([^"]+)"/) || [])[1];
}

test.beforeEach(() => { abertos = []; toasts = []; gravados = []; });

test('às 22h30 o modal abre no dia local, não no dia seguinte de UTC', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOITE.getTime() });

  // Confirma que a borda de fato existe neste instante — sem isto o teste
  // poderia passar por coincidência de fuso.
  assert.strictEqual(new Date().toISOString().slice(0, 10), DIA_UTC,
    'o instante escolhido tem de estar na janela em que UTC já virou o dia');

  TrainingLog.openMarkTrainingModal();

  assert.strictEqual(abertos.length, 1);
  assert.strictEqual(valorDoCampo(abertos[0].bodyHTML), DIA_LOCAL,
    'o campo precisa nascer no dia local; era aqui que aparecia AMANHÃ');
  assert.strictEqual(maxDoCampo(abertos[0].bodyHTML), DIA_LOCAL,
    'o teto da UI tem de ser o mesmo dia que a validação aceita');
});

test('a data que o modal oferece é aceita ao salvar — valor e validação batem', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOITE.getTime() });

  TrainingLog.openMarkTrainingModal();
  const data = valorDoCampo(abertos[0].bodyHTML);

  // Modal falso: só o que `saveTrainingEntry` consulta.
  const modal = {
    querySelector: (sel) => ({
      '#tl-data':  { value: data },
      '#tl-notas': { value: 'pedal noturno' },
    }[sel]),
    querySelectorAll: () => [{ dataset: { tipo: 'bike' } }],
  };
  abertos[0].actions.find((a) => a.label === 'Marcar').onClick(modal);

  assert.deepStrictEqual(toasts.map((x) => x.kind), [undefined],
    `nenhum erro esperado, veio: ${JSON.stringify(toasts)}`);
  assert.strictEqual(gravados.length, 1, 'a entrada tem de chegar ao Storage');
  assert.strictEqual(gravados[0].data, DIA_LOCAL);
});

test('o valor antigo (UTC) SERIA rejeitado — é o defeito que a #346 descreve', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOITE.getTime() });

  // Exatamente o que `home.js` produzia: toISOString().slice(0,10).
  TrainingLog.openMarkTrainingModal(new Date().toISOString().slice(0, 10));
  assert.strictEqual(valorDoCampo(abertos[0].bodyHTML), DIA_UTC);

  const modal = {
    querySelector: (sel) => ({
      '#tl-data':  { value: DIA_UTC },
      '#tl-notas': { value: '' },
    }[sel]),
    querySelectorAll: () => [{ dataset: { tipo: 'bike' } }],
  };
  abertos[0].actions.find((a) => a.label === 'Marcar').onClick(modal);

  assert.deepStrictEqual(toasts, [{ msg: 'A data não pode ser no futuro', kind: 'error' }],
    'confirma que a rejeição era real — e que o teste acima mede a correção');
  assert.strictEqual(gravados.length, 0);
});

test('data explícita de outro dia continua funcionando (activities.js)', (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: NOITE.getTime() });
  TrainingLog.openMarkTrainingModal('2026-11-08');
  assert.strictEqual(valorDoCampo(abertos[0].bodyHTML), '2026-11-08',
    'o default não pode atropelar quem passa a data de propósito');
});

// ── Guarda de CLASSE: nenhum chamador calcula "hoje" por conta própria ──
/* Extrai o argumento de cada CHAMADA (não da declaração) com parênteses
   balanceados. Um `[^)]*` ingênuo não serve: ele para no `)` de `new Date(` e
   deixa passar exatamente o `new Date().toISOString().slice(0,10)` que esta
   guarda existe para barrar — foi o que aconteceu na primeira versão dela. */
function argumentos(src) {
  const out = [];
  const re = /openMarkTrainingModal\s*\(/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const antes = src.slice(0, m.index + m[0].length);
    if (/function\s+openMarkTrainingModal\($/.test(antes)) continue; // a declaração
    let i = m.index + m[0].length, prof = 1, ini = i;
    while (i < src.length && prof > 0) {
      if (src[i] === '(') prof++;
      else if (src[i] === ')') prof--;
      i++;
    }
    out.push(src.slice(ini, i - 1).trim());
  }
  return out;
}

test('nenhum chamador de openMarkTrainingModal passa data em UTC', () => {
  const alvos = ['js/home.js', 'js/training-log.js', 'js/activities.js', 'js/mobile'];
  const arquivos = [];
  for (const alvo of alvos) {
    const p = path.join(RAIZ, alvo);
    if (!fs.existsSync(p)) continue;
    if (fs.statSync(p).isDirectory()) {
      for (const f of fs.readdirSync(p)) if (f.endsWith('.js')) arquivos.push(path.join(p, f));
    } else arquivos.push(p);
  }
  for (const f of arquivos) {
    const src = fs.readFileSync(f, 'utf8');
    for (const arg of argumentos(src)) {
      assert.ok(
        !/toISOString/.test(arg),
        `${path.relative(RAIZ, f)}: openMarkTrainingModal(${arg}) resolve em UTC — use tbToday() ou omita (#346)`
      );
    }
  }
});
