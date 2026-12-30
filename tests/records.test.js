'use strict';
// Testes unitários de js/core/records.js (Issue #72 item 2) — formatação de
// valores de PR por type_id e montagem da lista de recordes. Lógica pura.
// (Usa toLocaleString/toLocaleDateString 'pt-BR' — Node tem ICU completo.)
const test = require('node:test');
const assert = require('node:assert');
const { loadCore, loadUtils } = require('./core-load.js');

// Utils ANTES: a linha "Passeio mais longo em tempo" usa
// Utils.fmtDuracaoCurta, que é a formatação padronizada na #188 — o mesmo
// módulo que o browser e o headless do PDF carregam antes do records.js.
loadUtils();
const { Records } = loadCore('records.js');
const daysAgo = n => new Date(Date.now() - n * 86400000).toISOString().slice(0, 10);

test('formatValue: ciclismo (type 8 distância, type 9 elevação)', () => {
  assert.equal(Records.formatValue(8, 42000, 'cycling'), '42,0 km');
  assert.equal(Records.formatValue(9, 1234, 'cycling'), '1.234 m');
});

test('formatValue: velocidade, cadência, tempo 40km, passos', () => {
  assert.equal(Records.formatValue(5, 10, 'cycling'), '36,0 km/h'); // 10 m/s × 3.6
  assert.equal(Records.formatValue(10, 95.4), '95 rpm');
  assert.equal(Records.formatValue(11, 3661), '1:01:01'); // h:mm:ss
  assert.equal(Records.formatValue(12, 15000), '15.000 passos');
});

test('formatValue: nulo → travessão; type 8 fora de ciclismo vira tempo', () => {
  assert.equal(Records.formatValue(8, 42000, null), '11h40m'); // sem ciclismo → formato de tempo
  assert.equal(Records.formatValue(8, 3661, 'running'), '1h01m');
  assert.equal(Records.formatValue(5, null), '—');
});

test('personalRecords: sem PRs e sem sintéticos → ok:false', () => {
  assert.deepEqual(Records.personalRecords([], null, null), { ok: false, linhas: [], total: 0, temNovo: false });
});

test('personalRecords: PR nativo de ciclismo (type 8) formatado e marcado como novo', () => {
  const r = Records.personalRecords(
    [{ type_id: 8, valor: 42000, activity_type: 'cycling', activity_name: 'Pedal longo', pr_date: daysAgo(10) }],
    null, null,
  );
  assert.equal(r.ok, true);
  assert.equal(r.total, 1);
  assert.equal(r.temNovo, true); // pr_date há 10 dias < 30
  assert.equal(r.linhas.length, 1);
  const l = r.linhas[0];
  assert.equal(l.label, 'Maior distância (ciclismo)'); // override de ciclismo p/ type 8
  assert.equal(l.valor, '42,0 km');
  assert.equal(l.sintetica, false);
  assert.equal(l.isNew, true);
  assert.match(l.meta, /Pedal longo/);
});

test('personalRecords: filtra type_ids não permitidos e type 8/9 de corrida', () => {
  const r = Records.personalRecords([
    { type_id: 5, valor: 10, activity_type: 'cycling' },            // não está em ALLOWED (8,9,11)
    { type_id: 8, valor: 1000, activity_type: 'running' },          // type 8 mas não ciclismo
    { type_id: 8, valor: 50000, activity_type: 'cycling', pr_date: daysAgo(100) },
  ], null, null);
  assert.equal(r.total, 1); // só o type 8 de ciclismo sobrevive
  assert.equal(r.linhas.length, 1);
  assert.equal(r.temNovo, false); // o válido tem 100 dias
});

test('personalRecords: linhas sintéticas (semanal + VO2máx) sem PRs nativos', () => {
  const r = Records.personalRecords(
    [],
    { max: { value: 52.4, date: daysAgo(40) } },   // dentro dos 6 meses (#277)
    { elevacao: { value: 500, weekStart: '2026-01-05' }, distancia: { value: 120000, weekStart: '2026-01-05' } },
  );
  assert.equal(r.ok, true);
  assert.equal(r.total, 3); // elevação + distância + vo2max
  const labels = r.linhas.map(l => l.label);
  // "numa semana" e não "semanal" (#275): a irmã nativa é "num pedal", e a
  // janela no rótulo é o que impede a vizinhança de parecer duplicata.
  assert.ok(labels.includes('Maior elevação numa semana'));
  assert.ok(labels.includes('Maior distância numa semana'));
  assert.ok(labels.includes('Melhor VO2máx estimado'));
  assert.ok(r.linhas.every(l => l.sintetica === true));
  const vo2 = r.linhas.find(l => l.label === 'Melhor VO2máx estimado');
  assert.equal(vo2.valor, '52 mL/kg/min');
  const dist = r.linhas.find(l => l.label === 'Maior distância numa semana');
  assert.equal(dist.valor, '120,0 km');
});

/* ── Recordes por passeio (v2.12.57) ─────────────────────────────────── */

// Resposta completa de /api/activities/ride-records. 8 m/s = 28,8 km/h.
//
// ⚠️ A potência usa data RELATIVA (`daysAgo`) e as outras, fixa. Não é
// inconsistência: desde o #277 a potência é tema de DISPOSITIVO e some depois de
// 6 meses, então data fixa no passado faria este arquivo decair sozinho com o
// tempo real — o teste passaria hoje e cairia em abril sem ninguém mexer em
// nada. As demais linhas não têm teto de idade, e data fixa ali é o que permite
// cravar o formato exato de `meta`.
const RIDE_REC = {
  velMedia:     { value: 8.0,   nome: 'Serra do Japi', data: '2026-06-01' },
  duracao:      { value: 14400, nome: 'Volta longa',   data: '2026-05-10' },
  potencia:     { value: 184.6, nome: 'Intervalado',   data: daysAgo(20) },
  calorias:     { value: 1450.7, nome: 'Rapha 500',    data: '2026-03-15' },
  mesDistancia: { value: 412700, mes: '2026-03' },
  pisoKm: 10,
};

/** Acha uma linha pelo rótulo (mais legível que indexar a lista reordenada). */
const por0 = (r, label) => r.linhas.find(l => l.label === label);

test('personalRecords: as cinco linhas de recorde por passeio', () => {
  const r = Records.personalRecords([], null, null, RIDE_REC);
  assert.equal(r.ok, true, 'rideRec sozinho já basta para o card existir');
  assert.equal(r.total, 5);
  assert.ok(r.linhas.every(l => l.sintetica === true && l.sport === ''),
    'calculadas nunca levam selo de ESPORTE: dependeria de activity_type, que elas não têm');
  // O "Novo!" mudou de regra no #278: vale para calculada também, pela data.
  assert.equal(por0(r, 'Melhor potência média (10 km+)').isNew, true, 'bateu há 20 dias');
  assert.equal(por0(r, 'Melhor velocidade média (10 km+)').isNew, false, 'jun/2026 não está nos 30 dias');

  const por = Object.fromEntries(r.linhas.map(l => [l.label, l]));

  const vel = por['Melhor velocidade média (10 km+)'];
  assert.ok(vel, 'o piso vai no RÓTULO, para o critério não parecer arbitrário');
  assert.equal(vel.valor, '28,8 km/h', 'm/s → km/h, mesma conta do formatValue(5, …)');
  assert.equal(vel.meta, 'Serra do Japi · 01 de jun. de 2026', 'mesmo fmtDataBr das nativas');

  assert.equal(por['Passeio mais longo em tempo'].valor, '4h00');
  assert.equal(por['Melhor potência média (10 km+)'].valor, '185 W');
  assert.equal(por['Mais calorias num passeio'].valor, '1.451 kcal');

  const mes = por['Mês recorde de distância'];
  assert.equal(mes.valor, '412,7 km');
  assert.equal(mes.meta, 'Mês de mar 2026', 'mês não tem dia — não inventa o dia 1º');
});

test('personalRecords: o piso do rótulo vem da resposta, não é cravado', () => {
  const r = Records.personalRecords([], null, null,
    { velMedia: { value: 8.0, nome: 'X', data: '2026-06-01' }, pisoKm: 25 });
  assert.equal(r.linhas[0].label, 'Melhor velocidade média (25 km+)');
});

test('personalRecords: rideRec ausente, null ou vazio não gera linha nem quebra', () => {
  const semana = { distancia: { value: 120000, weekStart: '2026-01-05' } };
  for (const rr of [undefined, null, {}, { velMedia: null, duracao: null }]) {
    const r = Records.personalRecords([], null, semana, rr);
    assert.equal(r.total, 1, 'só a linha semanal');
    assert.equal(r.linhas.length, 1);
  }
  // E sem NADA segue devolvendo ok:false, como antes.
  assert.equal(Records.personalRecords([], null, null, {}).ok, false);
});

test('personalRecords: ordem — por JANELA primeiro, tema depois (#276)', () => {
  // Era `sinteticas.concat(nativas)`: a nativa "maior distância (ciclismo)",
  // que é POR PASSEIO, caía depois das semanais e do VO2máx — longe das irmãs.
  // O pedido do usuário foi explícito na ordem: "velocidade média, potência
  // média, maior elevação, maior distância, maior elevação semanal, maior
  // distância semanal" — tudo que é por passeio junto, período depois.
  const r = Records.personalRecords(
    [{ type_id: 8, valor: 182000, activity_type: 'cycling', activity_name: 'Longão', pr_date: '2026-02-01' },
     { type_id: 9, valor: 1108, activity_type: 'road_biking', activity_name: 'Serra', pr_date: '2026-03-22' },
     { type_id: 11, valor: 6683, activity_type: 'cycling', activity_name: 'Prova', pr_date: '2026-05-24' }],
    { max: { value: 52.4, date: daysAgo(40) } },
    { elevacao: { value: 500, weekStart: '2026-01-05' }, distancia: { value: 120000, weekStart: '2026-01-05' } },
    RIDE_REC,
  );
  assert.deepEqual(r.linhas.map(l => l.label), [
    // janela 'passeio', na ordem dos temas
    'Melhor velocidade média (10 km+)',
    'Melhor potência média (10 km+)',
    'Passeio mais longo em tempo',
    'Mais calorias num passeio',
    'Maior elevação num pedal',          // NATIVA, junto das outras de passeio
    'Maior distância (ciclismo)',        // NATIVA
    // janela '40km'
    '40 km mais rápido (pedal)',         // NATIVA
    // janela 'semana'
    'Maior elevação numa semana',
    'Maior distância numa semana',
    // janela 'mes'
    'Mês recorde de distância',
    // janela 'historico'
    'Melhor VO2máx estimado',
  ]);
  assert.equal(r.total, 11, 'o contador conta o que foi para a tela');
});

test('personalRecords: tema+janela saem no contrato, para o render poder agrupar', () => {
  const r = Records.personalRecords(
    [{ type_id: 9, valor: 1108, activity_type: 'road_biking', activity_name: 'Serra', pr_date: '2026-03-22' }],
    null, { elevacao: { value: 500, weekStart: '2026-01-05' } },
  );
  const nativa = por0(r, 'Maior elevação num pedal');
  const calc   = por0(r, 'Maior elevação numa semana');
  assert.equal(nativa.tema, 'elevacao');   assert.equal(nativa.janela, 'passeio');
  assert.equal(calc.tema,   'elevacao');   assert.equal(calc.janela, 'semana');
  assert.equal(r.total, 2, 'MESMO tema, janelas diferentes: não é duplicata, as duas ficam');
});

test('colisão de tema+janela (#414): vence o MELHOR VALOR, não a origem', () => {
  /* ⚠️ Este caso mudou de significado na v2.12.121. Antes afirmava "a nativa
     vence e a calculada some", e a colisão que ele dizia fabricar NÃO existia:
     passava a distância por `weeklyRec`, cuja janela é 'semana' e por isso nunca
     colidiu com a nativa de passeio. A primeira colisão real nasceu quando a
     distância por passeio passou a ser calculada (#414) — e a regra antiga daria
     o PIOR resultado: a nativa da Garmin sincroniza 1x/dia às 7h, a calculada vem
     do banco local atualizado a cada 30 min, então a nativa velha suprimiria a
     calculada correta. */
  const nativa8 = { type_id: 8, valor: 182000, activity_type: 'cycling', activity_name: 'Longão', pr_date: daysAgo(5) };
  const semNativa = Records.personalRecords([], null, null, RIDE_REC);
  const comNativa = Records.personalRecords([nativa8], null, null, RIDE_REC);

  // O mês de distância tem janela 'mes' e NÃO colide com a nativa de passeio.
  assert.ok(por0(semNativa, 'Mês recorde de distância'), 'sem nativa, a calculada aparece');
  assert.ok(por0(comNativa, 'Mês recorde de distância'), 'janela diferente: segue aparecendo');
  assert.equal(comNativa.total, semNativa.total + 1, 'a nativa SOMA quando não há colisão');

  const distPasseio = (r) => r.linhas.filter(l => l.tema === 'distancia' && l.janela === 'passeio');
  const comDist = (m) => Object.assign({}, RIDE_REC, { distancia: { value: m, nome: 'Century', data: daysAgo(1) } });

  // 1. Nativa MAIOR: ela fica, e a calculada some — o recorde é o da nativa.
  const rNativaMaior = Records.personalRecords([nativa8], null, null, comDist(100200));
  assert.equal(distPasseio(rNativaMaior).length, 1, 'uma só linha');
  assert.equal(distPasseio(rNativaMaior)[0].sintetica, false, 'nativa de 182 km fica');

  /* 2. O CASO MEDIDO em 25/12/2026: nativa de 82,51 km (sync das 7h) contra um
        passeio de 100,2 km do mesmo dia, que terminou depois. A calculada tem de
        vencer — era exatamente o recorde que não aparecia. */
  const nativaVelha = { type_id: 8, valor: 82512.92, activity_type: 'cycling', activity_name: 'Antigo', pr_date: daysAgo(30) };
  const rCalcMaior = Records.personalRecords([nativaVelha], null, null, comDist(100200));
  const linhas = distPasseio(rCalcMaior);
  assert.equal(linhas.length, 1, 'uma só linha, nunca o mesmo recorde duas vezes');
  assert.equal(linhas[0].sintetica, true, 'a CALCULADA de 100,2 km vence a nativa velha');
  assert.match(linhas[0].valor, /100,2 km/, 'e mostra o número certo');

  // 3. Empate mantém a nativa: ela carrega o selo de ESPORTE, a calculada não.
  const rEmpate = Records.personalRecords([nativaVelha], null, null, comDist(82512.92));
  assert.equal(distPasseio(rEmpate)[0].sintetica, false, 'empate fica com a nativa');

  // 4. O contador acompanha: colisão resolvida nunca soma duas linhas.
  assert.equal(rCalcMaior.total, rCalcMaior.linhas.length, 'total == linhas exibidas');
});

test('elevação por passeio (#418) colide com o type 9 e resolve pelo valor', () => {
  /* A segunda colisão real do card. A primeira (distância) provou a regra; esta
     prova que ela vale para OUTRO tema — se a resolução tivesse sido escrita
     grudada no type 8, passaria aqui. */
  const nativa9 = (m) => ({ type_id: 9, valor: m, activity_type: 'road_biking', activity_name: 'Jaraguá', pr_date: daysAgo(40) });
  const comElev = (m) => Object.assign({}, RIDE_REC, { elevacao: { value: m, nome: 'Serra', data: daysAgo(1) } });
  const elevPasseio = (r) => r.linhas.filter(l => l.tema === 'elevacao' && l.janela === 'passeio');

  // Nativa maior: fica a nativa.
  const rNativa = Records.personalRecords([nativa9(1251)], null, null, comElev(423));
  assert.equal(elevPasseio(rNativa).length, 1, 'uma só linha');
  assert.equal(elevPasseio(rNativa)[0].sintetica, false, 'nativa de 1.251 m fica');

  // Calculada maior (o caso que a issue existe para evitar): vence a calculada.
  const rCalc = Records.personalRecords([nativa9(1108)], null, null, comElev(1400));
  assert.equal(elevPasseio(rCalc)[0].sintetica, true, 'a calculada de 1.400 m vence a nativa velha');
  assert.match(elevPasseio(rCalc)[0].valor, /1\.400 m/, 'e mostra o número certo, com separador pt-BR');
});

/* ── Teto de idade dos temas de dispositivo (#277) ───────────────────── */

test('VO2máx e potência somem quando passam de 6 meses', () => {
  // O motivo do pedido tem evidência em produção: o type 12 tem pr_date de
  // 2022-07-16. Recorde medido por aparelho que saiu do setup não é conquista,
  // é lembrança de hardware.
  const antigo = Records.personalRecords([], { max: { value: 52.4, date: daysAgo(200) } }, null,
    Object.assign({}, RIDE_REC, { potencia: { value: 184.6, nome: 'Intervalado', data: daysAgo(400) } }));
  const labels = antigo.linhas.map(l => l.label);
  assert.ok(!labels.includes('Melhor VO2máx estimado'), 'VO2 de 200 dias: fora');
  assert.ok(!labels.includes('Melhor potência média (10 km+)'), 'potência de 400 dias: fora');
  assert.equal(antigo.total, labels.length, 'o contador acompanha a ocultação');
  assert.ok(labels.includes('Mais calorias num passeio'),
    'o teto vale SÓ para tema de dispositivo — caloria de mar/2026 continua');
});

test('o teto não é "sempre esconde": dentro de 6 meses, fica', () => {
  const r = Records.personalRecords([], { max: { value: 52.4, date: daysAgo(170) } }, null, null);
  assert.ok(por0(r, 'Melhor VO2máx estimado'), '170 dias < 6 meses');
});

test('sem data não se afirma que está velho — a linha fica', () => {
  // Ausência de data é dado faltando, não prova de antiguidade. Esconder aqui
  // seria o inverso do erro que a regra evita.
  const r = Records.personalRecords([], { max: { value: 52.4, date: null } }, null, null);
  assert.ok(por0(r, 'Melhor VO2máx estimado'), 'VO2 sem data continua visível');
});

/* ── O selo "Novo!" nas calculadas (#278) ────────────────────────────── */

test('"Novo!" vale para linha calculada, pela data dela', () => {
  const r = Records.personalRecords([], null,
    { elevacao: { value: 500, weekStart: daysAgo(3) }, distancia: { value: 120000, weekStart: daysAgo(90) } },
    null);
  assert.equal(por0(r, 'Maior elevação numa semana').isNew, true,  'semana de 3 dias atrás');
  assert.equal(por0(r, 'Maior distância numa semana').isNew, false, 'semana de 90 dias atrás');
});

test('o mês recorde NUNCA leva "Novo!" — não tem dia para comparar', () => {
  const mesAtual = new Date().toISOString().slice(0, 7);
  const r = Records.personalRecords([], null, null,
    { mesDistancia: { value: 412700, mes: mesAtual }, pisoKm: 10 });
  const mes = por0(r, 'Mês recorde de distância');
  assert.equal(mes.isNew, false,
    'mesmo sendo o mês CORRENTE: inventar o dia 1º para caber nos 30 dias daria falsa precisão');
});

test('temNovo olha a lista inteira, não só as nativas', () => {
  // Antes era `nativas.some(...)`: um recorde calculado batido ontem não
  // acendia a mensagem "Você bateu um recorde nos últimos 30 dias".
  const r = Records.personalRecords([], null, { elevacao: { value: 500, weekStart: daysAgo(1) } }, null);
  assert.equal(r.temNovo, true, 'sem nenhuma nativa, só com calculada recente');
});

test('data em formato de PR da Garmin (com T e fração) é aceita no selo', () => {
  // É o formato REAL da tabela: '2026-05-24T12:18:27.0'. O sino de notificações
  // concatenava 'T12:00:00' nessa string e produzia Invalid Date — nunca
  // notificou recorde nenhum (#267).
  const hojeT = `${daysAgo(2)}T12:18:27.0`;
  const r = Records.personalRecords(
    [{ type_id: 8, valor: 182000, activity_type: 'cycling', activity_name: 'Longão', pr_date: hojeT }],
    null, null, null);
  assert.equal(r.linhas[0].isNew, true, 'o parser do módulo corta no T, e isso vale para o sino também');
  assert.equal(typeof Records.parseIsoDate, 'function', 'exportado para o sino usar a MESMA conta');
  assert.ok(Records.parseIsoDate('2026-05-24T12:18:27.0') instanceof Date);
  // O parser corta no PRIMEIRO T e valida o que sobra, então até a string que o
  // sino montava ('…27.0T12:00:00') vira data — é justamente por isso que passar
  // o sino por aqui conserta o bug em vez de só mascará-lo.
  assert.equal(Records.parseIsoDate('2026-05-24T12:18:27.0' + 'T12:00:00').getFullYear(), 2026);
  assert.equal(Records.parseIsoDate('qualquer coisa'), null, 'lixo continua sendo null');
});

test('duas NATIVAS do mesmo par tema+janela: fica a melhor (#275)', () => {
  // O caso REAL de produção, medido em 13/12/2026: a Garmin guarda um PR por
  // `activity_type`, então havia DOIS type 11 sob o rótulo idêntico "40 km mais
  // rápido (pedal)" — 1:51:23 em `cycling` e 1:42:24 em `road_biking`. A tela
  // mostrava o mesmo recorde duas vezes com números diferentes. Era esta a
  // duplicata do pedido, e ela é entre duas nativas.
  const r = Records.personalRecords([
    { type_id: 11, valor: 6683.87, activity_type: 'cycling',     activity_name: 'São Paulo Ciclismo',        pr_date: '2026-05-24' },
    { type_id: 11, valor: 6144.26, activity_type: 'road_biking', activity_name: 'São Paulo Ciclismo de rua', pr_date: '2026-12-08' },
  ], null, null, null);
  assert.equal(r.total, 1, 'uma linha só');
  assert.equal(r.linhas[0].valor, '1:42:24', 'o MENOR tempo é o recorde — manter o maior exibiria o pior resultado');
  assert.equal(r.linhas[0].sport, 'Ciclismo estrada', 'e leva o esporte da que ficou');
});

test('no tema em que MAIOR é melhor, o desempate inverte', () => {
  const r = Records.personalRecords([
    { type_id: 8, valor: 82512, activity_type: 'cycling',     activity_name: 'Menor', pr_date: '2026-05-24' },
    { type_id: 8, valor: 97000, activity_type: 'road_biking', activity_name: 'Maior', pr_date: '2026-02-01' },
  ], null, null, null);
  assert.equal(r.total, 1);
  assert.equal(r.linhas[0].valor, '97,0 km', 'distância: fica a maior, mesmo sendo a mais antiga');
});

test('o sino não pode montar data por concatenação — a classe do BUG-105', () => {
  // Guarda ESTÁTICA e escopada às duas funções que lidam com data da GARMIN.
  // `iso + 'T12:00:00'` segue idioma legítimo no resto do arquivo — em
  // `_proximoPasseio` a data vem de `Storage.getRides()` e de
  // `Utils.dataLocalISO()`, que são date-only. O que não pode é fazer isso com
  // a data da tabela de PRs, que carrega hora: a v2.12.61 consertou o filtro e
  // DEIXOU o formatador, e o sino voltou a tocar exibindo "em Invalid Date."
  const fs = require('node:fs');
  const path = require('node:path');
  const { semComentarios } = require('./sem-comentarios.js');
  const src = semComentarios(
    fs.readFileSync(path.join(__dirname, '..', 'js', 'notifications.js'), 'utf8'));

  /** Corpo de uma função nomeada até a próxima declaração no mesmo nível. */
  const corpoDe = (nome) => {
    const i = src.indexOf(`function ${nome}(`);
    assert.ok(i > 0, `${nome} sumiu de js/notifications.js — reavalie esta guarda`);
    const fim = src.indexOf('\n  function ', i + 1);
    return src.slice(i, fim < 0 ? undefined : fim);
  };

  const fmt = corpoDe('_fmtDate');
  assert.ok(/includes\(['"]T['"]\)\s*\?/.test(fmt),
    '_fmtDate tem de checar se a string já traz hora antes de concatenar');
  assert.ok(/parseIsoDate/.test(fmt),
    '_fmtDate tem de usar o parser do core, que é a mesma conta do card');
  assert.equal((fmt.match(/\+\s*['"]T12:00:00['"]/g) || []).length, 1,
    'só a concatenação do fallback guardado por includes(\'T\')');

  const rec = corpoDe('_recordes');
  assert.equal((rec.match(/\+\s*['"]T12:00:00['"]/g) || []).length, 0,
    '_recordes não pode montar data à mão: as datas dele vêm da tabela de PRs');
  assert.ok(/parseIsoDate/.test(rec), '_recordes filtra pela janela usando o parser do core');
});
