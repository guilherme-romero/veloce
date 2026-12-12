# Units systemd — instalação

## O serviço da API (`veloce-api.service`)

Este é o unit que roda o backend. Ele vive em `server/veloce-api.service` (não
em `scripts/`), e **mudar o arquivo no repo não muda nada em produção**: o
systemd lê a cópia em `/etc/systemd/system/`. Depois de um `git pull` que
toque o unit:

```bash
sudo cp server/veloce-api.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl restart veloce-api
systemctl status veloce-api --no-pager -n 5
```

### Hardening (#243 A4) — e as quatro diretivas que NÃO entram

Desde a #243 A4 os três units (`veloce-api`, `veloce-demo`,
`veloce-backup`) carregam o mesmo bloco de isolamento: `ProtectSystem=strict`,
`ProtectHome=read-only` + `ReadWritePaths=.../data`, `PrivateTmp`,
`NoNewPrivileges`, `CapabilityBoundingSet=` vazio e **`UMask=0077`**.

Duas armadilhas, nessa ordem de importância:

1. **`ProtectHome` tem de ser `read-only`, nunca `yes`.** A aplicação mora em
   `/home/prod/env/prod/treino_bike`; com `yes` o systemd esconde o próprio
   `index.js` e o serviço não sobe.
2. **Quatro diretivas do hardening "padrão" quebram este serviço** e estão
   fora de propósito — `RestrictNamespaces` (sandbox do Chromium do
   Playwright, que gera o PDF do Relatório), `MemoryDenyWriteExecute` (JIT do
   V8), `PrivateDevices` e `RestrictSUIDSGID` (`/dev/shm` e o sandbox, de
   novo). O `systemd-analyze security` vai reclamar da ausência delas; o score
   não é a meta. Não acrescentar.

Conferir o efeito, e usar isto como linha de base antes de qualquer mudança
futura no bloco:

```bash
systemd-analyze security veloce-api.service | tail -3
```

Depois do hardening, o teste que importa não é o score: é **gerar um PDF em
Relatório** (prova que o Chromium ainda sobe), **rodar um sync do Garmin**
(prova o `spawn` do Python e a escrita em `data/garmin_cache`) e conferir que
um arquivo novo em `data/` nasce **600**, não 644 — que é o que o `UMask`
compra.

## Backup automático — instalação

Os arquivos `.service` e `.timer` desta pasta precisam ser instalados em
`/etc/systemd/system/` para que o snapshot semanal funcione.

```bash
sudo cp server/scripts/veloce-backup.service /etc/systemd/system/
sudo cp server/scripts/veloce-backup.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now veloce-backup.timer

# Verificar
systemctl list-timers veloce-backup.timer
sudo systemctl start veloce-backup.service   # dispara manualmente
journalctl -u veloce-backup.service -n 50
```

Os snapshots vão para `data/backups/veloce-data-YYYY-MM-DD.zip`
(retenção: 8 mais recentes).

> **Já instalado antes?** `veloce-backup.timer` tinha um `Requires=`
> indevido no `[Unit]` que disparava o snapshot extra a cada boot/
> `daemon-reload`, não só no horário agendado (achado de revisão de infra).
> Corrigido — recopie o `.timer` e rode `daemon-reload` de novo pra
> aplicar: `sudo cp server/scripts/veloce-backup.timer /etc/systemd/system/ && sudo systemctl daemon-reload`.

## Limpeza periódica do journal (logs de sync)

O backend não escreve log em arquivo próprio — tudo vai para o journal do
systemd (`StandardOutput=journal`/`StandardError=journal` em
`veloce-api.service`). Sem rotação, o journal cresce indefinidamente.
Instalar o timer semanal:

```bash
sudo cp server/scripts/veloce-log-cleanup.service /etc/systemd/system/
sudo cp server/scripts/veloce-log-cleanup.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now veloce-log-cleanup.timer

# Verificar
systemctl list-timers veloce-log-cleanup.timer
sudo systemctl start veloce-log-cleanup.service   # dispara manualmente — já apaga journal >30d, não é inócuo
journalctl -u veloce-log-cleanup.service -n 20
```

Retenção: últimos 30 dias (`journalctl --vacuum-time=30d`). Como o journald
não segmenta por unit (sem namespace dedicado), isso limpa o journal do
host como um todo — aceitável neste host de propósito único. Roda como
`root` (não `prod`, diferente do backup): `--vacuum-time` exige escrita em
`/var/log/journal`, que só `root`/grupo `systemd-journal` com escrita tem.

Verificar também, na hora do deploy, se `/etc/systemd/journald.conf` do host
já define `MaxRetentionSec`/`SystemMaxUse` — se já houver política de
retenção lá, este timer é redundante (não é um bug deste repo, é checagem
operacional fora do código).
