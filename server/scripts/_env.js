/* ═══════════════════════════════════════════════════════════════════════
   _ENV — fixa o `.env` pelo caminho do ARQUIVO, não pelo CWD de quem chamou.

   Exigir ANTES de `require('../config')` (direto ou via `../db/init`,
   `../services/*`). `tests/scripts-require.test.js` reprova quem esquecer.

   ── Por que existe (BUG-097, 2ª metade) ───────────────────────────────
   `server/config.js:8` faz `dotenv.config()` **sem path**, logo relativo ao
   **CWD**. Rodar um script destes de qualquer diretório que não seja
   `server/` faz o dotenv procurar um `.env` que não está lá; o `config.js`
   então não encontra ADMIN_USER/ADMIN_PASS_HASH/JWT_SECRET e mata o processo
   com `exit 1`. Foi assim que o `veloce-backup.service` — cujo
   `WorkingDirectory` apontava para a raiz do repo — deixou o snapshot
   semanal morrer por 3 dias, em silêncio, num `Type=oneshot` cuja saída só
   vai para o journal.

   ── Por que o conserto NÃO é no config.js ─────────────────────────────
   `path.resolve(__dirname, '.env')` lá seria mais robusto e fecharia a
   classe de uma vez — mas passaria a carregar o `server/.env` de
   DESENVOLVIMENTO durante a suíte, que roda da raiz e hoje não lê `.env`
   nenhum (o `tests/app-harness.js` monta o ambiente dele próprio). Trocar
   isolamento de teste por conveniência de script é mau negócio: o teste
   passaria a depender de qual máquina o roda.

   `ENV_FILE` já é respeitado pelo `config.js` desde a instância demo, então
   não há API nova aqui. E o padrão já existia no repo:
   `strava-exchange.js:8` resolve o `.env` por `__dirname` desde sempre — é
   o único script que o BUG-097 não teria quebrado.
═══════════════════════════════════════════════════════════════════════ */
const path = require('path');

// `||` e não atribuição direta: ENV_FILE explícito (a demo, um teste) ganha.
process.env.ENV_FILE = process.env.ENV_FILE || path.resolve(__dirname, '..', '.env');
