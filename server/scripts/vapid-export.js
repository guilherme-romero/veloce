#!/usr/bin/env node
/* ═══════════════════════════════════════════════════════════════════════
   VAPID-EXPORT — imprime as chaves VAPID em uso para você guardar fora
   da máquina (#181 / #198)

   Por que existe: das chaves que vivem só no `server/.env`, a VAPID é a
   ÚNICA irrecuperável. `JWT_SECRET` perdido custa um relogin; a chave do
   Garmin se regenera no Developer Center; o Strava se re-autoriza; o
   Telegram se reconfigura pelo wizard. Já uma subscription de Web Push é
   emitida contra uma chave PÚBLICA específica — gerar um par novo invalida
   as subscriptions existentes, e o push para de chegar sem erro visível.

   O snapshot semanal NÃO leva segredo nenhum por desenho (ver a #198 e o
   `scripts/snapshot.js`): o ZIP é baixado pelo app e passaria a carregar
   `JWT_SECRET` e os tokens de Strava/Garmin junto. Então o backup da VAPID
   é este: exportar UMA vez e guardar no gerenciador de senhas.

   ⚠️ Imprime em stdout e NUNCA grava arquivo. Gravar criaria exatamente o
   segredo em disco que o `UMask=0077` da #243 A4 existe para evitar — e
   num diretório servido pelo nginx, no pior caso.

   Uso (de dentro de server/):
     node scripts/vapid-export.js
═══════════════════════════════════════════════════════════════════════ */
require('./_env');   // fixa o .env pelo caminho do arquivo, nao pelo CWD (BUG-097)
const config = require('../config');

const faltando = ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY'].filter(k => !config[k]);
if (faltando.length) {
  console.error(`[vapid-export] sem chave para exportar: ${faltando.join(', ')} ausente(s) no .env.`);
  console.error('O push está desligado neste ambiente. Para criar o par: node scripts/vapid-setup.js');
  process.exit(1);
}

console.log('\nGuarde as 3 linhas abaixo no gerenciador de senhas. Elas NÃO estão em');
console.log('nenhum backup: o snapshot semanal não leva segredo por desenho (#198).\n');
console.log(`VAPID_PUBLIC_KEY=${config.VAPID_PUBLIC_KEY}`);
console.log(`VAPID_PRIVATE_KEY=${config.VAPID_PRIVATE_KEY}`);
console.log(`VAPID_SUBJECT=${config.VAPID_SUBJECT}\n`);
console.log('Para restaurar numa máquina limpa: cole as 3 linhas no server/.env e');
console.log('reinicie o veloce-api. Os devices seguem recebendo push sem refazer o');
console.log('opt-in. Se as chaves se perderem, ver server/scripts/README-vapid.md.\n');
