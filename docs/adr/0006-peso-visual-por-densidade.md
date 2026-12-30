# Peso visual calibrado por densidade: a paleta é uma, o uso dela não

As telas do Histórico existem em duas implementações separadas — desktop (`js/activities.js`) e
mobile (`js/mobile/activities-mobile.js`) —, e `tests/historico-mobile-paridade.test.js` guarda a
paridade entre elas desde a #330. Decidimos que essa paridade vale para **ordem dos painéis e dados
exibidos**, e **não** para cor e opacidade: a mesma cor da paleta pode ter papéis e intensidades
diferentes em cada tela, calibrados pela densidade do gráfico.

Motivo: uma cor não tem peso visual absoluto. Ele depende de quantos elementos competem com ela
naquele gráfico, de quanto espaço cada um ocupa e do que está imediatamente ao lado. Duas decisões
chegaram a isso por caminhos independentes, meses apart, e só a segunda deixou o padrão visível:

- **A linha de altimetria** (#334, confirmada na #342). No desktop são três séries: a linha âmbar se
  distingue sozinha, porque o contraste vem da quantidade de elementos. No mobile são duas — uma
  barra lima e a linha —, e âmbar é vizinha demais da lima: a linha **se dissolve** na barra.
  Magenta é a única cor da paleta que salta com tão pouca coisa na tela.
- **A opacidade da barra do volume mensal** (v2.12.127). A #324 pôs a barra normal num tom médio
  (alpha 0.5) para o realce do mês escolhido ter de onde subir, e o mobile seguiu. O custo só
  aparece na tela: sem mês escolhido — o estado em que o gráfico passa a maior parte do tempo — as
  doze barras ficam num lima apagado e o gráfico inteiro parece desabilitado. No mobile a barra
  passou a nascer sólida (0.95) e as não escolhidas é que recuam (0.3); o desktop ficou na semântica
  da #324.

O que **não** varia por tela: os tokens da paleta (`ChartBase.cor`/`corAlpha`, nunca hex cravado —
BUG-099), o significado semântico onde ele existe no app todo, e a ordem e o conteúdo dos painéis.

Consequência aceita, e a mais incômoda: quem abre as duas telas lado a lado vê cores diferentes para
a mesma série e lê isso como descuido. É por isso que a decisão virou ADR e verbete de glossário
(**peso visual**) em vez de ficar só no comentário do código — o risco real não é alguém discordar,
é alguém "corrigir" a divergência como se fosse bug, sem saber que ela foi medida. O teste de
paridade passou a guardar **as duas** semânticas, uma por tela, exatamente para que o alinhamento
seja uma decisão explícita: alinhar o desktop derruba o caso dele, e isso é o aviso.

Alternativa considerada: paridade estrita de cor, com uma escolha única servindo as duas telas.
Descartada porque só há duas saídas, e as duas custam mais do que a divergência — ou o desktop
adota a cor calibrada para a tela pobre em elementos, perdendo distinção onde ela existe de graça,
ou o mobile adota a do desktop e devolve a linha que se dissolve na barra. Consistência entre telas
é meio; legibilidade em cada uma é o fim.

Gatilho para reabrir, já registrado no código: no dia em que o volume mensal mobile ganhar a série
de `Atividades`, magenta passa a significar contagem **e** elevação no mesmo gráfico — a colisão
deixa de ser teórica, e a cor se resolve antes de a série entrar, não depois.
