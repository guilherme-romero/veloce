# Harness de testes — treino_bike

Testes de ponta a ponta que dirigem o Chrome headless pelo Chrome DevTools Protocol, **contra o
backend e o banco de produção**. Não há mock: o nginx já serve o repositório inteiro em
`http://127.0.0.1:8002` contra o Fastify e o `data/training.db` reais, e como `localhost` é
*secure context*, service worker, Cache API e teste offline funcionam sem HTTPS e sem celular.

Nasceram na FASE 25 (2026-09-03), que validou a UI mobile, e cobrem hoje as correções das releases
v2.9.1 → v2.9.3.

## Como rodar

```bash
TB_USER=<usuario> TB_PASS=<senha> node tests/run-all.js       # tudo, na ordem certa
node tests/run-all.js --only drive                            # uma suíte só
```

Credenciais também aceitas como argumento (`node tests/run-all.js <user> <pass>`), mas as variáveis
de ambiente são preferíveis — argv fica no histórico do shell.

**Use sempre o `run-all.js`.** O `pwa.js` termina fazendo um **logout de verdade**, que revoga a
sessão no servidor; quem roda as suítes na mão em sequência vê a seguinte falhar inteira por 401, o
que parece regressão e é só sessão expirada. O `run-all.js` faz login novo antes de cada suíte.

## As suítes

| Arquivo | O que cobre |
|---|---|
| `simbolos.js` | Carregamento dos ícones Font Awesome contra a URL **pública** (`TB_BASE=https://veloce.arkhamcloud.net`): CSS + webfonts `.woff2` servidos 200 com MIME de fonte, e o glyph carregando via `FontFace`. **Não precisa de login** (assets públicos). Complemento over-the-wire do `tests/assets.test.js`; usada como smoke pós-deploy. Nasceu da #71 |
| `shell-publico.js` | **Sem navegador** (só `fetch`): toda entrada do `SHELL` serve **200 com Content-Type coerente na URL pública**. Nasceu da #175, depois de a v2.12.19 subir com os gráficos quebrados — o WAF do Cloudflare devolvia 403 para `/vendor/` e **nenhum teste local percebia**, porque o arquivo existia no disco e estava no SHELL. `cache.addAll` é **atômico**: uma entrada 403/404 derruba o pré-cache inteiro. Smoke pós-deploy, ao lado do `simbolos.js` |
| `sw-offline.js` | **Quem sustenta o app offline, de verdade** (#229). Mede em três fases, cada uma com perfil novo: quanto do `SHELL` é inservível por construção (hoje **84 de 103 entradas**, 1.189 de 2.027 KB, porque o SHELL guarda URLs nuas e as páginas pedem com `?v=`); o offline com o cache HTTP intacto, onde o app **sobe** porque o `fetch()` do SW é atendido pelo `expires 7d; immutable` do nginx (`disco=true`); e o `SHELL` isolado, onde sobra o HTML cru — `APP_VERSION` null e 7 requisições falhando. Não precisa de login. Com `--exigir-shell` vira guarda de regressão do conserto da #229 |
| `drive.js` | Percurso das 7 telas contra dados reais, checagens de fundo (recordes, zonas de FC, heatmap, condição do clima) e as guardas de cache |
| `bordas.js` | Bordas que os dados reais não exercitam — forçadas no cliente via CDP `Fetch.enable`, **sem tocar no banco** |
| `desktop.js` | Fumaça da variante desktop; existe porque vários fixes tocam `js/app.js` e `js/core/`, compartilhados |
| `pwa.js` | Service worker, pré-cache do `SHELL`, fallback offline por variante, cache de dados e logout |
| `browser-treino-ia-mobile.js` | **Família diferente** (#167) — Chromium contra o Fastify REAL sobre **SQLite temporário**, não o banco de produção. Por isso pode exercitar **escrita**: favoritar, selecionar, excluir e limpar o histórico, conferindo o banco depois de cada ação. Roda sozinha: `node tests/browser-treino-ia-mobile.js`, **sem** `TB_USER`/`TB_PASS`. A infraestrutura está em `browser-setup.js`, para a próxima view custar só um arquivo de asserções |

Vários testes afirmam o comportamento **corrigido** de um `BUG-NNN` (ver `treino_bike_docs/BUGS.md`): se um deles
regredir, a suíte falha nominalmente. Um teste que ainda afirme um bug como *aberto* diz isso no
próprio nome, para falhar e cobrar atualização quando for corrigido.

## Armadilhas que custaram tempo

### O smoke público ANTES do deploy envenena a borda (v2.12.42)

Desde a #229 o pré-cache pede as URLs com `?v=` da versão nova, e o Cloudflare
tem a **query string no cache key**. Rodar `shell-publico.js` ou `sw-offline.js`
contra `https://veloce.arkhamcloud.net` **antes** de o código estar em produção
grava o conteúdo **antigo** sob as URLs da versão nova, com `expires 7d`.

Foi o que aconteceu na v2.12.42: o smoke rodou na branch (para provar que as 104
URLs versionadas serviam 200 na borda — serviam), e depois do deploy o
`js/version.js?v=2.12.42` vinha `HIT` com `APP_VERSION = '2.12.41'`. Conserto:
relançar como v2.12.43, cuja query nunca tinha sido pedida.

Para validar antes do deploy, sirva o repo local e aponte o `TB_BASE` para ele:

```bash
python3 -m http.server 8099 --bind 127.0.0.1     # na raiz do repo
TB_BASE=http://127.0.0.1:8099 node tests/shell-publico.js
TB_CHROME=/usr/bin/google-chrome-stable TB_BASE=http://127.0.0.1:8099 \
  node tests/sw-offline.js --exigir-shell
```

localhost é secure context, então service worker e Cache API funcionam sem HTTPS.



**Existir no disco não é ser servido (2026-11-09).** Entre o repositório e o navegador há nginx,
Cloudflare, MIME e cache — quatro coisas que quebram em silêncio. A v2.12.19 subiu com os gráficos
do desktop fora porque o WAF do Cloudflare bloqueia **qualquer caminho com `/vendor/`** (assinatura
de exploit tipo `/vendor/phpunit/...`), e a origem servia 200. Verificação local não cobre isso:
use `shell-publico.js` **contra a URL pública** (com `TB_BASE=http://127.0.0.1:8002` ele isola o
nginx e deixa de cobrir justamente a borda onde o incidente aconteceu).

**Service worker engole o `page.route` do Playwright (2026-11-09).** O SW do PWA intercepta o
`fetch` **antes** do roteamento do Playwright, e as chamadas `/api/*` caem no servidor estático do
harness como 404. O sintoma é a view **nunca renderizar**, sem erro que aponte a causa — e eu
diagnostiquei errado antes de achar (culpei a glob de rota). Em contexto de Playwright:
`serviceWorkers: 'block'`. Já embutido no `browser-setup.js`.

**Chart.js de CDN derruba o boot num ambiente sem rede.** `Charts.init()` lança
`ReferenceError: Chart is not defined` durante o boot do `app.js`, e a wiring da seção nunca
acontece: a tela fica inerte, sem gráfico nenhum à vista para sugerir a causa. Stub de
`window.Chart` via `addInitScript` — também já embutido. (Issue #169 quer resolver na raiz.)

**Para afirmar que algo NÃO aparece, asserte `display` computado ou `getBoundingClientRect()`.**
Nunca `el.hidden` nem `:not([hidden])`: na #166 o atributo estava correto e o elemento estava na
tela, porque uma regra de classe com `display` vence o `[hidden]` do navegador.


Estão aqui para ninguém redescobrir:

- **Emular o viewport não basta para entrar na variante mobile.** `js/variant.js` decide por
  `navigator.userAgentData.mobile`, User-Agent e `pointer: coarse` — **nunca** por `innerWidth`
  (BUG-069). Um viewport de 390px com UA de desktop é redirecionado para `index.html`. Use o
  `emularCelular()` do `cdp.js`, que faz `setUserAgentOverride` + `setTouchEmulationEnabled` +
  `setDeviceMetricsOverride` e exercita o caminho real de detecção.
- **`--user-data-dir` novo a cada execução.** Reusar perfil faz o service worker servir JS antigo e
  produz falso-negativo.
- **Nunca `sleep` fixo para "esperar renderizar".** Use `waitFor(cdp, sid, expr)`, que faz *poll*
  com timeout explícito.
- **Processos do Chrome vazam.** O LXC tem 2 GiB; confira `pgrep -c chrome` ao terminar.
- **Asserção sobre o código-fonte precisa ser específica.** Uma que procurava `ui=desktop` no fonte
  passou a pegar o *próprio comentário* do fix. Ancore no padrão de código, não na palavra.

## Requisitos

- **Node 22+** — o `cdp.js` usa a implementação nativa de `WebSocket`, sem dependências.
- `chrome-headless-shell` do cache do Playwright. Outro caminho? `TB_CHROME=/caminho/para/binario`.
- Backend no ar (`systemctl status veloce-api`) e nginx servindo a porta 8002.

Tudo o que varia por máquina está em `config.js`, sobrescrevível por ambiente (`TB_BASE`,
`TB_CHROME`, `TB_USER`, `TB_PASS`).

## Cuidados

- **Roda contra dados de produção.** As suítes só leem; as bordas são forçadas interceptando a
  resposta **no cliente**, sem escrita no banco. A única exceção é o `pwa.js`, que faz logout real.
- **`tests/.cookie` guarda uma sessão viva** e está no `.gitignore`. Nunca versione.
- **Esta pasta fica dentro do webroot do nginx** e, sem bloqueio, é servida publicamente. O bloco
  `deny` para `/tests` segue o mesmo padrão de `/handoff_mobile` e `/excluir` — e o `^~` é
  obrigatório, senão `/tests/drive.js` casa com a `location` regex de assets e é servido assim
  mesmo:

  ```nginx
  location ^~ /tests { deny all; return 404; }
  ```

  Se o site for recriado do zero, esse bloco precisa voltar.
