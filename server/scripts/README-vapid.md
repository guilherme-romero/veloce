# Chaves VAPID — backup e recuperação (#181 / #198)

O backup semanal **não leva segredo nenhum**, por desenho: o ZIP é baixado pelo app e passaria a
carregar `JWT_SECRET` e os tokens de Strava/Garmin junto (`scripts/snapshot.js` leva só
`training.db` + avatares). Então o `server/.env` de produção é a **única** cópia dos segredos.

Das chaves que vivem lá, só **uma** não se recupera.

| segredo | se perder |
|---|---|
| `JWT_SECRET` | as sessões caem — basta relogar |
| `GARMIN_PERSONAL_API_KEY` | regenerável no Garmin Developer Center (e expira de qualquer forma) |
| tokens do Strava | re-autorização OAuth |
| `TELEGRAM_BOT_TOKEN` / `CHAT_ID` | reconfiguráveis pelo `telegram-setup.sh` |
| **chaves VAPID** | **irrecuperável** — ver abaixo |

Uma subscription de Web Push é emitida **contra uma chave pública específica**. Gerar um par novo
não "reconecta" as subscriptions existentes: elas passam a ser recusadas pelo serviço de push, e o
digest das 18h para de chegar **sem erro visível no app**.

## O backup (fazer uma vez, e depois de toda troca de par)

De dentro de `server/`, na LXC de produção:

```bash
node scripts/vapid-export.js
```

Imprime as três linhas em **stdout** e nunca grava arquivo — gravar criaria exatamente o segredo em
disco que o `UMask=0077` da #243 A4 existe para evitar, e no pior caso dentro de um diretório que o
nginx serve. Guarde a saída no gerenciador de senhas.

## A recuperação, numa máquina limpa

**Caso 1 — você tem as três linhas.** Cole no `server/.env`, `sudo systemctl restart veloce-api`.
Nada mais a fazer: os devices seguem recebendo push, sem refazer o opt-in.

**Caso 2 — as chaves se perderam.** Gere um par novo (`node scripts/vapid-setup.js`), cole no
`.env`, reinicie. A partir daí o **conserto é automático**, mas não é instantâneo:

- `GET /api/push/vapid-public-key` passa a devolver a chave nova;
- `PushOptin.reconcile()` (`js/push-optin.js`) compara a chave da subscription do device com essa, e
  **reassina sozinho** quando divergem — sem pedir permissão de novo, porque a permissão já foi
  concedida;
- o `POST /api/push/subscribe` regrava a linha com o carimbo novo em `push_subscriptions.vapid_key`.

⚠️ **O `reconcile()` roda quando o usuário abre Perfil (desktop) ou Configurações (mobile)**, que é
onde a UI já lê o estado do toggle. Não roda no boot de propósito: seria uma requisição HTTP nova em
toda abertura do app, e o orçamento de boot é testado (`tests/boot-requests.js`, teto de 9). O preço
é que **um device que nunca mais abrir essas telas fica órfão** — e nesse estado ele continua se
achando "ligado".

Enquanto isso, o servidor diz quantos faltam: o envio **pula e conta** cada subscription órfã, e o
log do digest sai com `orfas: N` mais um `warn` nominal. `orfas: 0` depois de uma troca de par
significa que todos os devices já se reassinaram.

## Não ponha segredo no ZIP

A tentação é resolver isto incluindo o `.env` no snapshot. É a pior das opções: o ZIP é servido por
`GET /api/backup/data-zip` e baixado pelo app, então um cookie de sessão roubado passaria a valer
todos os segredos do servidor — que é exatamente a escalada que a #243 A1 fechou.
