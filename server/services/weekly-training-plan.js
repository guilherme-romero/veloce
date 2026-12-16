/* ═══════════════════════════════════════════════════════════════════════
   WEEKLY TRAINING PLAN — motor da seção "Treino IA" (IDEIA-7, Issue #1).

   Contrato de dados e layout vêm do handoff de design
   (treino_bike_docs/handoff_treino_ia/README.md): cada dia tem `blocos[]`
   (perfil de esforço: minutos/zona/intensidade/rótulo), `rpe` (faixa
   min-máx), `titulo{a,b}` e `resumo` — os totais da semana (volume,
   contagem de treinos/descanso, % por zona) são calculados no FRONTEND a
   partir de `dias[].blocos`, nunca pedidos à IA.

   Mesma regra arquitetural de performance-analysis.js (ADR-0002/0004): a IA
   nunca calcula número determinístico — `insumos` (CTL/ATL/TSB, tendência
   de peso, limiares calibrados) já vem pronto de quem chama: do frontend no
   caso do botão Gerar, ou de montarInsumos() aqui no caso do job automático
   DIÁRIO (#136; era só às segundas até a #160). Esta versão vai
   além: a IA também não decide a DATA de cada dia — isso é calculado aqui
   (próxima ocorrência de cada dia da semana a partir de hoje), evitando que
   a IA erre aritmética de calendário.

   Zona de FC usa os mesmos ids/cores canônicos de window.FC_ZONES
   (js/utils.js, z1..z6) — não os hexadecimais ilustrativos do mockup do
   handoff, para manter um único vocabulário de cor de zona no app inteiro.

   Diferente de performance-analysis.js: a saída da IA aqui É os dados
   estruturados (não há "prosa aproveitável" se o JSON vier malformado) —
   falha de parse é tratada como falha de geração (propaga erro, a rota
   decide 502 + cache antigo). Tabela NÃO é singleton: cada geração insere
   uma linha nova e desativa a anterior (campo `ativo`), preservando
   histórico — sem expiração por tempo.
═══════════════════════════════════════════════════════════════════════ */
const { gerarAnalise } = require('./ai-providers');
const { getUnifiedActivities } = require('./activities');
const { calcularCalibracao } = require('./calibration');
const { Metrics, WeightStats, Utils, ActivityStats, Fatigue } = require('../utils/core-modules');
const { diaLocalKey, dataDeTimestampSqlite } = require('../utils/datas');

const DIAS_SEMANA = ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado', 'domingo'];
const OBJETIVOS_TREINO_IA = ['condicionamento', 'performance', 'perdaPeso'];
const NIVEIS_EXPERIENCIA = ['iniciante', 'intermediario', 'avancado'];
const ZONA_IDS = ['z1', 'z2', 'z3', 'z4', 'z5', 'z6'];
const TIPOS = ['resistencia', 'intervalado', 'longao', 'descanso'];

// #287 — teto de duração de um dia, como múltiplo da duração PREFERIDA. A
// duração deixou de ser contrato para a IA poder aproximar o plano do formato
// que o atleta sustenta (poucas sessões longas, não muitas curtas); este
// fator é o que impede a latitude de virar prescrição absurda. Está escrito
// no prompt E exigido no validador: pedir sem validar foi o buraco da #286.
const TETO_DURACAO_FATOR = 2;

// #288 — os rótulos de estado de treino que a Garmin emite. Whitelist porque
// `estadoTreino.atual` é o único campo novo que chega ao prompt como TEXTO, e
// pelo caminho do POST ele vem do cliente.
const ESTADOS_GARMIN = [
  'PRODUCTIVE', 'MAINTAINING', 'RECOVERY', 'OVERREACHING', 'DETRAINING',
  'UNPRODUCTIVE', 'PEAKING', 'NO_STATUS',
];

// Mesma janela que o frontend usa em UnifiedActivities.get(365)
// (js/weekly-training-plan.js:309) — calcTSBMetrics só olha os últimos 60
// dias, o resto é aquecimento da EMA.
const JANELA_INSUMOS_DIAS = 365;

// Normaliza "terça"→"terca" etc. — defesa extra além da instrução explícita
// no prompt: descoberto em produção que a IA às vezes devolve o dia com a
// grafia correta em português (acentuada) em vez do slug ASCII pedido.
function normalizarDiaSemana(v) {
  if (typeof v !== 'string') return v;
  return v.normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase();
}
const ZONA_PADRAO_POR_TIPO = { resistencia: 'z2', intervalado: 'z4', longao: 'z2' };
const INTENSIDADE_PADRAO_POR_TIPO = { resistencia: 0.45, intervalado: 0.75, longao: 0.4 };

const LABEL_DIA = {
  segunda: 'segunda-feira', terca: 'terça-feira', quarta: 'quarta-feira',
  quinta: 'quinta-feira', sexta: 'sexta-feira', sabado: 'sábado', domingo: 'domingo',
};
const LABEL_TIPO = { resistencia: 'Resistência', intervalado: 'Intervalado', longao: 'Longão', descanso: 'Descanso' };
const LABEL_OBJETIVO = {
  condicionamento: 'condicionamento geral', performance: 'performance/velocidade', perdaPeso: 'perda de peso',
};
const LABEL_NIVEL = { iniciante: 'iniciante', intermediario: 'intermediário', avancado: 'avançado' };

// Handoff: cada dia vira uma coluna + card de detalhe com perfil de esforço
// (gráfico de blocos por zona) — por isso o schema de saída é rígido (7
// dias, tipo/zona dentro do enum, blocos com minutos/intensidade válidos).
function montarPrompt({ perfil, insumos }) {
  const objetivos = (perfil.objetivosPrioridade || [])
    .map((o, i) => `${i + 1}º: ${LABEL_OBJETIVO[o] || o}`)
    .join('; ');
  const dias = (perfil.diasDisponiveis || []).map((d) => LABEL_DIA[d] || d).join(', ');
  const longao = LABEL_DIA[perfil.diaLongao] || perfil.diaLongao;
  const nivel = LABEL_NIVEL[perfil.nivelExperiencia] || perfil.nivelExperiencia;

  const linhasInsumos = [];
  // CTL/ATL/TSB saem de uma EMA e chegam como float longo (42.731829481…):
  // arredondar é ruído de token a menos e tira a aparência de precisão que o
  // número não tem — a IA só interpreta a ordem de grandeza.
  const r1 = (n) => Math.round(n * 10) / 10;
  // Os TRÊS zerados = `calcTSBMetrics` sobre banco de atividades vazio
  // (js/core/metrics.js devolve {0,0,0}), não "atleta sem carga". É a mesma
  // razão pela qual montarInsumos omite as linhas quando falta fcMax: "CTL: 0"
  // mente mais do que a ausência da linha. Aqui a defesa cobre o outro caso,
  // que passava porque `0 != null`. TSB zerado com CTL/ATL preenchidos é
  // legítimo (TSB = CTL − ATL), e `some` preserva esse caso.
  const cargaUtil = [insumos?.ctl, insumos?.atl, insumos?.tsb]
    .some((v) => Number.isFinite(v) && v !== 0);
  if (cargaUtil && insumos?.ctl != null) linhasInsumos.push(`CTL (carga crônica): ${r1(insumos.ctl)}`);
  if (cargaUtil && insumos?.atl != null) linhasInsumos.push(`ATL (carga aguda): ${r1(insumos.atl)}`);
  if (cargaUtil && insumos?.tsb != null) linhasInsumos.push(`TSB (forma/fadiga): ${r1(insumos.tsb)}`);
  if (insumos?.tendenciaPeso) linhasInsumos.push(`Tendência de peso: ${insumos.tendenciaPeso.msg || (insumos.tendenciaPeso.taxaKgSem + ' kg/semana')}`);
  if (insumos?.execucaoReal) {
    const e = insumos.execucaoReal;
    linhasInsumos.push(
      `Formato que o atleta de fato sustenta (últimas semanas): ${e.sessoesPorSemana} sessões por semana, ` +
      `de ${e.duracaoMedianaMin} minutos (mediana).`);
  }
  if (insumos?.aderencia) {
    const a = insumos.aderencia;
    linhasInsumos.push(
      `Aderência ao plano anterior (4 semanas): ${a.pct}% — fez ${a.realizado} dos ${a.planejado} minutos prescritos.`);
  }
  if (insumos?.prontidao) {
    const pr = insumos.prontidao;
    linhasInsumos.push(
      `Prontidão (Garmin, ${pr.dias} dias): média ${pr.scoreMedio} de 100; ` +
      `${pr.diasBaixos} ${pr.diasBaixos === 1 ? 'dia' : 'dias'} em prontidão baixa.`);
  }
  if (insumos?.estadoTreino) {
    const e = insumos.estadoTreino;
    linhasInsumos.push(
      `Estado de treino (Garmin): ${e.atual}` +
      (e.diasSobrecarga ? ` — ${e.diasSobrecarga} dos últimos ${e.dias} dias em OVERREACHING.` : '.'));
  }
  if (insumos?.limiares && !insumos.limiares.fallback?.zonaAlvo) {
    linhasInsumos.push(`Limiar calibrado de zona alta (% do tempo em zona alta considerado adequado): ${Math.round((insumos.limiares.zonaAltaMinPct || 0) * 100)}%`);
  }

  return [
    'Você é um assistente de treino de ciclismo. Gere UMA ÚNICA semana-padrão ',
    'recorrente de treino (7 dias, segunda a domingo), sem periodização nem progressão de ',
    'carga ao longo de semanas futuras — é sempre a mesma semana que se repete. ',
    'NÃO calcule FTP, potência ou qualquer número além dos insumos fornecidos abaixo — ',
    'baseie as recomendações em frequência cardíaca (zonas Z1 a Z6) e percepção de esforço (RPE 0-10).\n\n',
    `Objetivos do atleta, em ordem de prioridade: ${objetivos || 'não informado'}.\n`,
    `Nível de experiência: ${nivel || 'não informado'}.\n`,
    `Dias disponíveis para treinar: ${dias || 'não informado'}.\n`,
    `Duração PREFERIDA por sessão: ${perfil.duracaoSessaoMin} minutos (referência, não obrigação).\n`,
    `Dia do treino longão: ${longao || 'não informado'}.\n`,
    linhasInsumos.length ? `\nDados atuais do atleta (já calculados, não recalcule):\n${linhasInsumos.join('\n')}\n` : '',
    '\nRegras de preenchimento: dias FORA da lista de "dias disponíveis" têm descanso=true, ',
    'tipo "descanso", duracao_min 0, rpe [0,0] e blocos vazio. O dia do treino longão tem tipo ',
    '"longao". ',
    'VOCÊ DECIDE QUANTOS dos dias disponíveis viram treino e QUANTO dura cada um: não é obrigatório ',
    'usar todos os dias disponíveis, nem repetir a duração preferida em todos eles. Se o "formato que ',
    'o atleta de fato sustenta" estiver informado acima, aproxime-se DELE — um plano que prescreve mais ',
    'sessões do que a pessoa consegue fazer é um plano que não vai ser seguido, e é pior que um plano ',
    'menor que ela cumpra. Nenhum dia pode passar do DOBRO da duração preferida. ',
    '\nO QUE FAZER com os dados acima, quando estiverem informados: ',
    '(a) aderência bem abaixo de 100% significa que o plano anterior era grande demais para a vida ',
    'desta pessoa — prescreva MENOS, não mais, e não tente compensar o que ficou para trás; ',
    '(b) prontidão média baixa, ou vários dias em prontidão baixa, pedem uma semana mais leve: ',
    'menos intensidade antes de menos volume; ',
    '(c) estado OVERREACHING pede semana de recuperação — nada de intervalado pesado; ',
    'RECOVERY ou DETRAINING pedem retomada gradual; PRODUCTIVE ou MAINTAINING autorizam seguir. ',
    'Explique no campo "objetivo" qual desses sinais mais pesou na semana que você montou.\n\n',
    'Para os dias de treino, varie o tipo ("resistencia" ou "intervalado") de ',
    'forma coerente com os objetivos e o nível declarados. Em cada dia de treino, "blocos" descreve ',
    'o perfil de esforço da sessão (aquecimento, bloco(s) principal(is), desaquecimento): cada bloco ',
    'tem "min" (minutos, inteiro positivo), "zona" ("z1" a "z6", conforme a intensidade do bloco), ',
    '"intensidade" (0 a 1, proporcional ao esforço dentro do bloco) e "rotulo" (ex.: "aquec.", ',
    '"bloco Z2", "3×10\' limiar", "desaq."). A soma dos minutos dos blocos deve ser exatamente ',
    'igual a duracao_min do dia. "rpe" é a faixa de esforço percebido do dia inteiro, ex.: [3,4] ',
    'para um treino leve ou [7,8] para um treino intenso (ambos de 0 a 10). "titulo" é um destaque ',
    'curto do treino em DUAS PARTES (ex.: {"a":"120 MIN EM","b":"ZONA 2"} ou {"a":"3 × 10\' NO",',
    '"b":"LIMIAR"}). "resumo" é 1 frase curta (até ~70 caracteres); "descricao" é 1-3 frases mais ',
    'completas explicando o racional do dia.\n\n',
    '"objetivo" é 1-3 frases descrevendo o racional geral da semana, considerando os objetivos do ',
    'atleta.\n\n',
    'O campo "dia" de cada item deve ser EXATAMENTE um destes 7 valores, sem acento e nesta grafia ',
    'literal (são identificadores internos, não texto para exibir): "segunda", "terca", "quarta", ',
    '"quinta", "sexta", "sabado", "domingo".\n\n',
    'Responda em português, SOMENTE com um objeto JSON válido (sem markdown, sem ```), no formato ',
    'exato: {"objetivo": "...", "dias": [{"dia": "segunda", "descanso": false, "tipo": "...", ',
    '"duracao_min": N, "rpe": [N,N], "titulo": {"a":"...","b":"..."}, "resumo": "...", ',
    '"descricao": "...", "blocos": [{"min":N,"zona":"z2","intensidade":0.45,"rotulo":"..."}]}, ',
    '... 7 itens, um por dia da semana, segunda a domingo]}.',
  ].join('');
}

function clamp01(n) { return Math.min(1, Math.max(0, n)); }

function tituloFallback(tipo, duracaoMin) {
  return { a: String(duracaoMin) + ' MIN', b: (LABEL_TIPO[tipo] || tipo).toUpperCase() };
}

function resumoFallback(descricao) {
  if (!descricao) return '';
  const primeiraFrase = descricao.split(/(?<=[.!?])\s/)[0] || descricao;
  return primeiraFrase.length > 70 ? primeiraFrase.slice(0, 69) + '…' : primeiraFrase;
}

function sanitizarBlocos(blocosRaw, tipo, duracaoMin) {
  const limpos = Array.isArray(blocosRaw)
    ? blocosRaw
        .filter((b) => Number.isFinite(b?.min) && b.min > 0 && ZONA_IDS.includes(String(b?.zona || '').toLowerCase()))
        .map((b) => ({
          min: Math.round(b.min),
          zona: String(b.zona).toLowerCase(),
          intensidade: Number.isFinite(b.intensidade) ? clamp01(b.intensidade) : 0.5,
          rotulo: typeof b.rotulo === 'string' ? b.rotulo.slice(0, 60) : '',
        }))
    : [];
  if (limpos.length) return limpos;
  // Fallback do README: sem blocos válidos → 1 bloco único na zona do tipo.
  if (tipo === 'descanso' || !duracaoMin) return [];
  return [{
    min: duracaoMin,
    zona: ZONA_PADRAO_POR_TIPO[tipo] || 'z2',
    intensidade: INTENSIDADE_PADRAO_POR_TIPO[tipo] || 0.5,
    rotulo: LABEL_TIPO[tipo] || tipo,
  }];
}

function sanitizarRpe(rpeRaw, descanso) {
  if (descanso) return [0, 0];
  if (!Array.isArray(rpeRaw) || rpeRaw.length !== 2 || !rpeRaw.every(Number.isFinite)) return [5, 5];
  const [a, b] = rpeRaw.map((n) => Math.min(10, Math.max(0, Math.round(n))));
  return a <= b ? [a, b] : [b, a];
}

// Diferente de performance-analysis.js: aqui não há "texto bruto aproveitável"
// se o parse falhar — a saída É os dados estruturados. Falha de formato lança
// erro (com .bruto pra log), tratada pela rota como falha de geração (503 +
// cache antigo).
//
// Duas posturas distintas e deliberadas diante de uma resposta imperfeita:
//   RECONCILIAR o que é rótulo (soma dos blocos ≠ duracao_min — ver abaixo) e
//   LANÇAR o que é prescrição errada (treino em dia indisponível, longão no
//   dia errado). Lançar aqui não perde a geração: esta função é o validador
//   injetado na cascata (#159), então o candidato é descartado e o próximo
//   modelo tenta.
//
// @param {string} texto resposta crua da IA
// @param {Object} [perfil] o de lerPerfilTreinoIa. OPCIONAL: sem ele as
//   checagens de agenda são puladas (o parse estrutural continua igual).
function parseRespostaIA(texto, perfil) {
  let parsed;
  try {
    parsed = JSON.parse(texto);
  } catch (_) {
    const m = texto.match(/\{[\s\S]*\}/);
    if (!m) { const e = new Error('IA não devolveu JSON'); e.bruto = texto.slice(0, 500); throw e; }
    try { parsed = JSON.parse(m[0]); }
    catch (_e2) { const e = new Error('IA devolveu JSON inválido mesmo após extração'); e.bruto = texto.slice(0, 500); throw e; }
  }

  if (!parsed || !Array.isArray(parsed.dias) || parsed.dias.length !== 7) {
    const e = new Error('dias ausente ou sem 7 itens'); e.bruto = texto.slice(0, 500); throw e;
  }

  const dias = parsed.dias.map((d) => {
    const diaNormalizado = normalizarDiaSemana(d?.dia);
    const dia = DIAS_SEMANA.includes(diaNormalizado) ? diaNormalizado : null;
    const descanso = !!d?.descanso || d?.tipo === 'descanso';
    const tipo = descanso ? 'descanso' : (TIPOS.includes(d?.tipo) ? d.tipo : 'resistencia');
    let duracaoMin = descanso ? 0 : Math.max(0, Number.isFinite(d?.duracao_min) ? Math.round(d.duracao_min) : 0);
    const blocos = sanitizarBlocos(d?.blocos, tipo, duracaoMin);
    // O prompt exige "soma dos blocos == duracao_min" e nada verificava. A
    // divergência é VISÍVEL na tela e silenciosa: o resumo semanal tira o
    // volume de duracaoMin e a barra de zonas de blocos[].min, e a legenda do
    // gráfico de esforço rotula o eixo com duracaoMin sobre blocos que somam
    // outra coisa. Reconciliamos pelos BLOCOS, não pelo número: é deles que
    // saem os dois desenhos, então alinhar o número ao desenho faz volume,
    // legenda e eixo concordarem sem inventar minuto nenhum.
    // Não é erro de geração — a prescrição continua válida, só o rótulo
    // mentia. Quando sanitizarBlocos caiu no bloco único de fallback a soma
    // já bate por construção, então este ramo não dispara ali.
    if (blocos.length) {
      const somaBlocos = blocos.reduce((s, b) => s + b.min, 0);
      if (somaBlocos !== duracaoMin) duracaoMin = somaBlocos;
    }
    const titulo = (d?.titulo && typeof d.titulo.a === 'string' && typeof d.titulo.b === 'string')
      ? { a: d.titulo.a.slice(0, 40), b: d.titulo.b.slice(0, 40) }
      : tituloFallback(tipo, duracaoMin);
    const descricao = typeof d?.descricao === 'string' ? d.descricao.slice(0, 600) : '';
    const resumo = typeof d?.resumo === 'string' && d.resumo ? d.resumo.slice(0, 120) : resumoFallback(descricao);
    return { dia, descanso, tipo, duracaoMin, rpe: sanitizarRpe(d?.rpe, descanso), titulo, resumo, descricao, blocos };
  });

  const diasValidos = dias.map((d) => d.dia);
  if (diasValidos.some((d) => d == null) || new Set(diasValidos).size !== 7) {
    const e = new Error('plano com dias duplicados ou inválidos'); e.bruto = texto.slice(0, 500); throw e;
  }

  // ── Invariantes de AGENDA (só com `perfil`) ───────────────────────────
  // As duas regras abaixo o prompt declara (:99 e :101) e ninguém verificava.
  // Aqui a postura é OPOSTA à da soma dos blocos: lança, em vez de
  // reconciliar. Treinar num dia que o atleta disse não ter, ou pôr o longão
  // noutro dia, é plano ERRADO PARA O ATLETA — não um rótulo torto —, e
  // reconciliar significaria o app reescrever a prescrição. Como
  // parseRespostaIA é o validador injetado na cascata (#159), lançar faz o
  // candidato ser descartado e o próximo modelo tentar: o mecanismo de
  // retentativa já existe, só não era usado para isto.
  //
  // `perfil` é OPCIONAL de propósito — sem ele (chamada de teste, ou qualquer
  // consumidor que só queira o parse) as checagens de agenda são puladas e o
  // comportamento é o de antes.
  if (perfil) {
    // `diaLongao` fora de `diasDisponiveis` é estado possível: nada cruza os
    // dois na gravação do perfil (routes/profile.js) nem em lerPerfilTreinoIa,
    // e aí o prompt pede duas coisas contraditórias ("esse dia é descanso" e
    // "esse dia é longão"). A união é a única leitura que satisfaz as duas —
    // sem ela, qualquer plano seria rejeitado para sempre nesse perfil.
    const disponiveis = new Set(perfil.diasDisponiveis || []);
    if (perfil.diaLongao) disponiveis.add(perfil.diaLongao);

    const foraDaAgenda = dias.filter((d) => !d.descanso && !disponiveis.has(d.dia));
    if (foraDaAgenda.length) {
      const e = new Error(`plano com treino em dia indisponível: ${foraDaAgenda.map((d) => d.dia).join(', ')}`);
      e.bruto = texto.slice(0, 500); throw e;
    }

    const diaDoLongao = dias.find((d) => d.dia === perfil.diaLongao);
    if (diaDoLongao && diaDoLongao.tipo !== 'longao') {
      const e = new Error(`longão não caiu em ${perfil.diaLongao} (veio "${diaDoLongao.tipo}")`);
      e.bruto = texto.slice(0, 500); throw e;
    }

    // #287 — com a duração virando PREFERÊNCIA, a IA ganhou latitude sobre o
    // volume. O teto é o que impede a latitude de virar absurdo: um plano de
    // 5 horas num dia é tão inútil quanto um que ignora a pessoa. O mesmo
    // número está escrito no prompt; aqui ele é exigido, porque prompt pede e
    // validação garante — foi a lição da #286.
    const teto = perfil.duracaoSessaoMin * TETO_DURACAO_FATOR;
    const excedentes = dias.filter((d) => !d.descanso && d.duracaoMin > teto);
    if (excedentes.length) {
      const e = new Error(
        `dia acima do teto de ${teto} min: ` +
        excedentes.map((d) => `${d.dia} ${d.duracaoMin}min`).join(', '));
      e.bruto = texto.slice(0, 500); throw e;
    }
  }

  return {
    objetivo: typeof parsed.objetivo === 'string' ? parsed.objetivo.slice(0, 600) : '',
    dias,
  };
}

// Data de cada dia = próxima ocorrência daquele dia da semana a partir da
// segunda-feira da semana atual — calculado aqui, nunca pela IA.
function atribuirDatas(dias, refDate = new Date()) {
  // A segunda-feira vem de Utils.segundaDaSemanaISO (#160): fonte única com o
  // frontend, que precisa da MESMA conta para decidir se um plano ainda cobre
  // a semana corrente. Duas implementações divergiriam nas viradas de mês/ano
  // e um plano válido apareceria como vencido. O 'T12:00:00' sem Z reconstrói
  // a data em hora LOCAL, mantendo a âncora de meio-dia do helper.
  const segunda = new Date(Utils.segundaDaSemanaISO(refDate) + 'T12:00:00');

  return dias.map((dia) => {
    const offset = DIAS_SEMANA.indexOf(dia.dia);
    const data = new Date(segunda);
    data.setDate(data.getDate() + offset);
    // Utils.dataLocalISO, não toISOString().slice(0,10) — o anti-padrão do
    // BUG-#88, que esta linha era a última a usar depois da varredura da #151.
    // A âncora de meio-dia acima já o tornava correto em UTC-3; a troca é para
    // a regra valer sem depender de qual fuso o servidor roda.
    return { ...dia, data: Utils.dataLocalISO(data) };
  });
}

function lerCacheAtivo(db) {
  return db.prepare('SELECT * FROM weekly_training_plans WHERE ativo = 1').get();
}

// Devolve id/ativo/data + um resumo do objetivo (sem o payload inteiro) de
// cada plano — suficiente pro popup "Planos anteriores" mostrar qual é o
// atual e do que se tratava cada um, sem carregar os 7 dias de todos.
// #137: paginado. `page` e' 1-based; `limit` default 5 (o atual + 4, pedido da
// issue). Devolve tambem o `total`, sem o qual a UI nao sabe quantas paginas
// existem — e `ORDER BY id DESC` com OFFSET so e' estavel porque id e'
// AUTOINCREMENT e nenhuma linha muda de posicao depois de inserida.
const HIST_LIMIT_DEFAULT = 5;
const HIST_LIMIT_MAX = 50;

function lerHistorico(db, { page = 1, limit = HIST_LIMIT_DEFAULT } = {}) {
  // Valor invalido (<=0, NaN, texto) cai no DEFAULT, nao em 1: `?limit=-5`
  // devolvendo um unico item pareceria bug na tela. So o excesso e' clampado.
  const limNum = Math.floor(Number(limit));
  const lim = Number.isFinite(limNum) && limNum >= 1 ? Math.min(HIST_LIMIT_MAX, limNum) : HIST_LIMIT_DEFAULT;
  const pagNum = Math.floor(Number(page));
  const pag = Number.isFinite(pagNum) && pagNum >= 1 ? pagNum : 1;
  const total = db.prepare('SELECT COUNT(*) AS n FROM weekly_training_plans').get().n;
  const totalPaginas = Math.max(1, Math.ceil(total / lim));
  const rows = db.prepare(
    'SELECT id, ativo, favorito, gerado_em, payload FROM weekly_training_plans ORDER BY id DESC LIMIT ? OFFSET ?'
  ).all(lim, (pag - 1) * lim);
  const itens = rows.map((r) => {
    let objetivo = '';
    // #160: `semanaInicio` é a segunda-feira que o plano cobre, lida das datas
    // do payload. Sem ela a UI não consegue distinguir "ATUAL" de "plano de uma
    // semana que já passou, ainda marcado ativo porque a geração falhou" — e o
    // histórico não carrega os 7 dias de cada item, só este resumo.
    let semanaInicio = null;
    try {
      const p = JSON.parse(r.payload);
      objetivo = p?.objetivo || '';
      const d = p?.dias?.[0]?.data;
      if (typeof d === 'string') semanaInicio = d;
    } catch (_) { /* payload corrompido — segue com objetivo vazio e semana nula */ }
    return {
      id: r.id,
      ativo: !!r.ativo,
      favorito: !!r.favorito,
      geradoEm: r.gerado_em,
      semanaInicio,
      objetivo: objetivo.length > 80 ? objetivo.slice(0, 79) + '…' : objetivo,
    };
  });
  return { itens, total, pagina: pag, limite: lim, totalPaginas };
}

// #137: favoritar/desfavoritar. Favoritado fica imune a excluirPlano,
// limparHistorico e a poda do teto de 30.
// @throws {Error} com .notFound quando o id nao existe.
// @return {boolean} o estado final de favorito.
function favoritarPlano(db, id, favorito) {
  const alvo = db.prepare('SELECT id FROM weekly_training_plans WHERE id = ?').get(id);
  if (!alvo) { const e = new Error('plano não encontrado'); e.notFound = true; throw e; }
  const valor = favorito ? 1 : 0;
  db.prepare('UPDATE weekly_training_plans SET favorito = ? WHERE id = ?').run(valor, id);
  return !!valor;
}

// #137: teto de 30 NAO-favoritados. Roda dentro da transacao de insercao, nao
// na abertura da tela: o job automatico das segundas (#136) insere sem
// ninguem olhando, e um teto que dependesse da UI nunca seria aplicado.
// O plano ativo e os favoritados ficam fora da conta e da poda.
const TETO_NAO_FAVORITOS = 30;

function podarHistorico(db, teto = TETO_NAO_FAVORITOS) {
  const info = db.prepare(`
    DELETE FROM weekly_training_plans
     WHERE favorito = 0 AND ativo = 0
       AND id NOT IN (
         SELECT id FROM weekly_training_plans
          WHERE favorito = 0 AND ativo = 0
          ORDER BY id DESC LIMIT ?
       )`).run(teto);
  return info.changes;
}

// Reativa um plano do histórico: desativa o atual, ativa o escolhido.
// @throws {Error} se `id` não existir na tabela.
// @return {Object} a linha ativa (nova), mesmo shape de lerCacheAtivo().
function ativarPlano(db, id) {
  const alvo = db.prepare('SELECT id FROM weekly_training_plans WHERE id = ?').get(id);
  if (!alvo) { const e = new Error('plano não encontrado'); e.notFound = true; throw e; }

  const txn = db.transaction(() => {
    db.prepare('UPDATE weekly_training_plans SET ativo = 0 WHERE ativo = 1').run();
    db.prepare('UPDATE weekly_training_plans SET ativo = 1 WHERE id = ?').run(id);
  });
  txn();
  return lerCacheAtivo(db);
}

// Exclui um plano inativo. `AND ativo = 0` é defesa em profundidade — nunca
// apaga o plano ativo mesmo que a rota erre a validação antes de chamar isto.
// @return {boolean} true se alguma linha foi de fato excluída.
function excluirPlano(db, id) {
  // #137: `AND favorito = 0` e' a mesma defesa em profundidade do `ativo = 0`
  // — a rota ja valida, mas o invariante mora aqui.
  const info = db.prepare('DELETE FROM weekly_training_plans WHERE id = ? AND ativo = 0 AND favorito = 0').run(id);
  return info.changes > 0;
}

// "Limpar histórico" — exclui todos os planos INATIVOS, preserva o ativo.
// @return {number} quantidade de planos excluídos.
function limparHistorico(db) {
  // #137: favoritado sobrevive ao "limpar tudo" — e' justamente o que
  // favoritar significa.
  const info = db.prepare('DELETE FROM weekly_training_plans WHERE ativo = 0 AND favorito = 0').run();
  return info.changes;
}

/* ── Perfil, insumos e guard de duplicata (compartilhados rota × job) ────
   Esta seção serve dois chamadores: a rota HTTP (botão Gerar) e o job
   automático das segundas (#136) — mesmo arranjo de performance-analysis.js,
   onde o motor mora no service e nenhum dos dois recalcula o que o outro já
   fez. */

function lerUserPayload(db) {
  const row = db.prepare('SELECT payload FROM user_profile WHERE id = 1').get();
  if (!row) return null;
  try { return JSON.parse(row.payload); } catch (_) { return null; }
}

// Lê o perfil JÁ VALIDADO no banco (whitelist de server/routes/profile.js)
// em vez de confiar no `perfil` que o cliente manda no body — evita que um
// body malicioso/malformado injete texto arbitrário no prompt da IA (o
// corpo do POST só precisa trazer `insumos`, calculados no frontend).
// Devolve null quando o intake de Treino IA está incompleto: a rota vira
// 400 e o job apenas loga e pula.
function lerPerfilTreinoIa(db) {
  const p = lerUserPayload(db);
  if (!p) return null;

  const objetivosPrioridade = Array.isArray(p.objetivosPrioridade)
    ? p.objetivosPrioridade.filter((o) => OBJETIVOS_TREINO_IA.includes(o))
    : [];
  const diasDisponiveis = Array.isArray(p.diasDisponiveis)
    ? p.diasDisponiveis.filter((d) => DIAS_SEMANA.includes(d))
    : [];
  const duracaoSessaoMin = Number.isFinite(p.duracaoSessaoMin) ? p.duracaoSessaoMin : null;
  const diaLongao = DIAS_SEMANA.includes(p.diaLongao) ? p.diaLongao : null;
  const nivelExperiencia = NIVEIS_EXPERIENCIA.includes(p.nivelExperiencia) ? p.nivelExperiencia : null;

  if (!objetivosPrioridade.length || !diasDisponiveis.length || !duracaoSessaoMin || !diaLongao || !nivelExperiencia) {
    return null;
  }
  return { objetivosPrioridade, diasDisponiveis, duracaoSessaoMin, diaLongao, nivelExperiencia };
}

// Sanitiza `insumos` antes de entrar no prompt: só os campos esperados, com
// coerção de tipo — nenhum texto livre chega ao prompt sem passar por aqui.
// Mora no service (e não na rota, onde nasceu) porque agora há DOIS
// produtores de insumos: o body do POST e montarInsumos() abaixo. Com a
// função aqui, montarInsumos fecha por ela, e a garantia de shape passa a ser
// estrutural em vez de "os dois lugares combinam de coincidir".
function sanitizarInsumos(insumos) {
  const num = (v) => (Number.isFinite(v) ? v : null);
  const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : null);
  const out = {
    ctl: num(insumos?.ctl),
    atl: num(insumos?.atl),
    tsb: num(insumos?.tsb),
    tendenciaPeso: null,
    limiares: null,
    execucaoReal: null,
    aderencia: null,
    prontidao: null,
    estadoTreino: null,
  };
  // #287 — o formato que o atleta de fato sustenta. Fecha pela mesma
  // whitelist dos demais: só número, nada de texto livre vindo do body.
  if (insumos?.execucaoReal && typeof insumos.execucaoReal === 'object') {
    const sp = num(insumos.execucaoReal.sessoesPorSemana);
    const dm = num(insumos.execucaoReal.duracaoMedianaMin);
    if (sp != null && dm != null) {
      out.execucaoReal = { sessoesPorSemana: sp, duracaoMedianaMin: dm };
    }
  }
  // #288 — os três insumos de contexto. Todos numéricos, menos `atual`, que é
  // um ENUM da Garmin: vai por whitelist, porque é o único campo novo que
  // chegaria ao prompt como texto.
  if (insumos?.aderencia && typeof insumos.aderencia === 'object') {
    const pct = num(insumos.aderencia.pct);
    if (pct != null) {
      out.aderencia = {
        pct,
        planejado: num(insumos.aderencia.planejado),
        realizado: num(insumos.aderencia.realizado),
      };
    }
  }
  if (insumos?.prontidao && typeof insumos.prontidao === 'object') {
    const sm = num(insumos.prontidao.scoreMedio);
    const db_ = num(insumos.prontidao.diasBaixos);
    const dd = num(insumos.prontidao.dias);
    if (sm != null && db_ != null && dd != null) {
      out.prontidao = { scoreMedio: sm, diasBaixos: db_, dias: dd };
    }
  }
  if (insumos?.estadoTreino && typeof insumos.estadoTreino === 'object') {
    const atual = String(insumos.estadoTreino.atual || '').toUpperCase();
    if (ESTADOS_GARMIN.includes(atual)) {
      out.estadoTreino = {
        atual,
        diasSobrecarga: num(insumos.estadoTreino.diasSobrecarga),
        dias: num(insumos.estadoTreino.dias),
      };
    }
  }
  if (insumos?.tendenciaPeso && typeof insumos.tendenciaPeso === 'object') {
    out.tendenciaPeso = {
      taxaKgSem: num(insumos.tendenciaPeso.taxaKgSem),
      msg: str(insumos.tendenciaPeso.msg, 200),
    };
  }
  if (insumos?.limiares && typeof insumos.limiares === 'object') {
    out.limiares = {
      zonaAltaMinPct: num(insumos.limiares.zonaAltaMinPct),
      tssRecuperacaoIgnorada: num(insumos.limiares.tssRecuperacaoIgnorada),
      tsbSobrecarga: num(insumos.limiares.tsbSobrecarga),
      fallback: (insumos.limiares.fallback && typeof insumos.limiares.fallback === 'object') ? {
        zonaAlvo: !!insumos.limiares.fallback.zonaAlvo,
        tss: !!insumos.limiares.fallback.tss,
        tsb: !!insumos.limiares.fallback.tsb,
      } : null,
    };
  }
  return out;
}

/**
 * Insumos do prompt calculados NO SERVIDOR, para o job automático (#136) —
 * o botão Gerar continua mandando os seus pelo body (montarInsumos em
 * js/weekly-training-plan.js:308). As FÓRMULAS não são duplicadas: tanto o
 * frontend quanto aqui chamam os mesmos js/core/metrics.js e
 * js/core/weight-stats.js (via server/utils/core-modules.js). O que existe
 * em dois lugares é só a montagem — buscar atividades, peso e fcMax.
 *
 * `limiares` é PREENCHIDO desde a #289. Até ali ficava null porque o cálculo
 * vivia dentro do closure da rota GET /api/garmin/calibration e era
 * inalcançável de fora dela — e como o job é o caminho primário desde a #160,
 * o plano que o usuário recebe nunca tinha a linha de limiar calibrado, só a
 * geração pelo botão. Hoje o cálculo mora em services/calibration.js e os
 * dois produtores de insumos convergem.
 *
 * ⚠️ O service NÃO tem cache (o da rota ficou lá, por instância de plugin).
 * Aqui isso é o certo: o job roda 1×/dia e paga o cálculo inteiro, que é
 * barato, em troca de nunca servir número velho.
 *
 * @return {Object} o shape de sanitizarInsumos(), porque fecha por ela.
 *   Pode lançar se o banco estiver indisponível (db.prepare /
 *   getUnifiedActivities) — quem chama é runTreinoIa, que roda em try/catch.
 */
function montarInsumos(db) {
  const insumos = {
    ctl: null, atl: null, tsb: null, tendenciaPeso: null, limiares: null,
    execucaoReal: null, aderencia: null, prontidao: null, estadoTreino: null,
  };
  const u = lerUserPayload(db);
  if (!u) return insumos;

  // #287 — o FORMATO real, independente de fcMax: é contagem e duração, não
  // intensidade. Fica fora do bloco de carga de propósito — um atleta sem
  // data de nascimento continua tendo hábito mensurável.
  {
    const { items } = getUnifiedActivities(db, JANELA_INSUMOS_DIAS);
    insumos.execucaoReal = ActivityStats.executionShape(items);

    // #288 — ADERÊNCIA ao plano que está sendo substituído. É o laço que não
    // existia: sem ela, um atleta que cumpre 60% do prescrito recebia o mesmo
    // volume de novo, para sempre. O denominador certo é o plano ATIVO, lido
    // antes da transação que o desativa.
    const ativo = lerCacheAtivo(db);
    if (ativo) {
      try {
        const corte = Utils.dataLocalISO(new Date(Date.now() - 28 * 86400000));
        const janela = items.filter((a) => (a.data || '') >= corte);
        const d = WeightStats.adherenceDisplay(JSON.parse(ativo.payload), janela, 4);
        if (d.ok) insumos.aderencia = { pct: d.pct, planejado: d.planejado, realizado: d.realizado };
      } catch (_) { /* payload corrompido não derruba a geração */ }
    }
  }

  // #288 — prontidão e estado de treino da Garmin. Independentes de fcMax:
  // são leitura do relógio, não cálculo nosso.
  {
    const corte7 = Utils.dataLocalISO(new Date(Date.now() - 7 * 86400000));
    const pront = db.prepare(
      'SELECT data, score, level FROM garmin_training_readiness WHERE data >= ? ORDER BY data DESC').all(corte7);
    insumos.prontidao = Fatigue.readinessWindow(pront, 7);

    const status = db.prepare(
      'SELECT data, status_label FROM garmin_training_status WHERE data >= ? ORDER BY data DESC').all(corte7);
    insumos.estadoTreino = Fatigue.trainingStatusWindow(status, 7);
  }

  // FCM pela MESMA função que o resto do app (#291): Metrics.calcFCMax usa
  // `u.fcMax` quando existe e cai em 220−idade quando não.
  //
  // Até 15/12/2026 isto exigia `u.fcMax` cru, e o comentário aqui recusava a
  // estimativa dizendo que "o job inventaria um número que o botão não usa".
  // A premissa era FALSA, e custou caro: `fcMax` nunca é gravado (não há campo
  // em formulário nenhum, só a whitelist em routes/profile.js:53), então a
  // condição era falsa SEMPRE — 6 dos 7 planos existentes foram gerados sem
  // CTL/ATL/TSB. E o botão também não usava `calcFCMax`: passava `u.fcMax` cru
  // e mandava zeros. Quem usa a estimativa é todo o resto — Insights,
  // Sugestão de Treino, Desempenho, relatório. O Treino IA era a exceção.
  //
  // Sem `dataNascimento` a estimativa é `null` e as três linhas continuam
  // ausentes do prompt, que é o comportamento certo: a ausência da linha não
  // mente, "CTL: 0" mentiria.
  const fcMax = Metrics.calcFCMax(u);
  if (Number.isFinite(fcMax) && fcMax > 0) {
    const { items } = getUnifiedActivities(db, JANELA_INSUMOS_DIAS);
    const m = Metrics.calcTSBMetrics(items, fcMax);
    insumos.ctl = m.ctl;
    insumos.atl = m.atl;
    insumos.tsb = m.tsb;

    // #289 — os limiares calibrados, que até aqui eram sempre null no job.
    // Depende do MESMO fcMax, por isso vive dentro deste bloco: sem FCM o
    // percentil de TSS não significa nada. Falha de cálculo não derruba a
    // geração — o plano sai sem a linha de limiar, como saía antes.
    try {
      const c = calcularCalibracao(db, fcMax);
      insumos.limiares = {
        zonaAltaMinPct: c.zonaAltaMinPct,
        tssRecuperacaoIgnorada: c.tssRecuperacaoIgnorada,
        tsbSobrecarga: c.tsbSobrecarga,
        fallback: c.fallback,
      };
    } catch (_) { /* segue sem limiares, como antes da #289 */ }
  }

  // Shape da tabela (data/peso/tipo) já é o que dailyWeights espera de
  // Storage.getWeights() — filtra tipo='atual' lá dentro.
  const pesos = db.prepare('SELECT data, peso, tipo FROM weights ORDER BY data ASC').all();
  const analise = WeightStats.weightAnalysis(u, pesos);
  if (analise && analise.ok) {
    insumos.tendenciaPeso = { taxaKgSem: analise.taxaKgSem, msg: analise.msg };
  }

  // Fecha pela mesma sanitização do body: um NaN/Infinity vindo de uma
  // regressão degenerada, ou uma msg que cresça lá em weight-stats, não
  // passa daqui para o prompt.
  return sanitizarInsumos(insumos);
}

/**
 * Já existe plano gerado no dia local de `agora`? É o guard de duplicata do
 * job automático (#136), e é PERSISTENTE de propósito: o tick do scheduler
 * passa duas vezes dentro da hora do job (:00 e :30), então um Set em
 * memória — padrão dos outros jobs — não sobreviveria a um restart entre os
 * dois slots e geraria um segundo plano (e uma segunda chamada de IA). Mesmo
 * raciocínio pelo qual o digest de push consulta a tabela push_sent em vez
 * de guardar estado em memória.
 *
 * Olha a ÚLTIMA linha inserida (maior id), não a linha ativa: reativar um
 * plano antigo do histórico move o `ativo=1` para trás no tempo e faria um
 * guard baseado em `ativo` liberar outra geração no mesmo dia.
 */
function planoGeradoHoje(db, agora = new Date()) {
  const row = db.prepare('SELECT gerado_em FROM weekly_training_plans ORDER BY id DESC LIMIT 1').get();
  if (!row) return false;
  const d = dataDeTimestampSqlite(row.gerado_em);
  if (!d) return false;
  return diaLocalKey(d) === diaLocalKey(agora);
}

/**
 * O plano ATIVO cobre a semana de `agora`? (#160)
 *
 * Olha as DATAS dentro do payload, não o `gerado_em`: é a pergunta que
 * interessa ("tenho plano para esta semana?"), e é a mesma que a UI faz para
 * decidir se ainda pode rotular o plano como ATUAL. Compara com
 * Utils.segundaDaSemanaISO, a mesma função que atribuirDatas usou para gravar.
 *
 * É este o guard do job diário desde a #160: `planoGeradoHoje` sozinho fazia o
 * job tentar uma vez por semana e, falhando, deixar a semana inteira sem plano
 * (aconteceu em 2026-11-09). Os dois guards convivem — este responde "a semana
 * já está coberta?", aquele evita gerar duas vezes no mesmo dia.
 */
function planoCobreSemanaAtual(db, agora = new Date()) {
  const row = lerCacheAtivo(db);
  if (!row) return false;
  try {
    const primeiroDia = JSON.parse(row.payload)?.dias?.[0]?.data;
    return typeof primeiroDia === 'string' && primeiroDia === Utils.segundaDaSemanaISO(agora);
  } catch (_) {
    // Payload corrompido conta como "não cobre": melhor o job tentar gerar um
    // plano novo do que ficar travado por uma linha ilegível.
    return false;
  }
}

// Quantas tentativas falhas guardar. Não é dado de produto — é trilha de
// diagnóstico, e 50 cobre meses de falhas semanais sem a tabela crescer.
const TENTATIVAS_LIMITE = 50;

/**
 * Registra uma tentativa FALHA da geração automática (#160).
 *
 * Para diagnóstico apenas: nenhuma tela lê esta tabela (decisão de produto).
 * Existe porque antes a falha vivia só no journal do systemd, cuja leitura
 * exige senha. Nunca lança — falhar ao registrar a falha não pode derrubar o
 * job nem mascarar o erro original.
 */
function registrarTentativaFalha(db, { erro, detalhe } = {}) {
  try {
    db.prepare('INSERT INTO weekly_plan_tentativas (erro, detalhe) VALUES (?, ?)')
      .run(String(erro || 'erro sem mensagem').slice(0, 300),
           detalhe == null ? null : String(detalhe).slice(0, 2000));
    db.prepare(`DELETE FROM weekly_plan_tentativas WHERE id NOT IN (
                  SELECT id FROM weekly_plan_tentativas ORDER BY id DESC LIMIT ?)`)
      .run(TENTATIVAS_LIMITE);
  } catch (_) { /* trilha de diagnóstico é best-effort, por definição */ }
}

function lerTentativasFalhas(db, limite = 10) {
  return db.prepare('SELECT id, quando, erro, detalhe FROM weekly_plan_tentativas ORDER BY id DESC LIMIT ?')
    .all(Math.max(1, Math.min(TENTATIVAS_LIMITE, Number(limite) || 10)));
}

// Mesma trava de "promessa em voo" usada em performance-analysis.js (#26):
// chamada de IA paga/cotada, acionável manualmente pelo usuário — duplo
// toque ou retry do frontend não deve disparar 2 chamadas concorrentes.
// Com chamadas concorrentes, a segunda recebe o resultado da primeira
// (aceitável aqui — app single-user, janela de poucos segundos).
let emVoo = null;

/**
 * @throws {Error} com .cascata (de gerarAnalise) quando a geração falha. Desde
 *   a #159 o parseRespostaIA entra na cascata como validador, então uma resposta
 *   fora de formato aparece como item `motivo: 'resposta_invalida'` (com o
 *   `bruto` daquele candidato) dentro de .cascata, em vez de virar um erro solto
 *   com .bruto na raiz. Quem chama decide (a rota devolve 502 + cache antigo).
 * @return {Object} a linha ativa já atualizada (mesmo shape de lerCacheAtivo())
 */
async function gerarEArmazenarPlano(db, { perfil, insumos }) {
  if (emVoo) return emVoo;

  emVoo = (async () => {
    // parseRespostaIA vai como validador: um candidato cuja resposta não
    // parseia é descartado e a cascata tenta o próximo (#159). Sem isso, um
    // único JSON malformado queimava as 4 tentativas e o job de segunda não
    // gerava plano nenhum. O parse roda 2× (aqui e na linha de baixo) — é
    // função pura sobre ~5 KB, e manter o retorno da cascata como texto evita
    // mudar o contrato que a Análise de Performance e o relatório mensal usam.
    //
    // O closure é o que leva o `perfil` até o validador: é dele que saem as
    // checagens de agenda (dia indisponível, dia do longão), e sem elas o
    // validador só olhava a FORMA da resposta, nunca se o plano servia a este
    // atleta.
    //
    // `{ json: true }` pede saída estruturada aos dois provedores. Esta é a
    // única chamada do app que a usa: a Análise de Performance e a análise
    // mensal dependem de tolerar texto livre (caem para o bruto) e quebrariam
    // se herdassem o modo JSON. O regex de extração e o normalizarDiaSemana
    // continuam como cinto-e-suspensório — deixam é de ser a única garantia,
    // que é o que tornou a #159 possível.
    const validar = (t) => parseRespostaIA(t, perfil);
    const { texto, provider, model, tentativasFalhas, uso, usoDescartado, posicaoNaFila, filaTamanho } =
      await gerarAnalise(montarPrompt({ perfil, insumos }), validar, { json: true });
    const { objetivo, dias: diasSemData } = parseRespostaIA(texto, perfil);
    const dias = atribuirDatas(diasSemData);
    const payload = JSON.stringify({ objetivo, dias, perfil, insumos, provider, model });

    const txn = db.transaction(() => {
      db.prepare('UPDATE weekly_training_plans SET ativo = 0 WHERE ativo = 1').run();
      db.prepare('INSERT INTO weekly_training_plans (ativo, payload, gerado_em) VALUES (1, ?, CURRENT_TIMESTAMP)').run(payload);
      podarHistorico(db);   // #137 — teto dentro da MESMA transacao da insercao
    });
    txn();

    const row = lerCacheAtivo(db);
    // #163 — carona das tentativas falhas que a cascata atravessou ANTES de
    // acertar. Não vai para o banco: é só para o chamador logar (o scheduler
    // tem logger, o service não). Sem isto, um provedor morto fica invisível
    // enquanto o fallback segura a feature.
    if (row && tentativasFalhas && tentativasFalhas.length) row.tentativasFalhas = tentativasFalhas;
    // #290 — mesma carona das tentativas falhas, e pelo mesmo motivo: não vai
    // para o banco, é só para o chamador logar. Sem isto não há como saber
    // quanto a feature consome, nem perceber um prompt que cresceu — e este
    // prompt cresceu com a #288.
    if (row) row.custoIA = { uso, usoDescartado, posicaoNaFila, filaTamanho };
    return row;
  })();

  try {
    return await emVoo;
  } finally {
    emVoo = null;
  }
}

module.exports = {
  DIAS_SEMANA, ZONA_IDS, TIPOS,
  montarPrompt, parseRespostaIA, atribuirDatas, lerCacheAtivo, lerHistorico, gerarEArmazenarPlano,
  ativarPlano, excluirPlano, limparHistorico, favoritarPlano, podarHistorico,
  HIST_LIMIT_DEFAULT, TETO_NAO_FAVORITOS,
  lerPerfilTreinoIa, sanitizarInsumos, montarInsumos, planoGeradoHoje,
  planoCobreSemanaAtual, registrarTentativaFalha, lerTentativasFalhas, TENTATIVAS_LIMITE,
};
