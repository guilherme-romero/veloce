# Personal API oficial como provedor primário, com o Python como fallback

O conector Garmin do projeto é um wrapper Python (`garminconnect`, fork próprio) chamado por
subprocess, com **login não-oficial por e-mail e senha** e sessão SSO em disco. Em nov/2026 a Garmin
abriu a **Connect Personal API**: oficial, por chave pessoal, read-only, sem senha.

A tentação é trocar uma pela outra. A medição diz que não dá.

## O que foi medido

Chave real, API real, endpoint por endpoint, contra as 17 chamadas que o `garmin_cli.py` faz.
**Doze respondem 200. Cinco não existem:**

| chamada | o que depende dela |
|---|---|
| `get_training_readiness` | KPI e bloco Training Readiness |
| `get_training_status` | estados Productive / Recovery / Maintaining |
| `get_endurance_score` | bloco Hill + Endurance Score |
| `get_hill_score` | idem |
| `get_personal_record` | seção Recordes pessoais |

Mais o `get_activity_hr_in_timezones`, que desenha a distribuição por zona de FC de cada atividade.

Foram testadas **10 variantes de caminho** para essas cinco — formas por intervalo,
`aggregated/latest`, `prs/{displayName}` com o nome real, `acuteTrainingLoad`,
`trainingloadbalance`. Todas devolvem rota não exposta.

**Decisão: o Python fica.** A Personal API entra só onde é mensuravelmente melhor.

## O truque de diagnóstico: 404 de rota × 200 vazio

Esta API distingue as duas coisas, e a diferença é a base de toda a decisão de fallback:

```
rota NÃO exposta         →  {"error":"NOT_FOUND","status":404}
recurso real, sem dado   →  {} ou [] com HTTP 200
```

O controle que prova isso é pedir um recurso inexistente de propósito: a atividade `99999999999`
devolve `{}` com **200**, enquanto um serviço inventado devolve o `NOT_FOUND`. Foi assim que se
soube que os cinco acima são rota ausente — e que o **VO2 máx está disponível** (`maxmet` devolve
`[]` com 200; a conta é que não tem registro no período), ao contrário do que se supôs antes de
medir.

Guarde isso: é a ferramenta para decidir se um endpoint novo vale código.

## Onde há ganho, e onde é empate

O ganho está num lugar só, e é grande. `cmd_daily_health` faz **6 chamadas por dia, em laço** — 30
dias são **180 chamadas HTTP** dentro de um subprocess. A Personal API cobre as mesmas colunas em
**3 chamadas por intervalo**:

| chamada (uma por período) | preenche |
|---|---|
| `/usersummary-service/v2/dailysummaries` | passos, kcal total/ativa, FC repouso/mín/máx, estresse, body battery, **SpO2** |
| `/sleep-service/sleep/dailySleepSummariesByDate` | as 4 colunas de sono |
| `/hrv-service/hrv/daily/{ini}/{fim}` | as 3 de HRV |

Verificado contra a API real: **3 requisições**, 30 dias, 20 colunas preenchidas.

`activity-polyline` migra por outro motivo: não é número de chamadas (é uma de cada lado), é não
pagar **um spawn de subprocess por atividade** num backfill.

**Atividades e pesagens NÃO migram.** Já são uma chamada por intervalo no Python: a API empata, e
migrar sem ganho só dobraria superfície de teste.

## A coluna que a API não sabe preencher

`distancia_m` vem do `totalDistanceMeters` do Python — a distância do dia **inteira, pedal
incluído**. O payload da Personal API não tem equivalente: o grupo `movement` só traz
`steps.distanceInMeters` (distância a pé) e os andares.

Mapear uma na outra *parecia* funcionar e divergia **50×** nos dias de pedal. Comparando contra as
linhas que o conector Python gravou em produção: 19/11 tinha 49.295 m, e a distância de passos do
mesmo dia era 841 m. Os quatro dias divergentes eram exatamente os quatro em que houve ride.

Então a API **não escreve** essa coluna, e o upsert usa `COALESCE` para o valor do Python
sobreviver. Sem isso, a série ganharia uma descontinuidade de 50× no dia do deploy.

Comparação final, 10 dias contra produção: **170 de 170 campos comparáveis idênticos.**

## O fallback, e por que ele não pode ser silencioso

Cai para o Python só em **indisponibilidade**: timeout, rede, 401/403, 429 e 5xx. Um `200` com
corpo vazio é verdade — dia sem registro existe. Um `404` é erro **nosso** de caminho, e cair para o
Python ali mascararia um bug em vez de denunciá-lo.

A chave expira em 30/90/180/365 dias e **não há como saber a data por dentro**: o JWT carrega a
validade do token de 24h, não a da chave. A morte dela aparece como 401 — e aí o fallback assume e
o app continua funcionando, **calado**.

É a armadilha que a ADR-0004 e a #163 já documentaram na cascata de IA: *"a cascata é resiliente e
isso esconde provedor morto"* — o Gemini falhou 100% das tentativas por dias sem nenhum sintoma.
Por isso o provedor usado é **persistido em `garmin_sync_meta`**, não guardado em memória (um
restart zeraria justamente o "indisponível desde"), e o card da Garmin em Conexões mostra a queda.

Nunca troque esse registro por um log: log sem tela ninguém lê.

## Token

A chave não autentica chamada de dado — ela troca por um JWT de 24h, e **não há refresh token**. O
cache é em memória de propósito: um restart custa uma troca a mais, e o cliente oficial da Garmin
grava o token em texto plano no disco, risco que o README dele mesmo registra.

## Inventário: disponível e não usado

Medido na conta real. Entram agora apenas os de custo zero; o resto fica aqui para evolutiva.

| dado | amostra real | custo |
|---|---|---|
| **SpO2** | média 97% · mín 90 · 24 médias horárias | **zero** — vem no payload já buscado. **Adotado** |
| **Idade fitness** | cronológica 41 · fitness 38,9 · alcançável 35,4 (componentes `rhr`, `bmi`, `vigorousDaysAvg`, `vigorousMinutesAvg`) | 1 chamada **por dia** — adotada só para as datas ausentes no banco |
| Hidratação | 1000 ml de meta **dinâmica** 3449 ml (a meta sobe com o treino) | zero, mesmo payload |
| Minutos de intensidade, respiração | grupos `intensityMinutes` e `respiration` | zero, mesmo payload |
| Passos com meta | 2648 passos, meta 1000 | zero (a meta é que é nova) |
| Distância a pé | `steps.distanceInMeters` | zero — **não** confundir com `distancia_m` |
| Meta de peso do Garmin | `MANUAL`, desde 25/10/2025 | 1 chamada por intervalo |
| HRV e sono **em série** | 9 dias num GET; 42 campos por noite | já adotado para as colunas atuais; os outros 38 campos de sono seguem sem uso |
| Tipos de atividade | 155 chaves | 1 chamada; hoje o app filtra bike por lista literal em `isBikeActivity` |
| Zonas de FC oficiais | pisos Z1–Z5 (99/118/138/158/177) e `maxHeartRateUsed` 197 | 1 chamada — é o caminho para recalcular o `hrTimeInZones` que a API não expõe |
| Nutrição | endpoint responde; janela 07:00–22:00, **0 refeições** | só serve se passar a registrar comida no Garmin |
| Download do FIT | 275 KB por atividade | 1 chamada |

## Consequências

- Duas superfícies de autenticação convivem: chave pessoal e login não-oficial. É feio e é o preço
  de não perder quatro blocos de Insights e a seção de Recordes.
- Sem `GARMIN_PERSONAL_API_KEY` no `.env`, **nada muda**: o Python atende tudo, como antes.
- Aposentar o Python exigiria que a Garmin exponha os cinco ausentes. Até lá, não é uma opção.
- `hrTimeInZones` é reconstituível com as zonas oficiais + a FC por amostra do detalhe da atividade
  (267 amostras na última ride). Fica registrado como caminho conhecido, não feito.
