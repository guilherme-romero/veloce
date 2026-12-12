'use strict';
/* ═══════════════════════════════════════════════════════════════════════
   REQUIRES DOS SCRIPTS DE server/scripts/ — guarda do BUG-097.

   Os scripts desta pasta não são carregados por nenhum teste nem pelo
   servidor: rodam por systemd timer (`snapshot.js`) ou à mão. Então um
   caminho de `require` errado não falha em lugar nenhum — falha no domingo
   às 3h, no journal, onde ninguém olha.

   Foi o que aconteceu: o PR #244 trocou os caminhos de `snapshot.js` para
   passar pelo `config.DATA_DIR` e escreveu `require('../../config')`. Dois
   níveis acima de server/scripts/ é a RAIZ do repo, onde não existe config
   nenhum. O backup semanal morreu com MODULE_NOT_FOUND e passou 3 dias
   morto, descoberto só porque o deploy do hardening (#243 A4) disparou o
   serviço à mão.

   Este teste é ESTÁTICO de propósito: `require()` de verdade executaria os
   scripts (nenhum deles tem guarda de `require.main`), e `snapshot.js`
   geraria um ZIP a cada rodada de teste.
═══════════════════════════════════════════════════════════════════════ */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'server', 'scripts');
const RE_REQUIRE = /require\(\s*['"](\.[^'"]+)['"]\s*\)/g;

for (const arquivo of fs.readdirSync(DIR).filter(n => n.endsWith('.js'))) {
  test(`server/scripts/${arquivo}: todo require relativo aponta para um arquivo que existe`, () => {
    const src = fs.readFileSync(path.join(DIR, arquivo), 'utf8');
    // Script sem require relativo (strava-exchange.js) passa vazio: o que se
    // guarda é o caminho errado, não a existência de dependência interna.
    const alvos = [...src.matchAll(RE_REQUIRE)].map(m => m[1]);
    for (const alvo of alvos) {
      const base = path.resolve(DIR, alvo);
      const existe = ['', '.js', '.json', '/index.js'].some(ext => fs.existsSync(base + ext));
      assert.ok(existe, `${arquivo}: require('${alvo}') não resolve — esperado em ${base}`);
    }
  });
}

/* ── O unit que roda o snapshot precisa do CWD certo ────────────────── */

/* Segunda metade do BUG-097. Consertar o `require` do snapshot.js revelou o
 * erro seguinte: `config.js` carrega o `.env` com `dotenv.config()` SEM path,
 * ou seja, relativo ao CWD. O unit rodava com a raiz do repo como
 * WorkingDirectory, então procurava <repo>/.env — o arquivo é server/.env —,
 * não achava ADMIN_USER/ADMIN_PASS_HASH/JWT_SECRET e saía com exit 1.
 *
 * Por que não consertar no config.js: `path.resolve(__dirname, '.env')` seria
 * mais robusto, mas passaria a carregar o server/.env de DESENVOLVIMENTO
 * durante a suíte (que roda da raiz e hoje não lê .env nenhum). Trocar
 * isolamento de teste por conveniência de script é mau negócio; a convenção
 * "rodar de dentro de server/" já está na doc e no veloce-api.service.
 */
test('veloce-backup.service roda o snapshot com CWD em server/', () => {
  const unit = fs.readFileSync(
    path.join(__dirname, '..', 'server', 'scripts', 'veloce-backup.service'), 'utf8');
  const linha = unit.split('\n').map(l => l.trim())
    .find(l => l.startsWith('WorkingDirectory='));
  assert.ok(linha, 'o unit precisa declarar WorkingDirectory');
  assert.match(linha, /\/server$/,
    `${linha} — o snapshot.js requer ../config, que lê o .env relativo ao CWD`);
});

/* ── Quem lê o config tem de fixar o .env antes (BUG-097, 2ª metade) ── */

/* `server/config.js` faz `dotenv.config()` SEM path, isto é, relativo ao CWD.
 * Então todo script que chega ao config — direto ou por `../db/init` /
 * `../services/*` — precisa de `require('./_env')` ANTES, senão rodar o
 * script de qualquer diretório que não seja `server/` o mata com exit 1.
 *
 * Estático, e sobre a ORDEM: `_env.js` só funciona se for exigido antes do
 * primeiro require que puxe o config. Exigir depois compila, roda e falha
 * exatamente como antes — é o tipo de conserto que parece feito.
 */
const RE_PERIGOSO = /require\(\s*['"]\.\.\/(config|db\/init|services\/[^'"]+)['"]\s*\)/;
const RE_ENV = /require\(\s*['"]\.\/_env['"]\s*\)/;

for (const arquivo of fs.readdirSync(DIR).filter(n => n.endsWith('.js') && n !== '_env.js')) {
  const src = fs.readFileSync(path.join(DIR, arquivo), 'utf8');
  const linhas = src.split('\n');
  const iPerigoso = linhas.findIndex(l => RE_PERIGOSO.test(l) && !l.trim().startsWith('//')
    && !l.trim().startsWith('*'));
  if (iPerigoso === -1) continue;   // script que não alcança o config

  test(`server/scripts/${arquivo}: fixa o .env ANTES de alcançar o config`, () => {
    const iEnv = linhas.findIndex(l => RE_ENV.test(l));
    assert.notEqual(iEnv, -1,
      `${arquivo} alcança o config na linha ${iPerigoso + 1} e não requer './_env' — ` +
      'rodado de fora de server/ ele morre com exit 1 (BUG-097)');
    assert.ok(iEnv < iPerigoso,
      `${arquivo}: './_env' está na linha ${iEnv + 1}, DEPOIS do require da linha ` +
      `${iPerigoso + 1} — tem de vir antes, ou não serve para nada`);
  });
}

test('strava-exchange.js segue resolvendo o .env por __dirname', () => {
  // É o único script que o BUG-097 não quebraria, e o molde de onde o _env.js
  // saiu. Se alguém "padronizar" isto para dotenv sem path, o bug volta.
  const src = fs.readFileSync(path.join(DIR, 'strava-exchange.js'), 'utf8');
  assert.match(src, /dotenv[\s\S]{0,80}resolve\(__dirname/,
    'o .env tem de ser resolvido por __dirname, não pelo CWD');
});
