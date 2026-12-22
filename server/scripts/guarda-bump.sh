#!/usr/bin/env bash
# ═══════════════════════════════════════════════════════════════════════
# GUARDA DO BUMP — hook de pre-push.
#
# Impede o modo de falha medido em 21/12/2026: ao mergear PRs em sequência,
# `git rebase main` DESCARTA os sete pontos de versão do commit, em silêncio,
# sem conflito, mantendo só a mudança funcional. O commit rebaseado fica com a
# versão da `main`.
#
# ⚠️ `tests/shell-versionado.test.js` NÃO pega: ele exige coerência ENTRE os
# seis pontos, e eles ficam perfeitamente coerentes — na versão errada. É um
# invariante local; o que falta é o invariante RELATIVO à main.
#
# O custo de errar não é cosmético: sem bump, o asset novo sai sob um `?v=` já
# publicado e o Cloudflare serve o corpo ANTIGO por 7 dias (ver a nota de
# "Hotfix de asset TEM de bumpar versão" no CLAUDE.md).
#
# INSTALAÇÃO (uma vez por clone):
#   ln -sf ../../server/scripts/guarda-bump.sh .git/hooks/pre-push
#
# O link mora em `.git/hooks/`, que não é servido pelo nginx; o script mora em
# `server/scripts/` para não criar diretório novo na raiz do repositório — que
# nasceria público, pela regra registrada no CLAUDE.md.
#
# PULAR numa emergência:  git push --no-verify
# ═══════════════════════════════════════════════════════════════════════
set -euo pipefail

RAIZ="$(git rev-parse --show-toplevel)"
cd "$RAIZ"

# Permite exercitar a decisão sem git: ver tests/guarda-bump.test.js.
BRANCH="${GUARDA_BUMP_BRANCH:-$(git rev-parse --abbrev-ref HEAD)}"
BASE="${GUARDA_BUMP_BASE:-origin/main}"

if [ "$BRANCH" = "main" ]; then
  exit 0   # o merge na main carrega o bump que a branch já trouxe
fi

versao_de() {   # $1 = revisão (ou "WORK" para a árvore atual)
  if [ "$1" = "WORK" ]; then
    grep -oE "APP_VERSION = '[0-9.]+'" js/version.js | grep -oE "[0-9]+\.[0-9]+\.[0-9]+"
  else
    git show "$1:js/version.js" 2>/dev/null | grep -oE "[0-9]+\.[0-9]+\.[0-9]+" | head -1
  fi
}

# Arquivos servidos ao navegador ou ao backend. Uma branch que só mexe em
# tests/ ou em docs NÃO precisa de bump — o projeto permite mudança trivial
# sem release, e um guarda que exige bump sempre seria desligado na primeira
# semana.
if [ -n "${GUARDA_BUMP_ARQUIVOS:-}" ]; then
  MUDADOS="$GUARDA_BUMP_ARQUIVOS"
else
  MB="$(git merge-base "$BASE" HEAD 2>/dev/null || echo '')"
  [ -z "$MB" ] && exit 0   # sem base de comparação, não há o que afirmar
  MUDADOS="$(git diff --name-only "$MB" HEAD)"
fi

SERVIDOS="$(printf '%s\n' "$MUDADOS" | grep -E '^(js/|css/|server/|index\.html|login\.html|mobile\.html|service-worker\.js)' || true)"
if [ -z "$SERVIDOS" ]; then
  exit 0
fi

ATUAL="${GUARDA_BUMP_VERSAO_BRANCH:-$(versao_de WORK)}"
NA_MAIN="${GUARDA_BUMP_VERSAO_MAIN-$(versao_de "$BASE")}"   # `-`, não `:-`: vazio é resposta, não ausência

if [ -z "$NA_MAIN" ]; then
  echo "guarda-bump: não consegui ler a versão de $BASE — seguindo sem afirmar nada." >&2
  exit 0
fi

if [ "$ATUAL" = "$NA_MAIN" ]; then
  cat >&2 <<ERRO

  ✖ guarda-bump: esta branch muda arquivo servido e NÃO bumpou a versão.

      versão na branch : $ATUAL
      versão em $BASE : $NA_MAIN

  O caso típico é um rebase: ele descarta os sete pontos de versão em
  silêncio, sem conflito, e mantém só a mudança funcional. A suíte passa —
  os seis pontos ficam coerentes, na versão errada.

  Sem bump, o asset novo sai sob um ?v= já publicado e o Cloudflare serve o
  corpo ANTIGO por 7 dias.

  Conserte reaplicando o bump e conferindo que nada sobrou da anterior:

      grep -rn '$NA_MAIN' index.html login.html mobile.html js/version.js \\
        service-worker.js server/package.json server/package-lock.json

  Emergência: git push --no-verify

ERRO
  exit 1
fi

# Invariante local, de graça aqui: os seis pontos têm de concordar entre si.
# A suíte também cobre, mas o push é o último ponto antes do dano.
faltou=""
grep -q "CACHE_VERSION = 'v$ATUAL'" service-worker.js || faltou="$faltou service-worker.js"
grep -q "\"version\": \"$ATUAL\"" server/package.json  || faltou="$faltou server/package.json"
[ "$(head -12 server/package-lock.json | grep -c "\"version\": \"$ATUAL\"")" -eq 2 ] \
  || faltou="$faltou server/package-lock.json(as-duas-do-topo)"
for h in index.html login.html mobile.html; do
  grep -q "?v=$ATUAL" "$h" || faltou="$faltou $h"
done

if [ -n "$faltou" ]; then
  echo "" >&2
  echo "  ✖ guarda-bump: versão $ATUAL não chegou em:$faltou" >&2
  echo "" >&2
  exit 1
fi

exit 0
