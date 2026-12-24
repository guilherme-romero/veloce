'use strict';
/* O lado Python do contrato de `--datas` (#359).
 *
 * `services/garmin.js` passou a mandar a lista de datas pendentes; quem itera é
 * o `cmd_daily_health`, e cada data custa SEIS requisições HTTP sequenciais. Se
 * o CLI ignorasse `--datas` e continuasse em `--days`, todo o filtro do lado JS
 * seria decorativo — e nada falharia alto, porque a saída tem o mesmo formato.
 *
 * `datas_alvo` é pura de propósito: não toca rede nem sessão, e por isso este
 * teste roda o Python de VERDADE. Os imports pesados (`garminconnect`, `garth`)
 * são lazy, dentro de `make_client`, então o módulo importa sem o venv completo
 * — o que também significa que a validação de argumentos acontece ANTES de
 * qualquer autenticação, que é onde ela tem de acontecer.
 *
 * ⚠️ Se o Python do venv não existir (clone sem `pip install`), os casos são
 * pulados em vez de falhar: a suíte roda em máquina sem o conector.
 */
const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const fs = require('fs');
const { execFileSync } = require('node:child_process');

const RAIZ = path.join(__dirname, '..');
const PY = path.join(RAIZ, 'server', 'garmin', 'venv', 'bin', 'python');
const CLI = path.join(RAIZ, 'server', 'garmin', 'garmin_cli.py');
const temPython = fs.existsSync(PY);

/** Roda um trecho que importa o módulo e imprime JSON. */
function py(trecho) {
  return execFileSync(PY, ['-c',
    `import sys, json; sys.path.insert(0, ${JSON.stringify(path.dirname(CLI))});\n` +
    `import garmin_cli as g\n${trecho}`,
  ], { encoding: 'utf8', cwd: RAIZ });
}
/** Chama datas_alvo com um args sintético e devolve a lista. */
function datasAlvo({ datas = null, days = 30 }) {
  const saida = py(
    `class A:\n    datas = ${datas === null ? 'None' : JSON.stringify(datas)}\n    days = ${days}\n` +
    `print(json.dumps(g.datas_alvo(A())))`,
  );
  return JSON.parse(saida.trim().split('\n').pop());
}

test('a flag --datas existe no subcomando daily-health', { skip: !temPython }, () => {
  const help = execFileSync(PY, [CLI, 'daily-health', '--help'], { encoding: 'utf8', cwd: RAIZ });
  assert.match(help, /--datas/);
  assert.match(help, /--days/, 'o contrato antigo continua documentado');
});

test('--datas é usada como está: ordenada e sem repetição', { skip: !temPython }, () => {
  // Repetição viria de um SQL mal escrito e custaria 6 requisições por duplicata.
  assert.deepStrictEqual(
    datasAlvo({ datas: '2026-12-23, 2026-12-21,2026-12-21 ,' }),
    ['2026-12-21', '2026-12-23'],
  );
});

test('sem --datas, a janela de --days continua valendo', { skip: !temPython }, () => {
  const l = datasAlvo({ datas: null, days: 3 });
  assert.strictEqual(l.length, 3);
  assert.deepStrictEqual([...l].sort(), l, 'ordem crescente, como o laço antigo');
});

test('--datas vence --days quando os dois vêm', { skip: !temPython }, () => {
  assert.deepStrictEqual(datasAlvo({ datas: '2026-12-20', days: 30 }), ['2026-12-20'],
    'se --days ganhasse, o filtro do lado JS seria decorativo');
});

test('data malformada é recusada ANTES de autenticar', { skip: !temPython }, () => {
  // O modo de falha certo é alto: data inválida vira busca silenciosa de nada.
  let saiu = null, err = '';
  try {
    execFileSync(PY, [CLI, 'daily-health', '--datas', '2026-13-45'],
      { encoding: 'utf8', cwd: RAIZ, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) {
    saiu = e.status;
    err = String(e.stderr || '');
  }
  assert.strictEqual(saiu, 1, 'tem de sair com código de erro');
  assert.match(err, /BAD_ARGS/);
  assert.match(err, /2026-13-45/, 'a mensagem diz QUAL data está errada');
  assert.ok(!/AUTH|garminconnect|garth/i.test(err),
    `a validação rodou depois de tentar autenticar: ${err}`);
});

test('lista vazia é recusada, não tratada como "janela inteira"', { skip: !temPython }, () => {
  let saiu = null, err = '';
  try {
    execFileSync(PY, [CLI, 'daily-health', '--datas', ' , '],
      { encoding: 'utf8', cwd: RAIZ, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { saiu = e.status; err = String(e.stderr || ''); }
  assert.strictEqual(saiu, 1);
  assert.match(err, /BAD_ARGS/);
  // Cair em --days aqui seria o pior dos dois mundos: 180 requisições num
  // caminho que o chamador acreditava ter filtrado.
  assert.ok(!/AUTH/i.test(err));
});

test('o teto de 365 datas vale também para --datas', { skip: !temPython }, () => {
  const muitas = Array.from({ length: 400 }, (_, i) => {
    const d = new Date(Date.UTC(2020, 0, 1 + i));
    return d.toISOString().slice(0, 10);
  }).join(',');
  let saiu = null, err = '';
  try {
    execFileSync(PY, [CLI, 'daily-health', '--datas', muitas],
      { encoding: 'utf8', cwd: RAIZ, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (e) { saiu = e.status; err = String(e.stderr || ''); }
  assert.strictEqual(saiu, 1, 'sem teto, 400 datas = 2.400 requisições');
  assert.match(err, /BAD_ARGS/);
  assert.match(err, /400/, 'a mensagem diz quantas vieram');
});

test('o laço do cmd_daily_health itera sobre datas_alvo, não sobre --days', { skip: !temPython }, () => {
  /* Guarda estática do acoplamento: o corpo do comando tem de consumir a função.
     Sem isto, alguém pode "limpar" o comando de volta para o range e os testes
     de cima continuariam verdes, porque medem a função isolada. */
  const src = fs.readFileSync(CLI, 'utf8');
  const corpo = src.slice(src.indexOf('def cmd_daily_health'), src.indexOf('def cmd_weighins'));
  assert.match(corpo, /alvos = datas_alvo\(args\)/);
  assert.match(corpo, /for cdate in alvos:/);
  assert.ok(!/for i in range\(days/.test(corpo), 'o laço por janela voltou ao comando');
});
