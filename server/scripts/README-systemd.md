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

> ⚠️ **O primeiro comando PEDE SENHA, por desenho** (issue #271, 13/12/2026). O `cp` do unit do
> repo para `/etc/systemd/system/` era NOPASSWD até então, e isso, somado ao `daemon-reload` e ao
> `restart` — que seguem livres —, dava **execução de código como root sem senha**: os units no repo
> são `prod:prod 664`, então bastava editar o `ExecStart=`. A regra foi comentada no
> `/etc/sudoers.d/zz-veloce-deploy`. Trocar unit é ação rara e deliberada; o deploy de rotina
> (`git pull` + `restart`) não precisa de senha nenhuma. Vale o mesmo para a config do nginx.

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

## Retenção do journal — política no host, NÃO um timer

O backend não escreve log em arquivo próprio: tudo vai para o journal do systemd
(`StandardOutput=journal` em `veloce-api.service`). A retenção é configurada em
**`/etc/systemd/journald.conf`** do host, que **não é versionado** — mesma categoria do snippet de
headers do nginx. Estado aplicado em **2026-12-12**:

```ini
[Journal]
SystemMaxUse=2G
MaxRetentionSec=1y
```

Aplicar: `sudo cp <arquivo> /etc/systemd/journald.conf && sudo systemctl restart systemd-journald`,
conferindo com `systemd-analyze cat-config systemd/journald.conf`.

### Por que não há mais `veloce-log-cleanup.{service,timer}`

Existiam neste diretório e **nunca foram instalados em produção** — o `HISTORICO.md:3516` já
registrava isso em outubro, e nada fechou a lacuna até 12/12/2026, quando o journal tinha 502 MB
com entradas desde **25/07**. Foram **removidos** em vez de instalados, por dois motivos:

1. `journalctl --vacuum-time=30d` apaga por **idade** o journal **inteiro do host** — o journald não
   segmenta por unit sem namespace dedicado. Jogaria fora a única série histórica que existe.
2. O argumento que justificava apagar estava errado. A #241 e a #243 não conseguiram provar acesso a
   arquivo exposto, e a causa real era a **permissão do `access.log` do nginx**, não a rotação do
   journal. Apagar log por higiene seria destruir justamente a evidência que faltou.

Teto por tamanho resolve o crescimento sem escolher o que esquecer.

### ⚠️ Medir o uso com `du`, nunca com `journalctl --disk-usage`

```
du -sh /var/log/journal                    →  502M     ← o número real
journalctl --disk-usage   (como `prod`)    →   55,9M   ← só o que ele consegue ABRIR
```

`--disk-usage` conta apenas os arquivos acessíveis ao chamador, e o `prod` **não** está no grupo
`systemd-journal`. Dimensionar o teto a partir desse número é como esta mudança quase saiu: um
`SystemMaxUse=500M` escolhido sobre "55,9 MB" teria vacuumado o arquivo de 15/10, que é exatamente
o que carrega julho→outubro. O uso é contado por **tamanho de arquivo**, não por conteúdo — o
journald prealoca 80 MB por arquivo de system journal e rotaciona a cada ~11 dias.
