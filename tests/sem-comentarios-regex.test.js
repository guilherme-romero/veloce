'use strict';
/* O varredor de comentários não pode se perder em REGEX LITERAL.
 *
 * `tests/sem-comentarios.js` é a base de várias guardas estáticas — e não tinha
 * teste próprio. Em 24/12/2026 descobri que um `/"/ ` (como o
 * `.replace(/"/g, '&quot;')` da função `esc`, que existe em `js/utils.js` e em
 * cinco cópias locais) fazia o parser ver a aspa de DENTRO do regex como início
 * de string. A string nunca fechava, e do ponto dela em diante o arquivo INTEIRO
 * era lido desalinhado: comentários sobreviviam à varredura.
 *
 * Alcance medido no dia: **8 arquivos de `js/`** eram processados errado —
 * `backup`, `bikes`, `home`, `mobile/shell`, `profile`, `routes`, `utils` e
 * `weekly-training-plan`. As guardas que varrem esses arquivos liam texto que não
 * correspondia ao código: confiança indevida, que é pior que guarda nenhuma.
 *
 * A correção não tenta distinguir divisão de regex por heurística de token — essa
 * via foi testada e errava em outros nove arquivos. Em vez disso, usa uma
 * propriedade da LINGUAGEM: string com aspa simples ou dupla não atravessa quebra
 * de linha em JS válido, então uma "abertura" nessas condições não é string.
 */
const test = require('node:test');
const assert = require('node:assert');
const { semComentarios } = require('./sem-comentarios.js');

/** O que sobra do código depois de zerar comentários, sem espaços. */
const limpo = (s) => semComentarios(s).replace(/\s+/g, ' ').trim();

test('preserva o comprimento — os números de linha continuam valendo', () => {
  const src = "const a = 1; // nota\n/* bloco */\nconst b = 2;\n";
  assert.strictEqual(semComentarios(src).length, src.length);
  assert.strictEqual(semComentarios(src).split('\n').length, src.split('\n').length);
});

test('zera comentário de linha e de bloco', () => {
  assert.strictEqual(limpo('const a = 1; // some'), 'const a = 1;');
  assert.strictEqual(limpo('const /* some */ a = 1;'), 'const a = 1;');
});

test('REGEX com aspa não desalinha o resto do arquivo', () => {
  /* O caso exato que quebrava: a `"` dentro do regex abria uma string que
     consumia todo o resto. */
  const src = [
    "const esc = (s) => s.replace(/\"/g, '&quot;').replace(/'/g, '&#39;');",
    '// este comentário TEM de sumir',
    "const x = 1;",
  ].join('\n');
  const saida = semComentarios(src);
  assert.ok(!saida.includes('TEM de sumir'), `o comentário sobreviveu: ${saida}`);
  assert.ok(saida.includes("replace(/\"/g,"), 'o regex em si precisa ser preservado');
  assert.ok(saida.includes('const x = 1;'));
});

test('regex com aspa SIMPLES idem', () => {
  const src = "a.replace(/'/g, 'x');\n// some\nb();";
  assert.ok(!semComentarios(src).includes('some'));
});

test('string legítima continua preservada — inclusive com // dentro', () => {
  const src = "const u = 'https://exemplo.com/x'; // nota";
  const saida = semComentarios(src);
  assert.ok(saida.includes("'https://exemplo.com/x'"), 'a URL não pode ser cortada');
  assert.ok(!saida.includes('nota'));
});

test('template literal multi-linha é preservado, comentário dentro dele também', () => {
  /* Comentário CSS dentro de template é CONTEÚDO, não comentário de JS — é o caso
     real de `server/routes/report.js`, que embute uma folha de estilo. */
  const src = 'const css = `\n  /* isto é CSS */\n  .a{color:red}\n`;\n// isto é JS';
  const saida = semComentarios(src);
  assert.ok(saida.includes('/* isto é CSS */'), 'conteúdo de template não se mexe');
  assert.ok(!saida.includes('isto é JS'));
});

test('aspas escapadas dentro de string não fecham cedo', () => {
  const src = "const s = 'ele disse \\'oi\\' hoje'; // some";
  const saida = semComentarios(src);
  assert.ok(saida.includes("\\'oi\\'"));
  assert.ok(!saida.includes('some'));
});

test('divisão comum não é confundida com regex', () => {
  const src = 'const m = total / 2; // some\nconst n = (a) / (b);';
  const saida = semComentarios(src);
  assert.ok(!saida.includes('some'));
  assert.ok(saida.includes('total / 2'));
  assert.ok(saida.includes('(a) / (b)'));
});

test('nenhum arquivo do projeto é processado com desalinhamento', () => {
  /* A verificação de regressão que importa: depois do conserto, nenhum arquivo de
     `js/` ou `server/` pode ter string "aberta" que atravesse linha — o sintoma do
     desalinhamento. */
  const fs = require('fs');
  const path = require('path');
  const RAIZ = path.join(__dirname, '..');
  const arquivos = [];
  (function varre(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!['lib', 'node_modules', 'venv', '__pycache__'].includes(e.name)) varre(p); }
      else if (e.name.endsWith('.js')) arquivos.push(p);
    }
  })(path.join(RAIZ, 'js'));
  (function varre(dir) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (!['node_modules', 'venv', '__pycache__'].includes(e.name)) varre(p); }
      else if (e.name.endsWith('.js')) arquivos.push(p);
    }
  })(path.join(RAIZ, 'server'));

  const ruins = [];
  for (const f of arquivos) {
    const bruto = fs.readFileSync(f, 'utf8');
    const saida = semComentarios(bruto);
    if (bruto.length !== saida.length) { ruins.push(`${path.relative(RAIZ, f)} (comprimento)`); continue; }
    /* Sinal do desalinhamento: um `//` em início de linha que SOBREVIVEU. Dentro
       de template literal isso é conteúdo legítimo, então o teste só olha o que
       está fora de crases — por isso a checagem é sobre `\\n  // `, com
       indentação, que é como comentário de código aparece. */
    const linhas = saida.split('\n');
    const sobreviventes = linhas.filter((l) => /^\s*\/\/ \w/.test(l)).length;
    if (sobreviventes) ruins.push(`${path.relative(RAIZ, f)} (${sobreviventes} comentários sobreviveram)`);
  }
  assert.deepStrictEqual(ruins, [], `arquivos lidos desalinhados: ${ruins.join(', ')}`);
});
