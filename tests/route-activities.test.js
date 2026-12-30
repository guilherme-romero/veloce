'use strict';
/* Integração de /api/activities/*-records.
 *
 * ⚠️ Nenhuma rota de /api/activities tinha teste de integração até aqui — nem
 * o `weekly-records`, que já estava em produção alimentando o card de Recordes.
 * Estes casos fixam as duas, e o que eles protegem é o que um recorde erra em
 * SILÊNCIO: contar uma atividade que não deveria disputar, contar a mesma duas
 * vezes, ou travar o recorde num passeio curto.
 *
 * A lição que o comentário de server/routes/activities.js registra vale aqui: a
 * query antiga do weekly-records filtrava o Strava com o vocabulário de tipo do
 * GARMIN ('cycling', 'road_biking'), e por isso NENHUMA atividade Strava jamais
 * entrava no cálculo — sem erro, sem log. Por isso cada exclusão é testada no
 * vocabulário da sua própria fonte.
 */
const test = require('node:test');
const assert = require('node:assert');
const { buildTestApp, cleanup } = require('./app-harness.js');

let h, cookie;

test.before(async () => {
  h = buildTestApp();
  cookie = h.authCookie();
  await h.app.ready();
});
test.after(async () => { await cleanup(h); });

const inj = (url) => h.app.inject({ method: 'GET', url, headers: { cookie } });
const json = async (url) => JSON.parse((await inj(url)).body);

let seqG = 0, seqS = 0;

/** Insere em garmin_activities. `vel` em m/s, `dist` em metros. */
function garmin(over = {}) {
  const a = Object.assign({
    nome: 'Pedal', tipo: 'cycling', data: '2026-06-01', dist: 30000,
    mov: 3600, vel: 8.0, vmax: null, watts: null, cal: null, ignorada: 0,
  }, over);
  h.app.db.prepare(`INSERT INTO garmin_activities
      (id_garmin, nome, tipo, data_inicio, inicio_local, distancia_m, tempo_mov_s,
       velocidade_avg, velocidade_max, watts_avg, calorias, distancia_ignorada)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(++seqG, a.nome, a.tipo, a.data, a.data + 'T07:00:00',
         a.dist, a.mov, a.vel, a.vmax, a.watts, a.cal, a.ignorada);
  return seqG;
}

/** Insere em strava_activities. Note que lá NÃO existe coluna `calorias`. */
function strava(over = {}) {
  const a = Object.assign({
    nome: 'Pedal Strava', tipo: 'Ride', data: '2026-06-01', dist: 30000,
    mov: 3600, vel: 8.0, vmax: null, watts: null,
  }, over);
  h.app.db.prepare(`INSERT INTO strava_activities
      (id_strava, nome, tipo, data_inicio, inicio_iso, distancia_m, tempo_mov_s,
       velocidade_avg, velocidade_max, watts_avg)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(++seqS, a.nome, a.tipo, a.data, a.data + 'T07:00:00',
         a.dist, a.mov, a.vel, a.vmax, a.watts);
  return seqS;
}

function limpar() {
  for (const t of ['garmin_activities', 'strava_activities', 'activity_links']) {
    h.app.db.prepare(`DELETE FROM ${t}`).run();
  }
}
test.beforeEach(limpar);

/* ── 1. Banco vazio ───────────────────────────────────────────────────── */

test('banco sem atividade: todas as chaves null, sem exceção', async () => {
  const r = await json('/api/activities/ride-records');
  for (const k of ['velMedia', 'distancia', 'elevacao', 'duracao', 'potencia', 'calorias', 'mesDistancia']) {
    assert.strictEqual(r[k], null, `${k} deveria ser null`);
  }
  assert.strictEqual(r.pisoKm, 10, 'o piso vai na resposta pra o rótulo citá-lo');

  const w = await json('/api/activities/weekly-records');
  assert.strictEqual(w.distancia, null);
  assert.strictEqual(w.elevacao, null);
});

/* ── 2. O piso de 10 km ───────────────────────────────────────────────── */

test('o piso de 10 km morde: passeio curto e rápido não vira recorde', async () => {
  garmin({ nome: 'Descida de 5 km', dist: 5000,  mov: 450,  vel: 11.1 });  // 40,0 km/h
  garmin({ nome: 'Treino de 30 km', dist: 30000, mov: 3857, vel: 7.78 });  // 28,0 km/h

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia.nome, 'Treino de 30 km',
    'o passeio de 5 km a 40 km/h não pode ganhar de um treino de 30 km');
  assert.strictEqual(+(r.velMedia.value * 3.6).toFixed(1), 28.0);
  assert.strictEqual(r.velMedia.data, '2026-06-01', 'data vem junto, pro meta do card');
});

test('exatamente 10 km entra — o piso é >=, não >', async () => {
  garmin({ nome: 'Dez km cravados', dist: 10000, vel: 9.0 });
  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia.nome, 'Dez km cravados');
});

test('o piso vale para a potência, e NÃO para duração/calorias/mês', async () => {
  // Curto: tem a maior potência e as maiores calorias, e muita duração.
  garmin({ nome: 'Curto', dist: 4000, mov: 9999, vel: 9.9, watts: 300, cal: 900 });
  garmin({ nome: 'Longo', dist: 50000, mov: 5000, vel: 8.0, watts: 180, cal: 500 });

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.potencia.nome, 'Longo', 'potência é MÉDIA — tem piso');
  assert.strictEqual(r.duracao.nome, 'Curto', 'duração é TOTAL — mais é mais, sem piso');
  assert.strictEqual(r.calorias.nome, 'Curto', 'calorias é TOTAL — sem piso');
  assert.strictEqual(r.duracao.value, 9999);
});

/* ── 3. Exclusões, no vocabulário de cada fonte ──────────────────────── */

test('e-bike/indoor/virtual do Garmin não disputam', async () => {
  for (const tipo of ['virtual_ride', 'indoor_cycling', 'e_bike_fitness']) {
    garmin({ nome: 'Excluído ' + tipo, tipo, dist: 90000, mov: 99999, vel: 20, watts: 999, cal: 9999 });
  }
  garmin({ nome: 'Real', tipo: 'road_biking', dist: 30000, mov: 3600, vel: 8.0, watts: 150, cal: 600 });

  const r = await json('/api/activities/ride-records');
  for (const k of ['velMedia', 'duracao', 'potencia', 'calorias']) {
    assert.strictEqual(r[k].nome, 'Real', `${k} pegou uma atividade excluída`);
  }
  assert.strictEqual(r.mesDistancia.value, 30000, 'o mês também ignora as excluídas');
});

test('VirtualRide/EBikeRide do Strava não disputam — vocabulário do STRAVA', async () => {
  for (const tipo of ['VirtualRide', 'EBikeRide']) {
    strava({ nome: 'Excluído ' + tipo, tipo, dist: 90000, mov: 99999, vel: 20, watts: 999 });
  }
  strava({ nome: 'Ride real', tipo: 'Ride', dist: 30000, mov: 3600, vel: 8.0, watts: 150 });

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia.nome, 'Ride real');
  assert.strictEqual(r.duracao.nome, 'Ride real');
  assert.strictEqual(r.potencia.nome, 'Ride real');
});

/* ── 4. Dedup Garmin ⇄ Strava ────────────────────────────────────────── */

test('atividade linkada não conta duas vezes no mês', async () => {
  const gid = garmin({ nome: 'G', dist: 20000, mov: 3600, vel: 8.0 });
  const sid = strava({ nome: 'S', dist: 20000, mov: 3600, vel: 8.0 });
  h.app.db.prepare('INSERT INTO activity_links (garmin_id, strava_id) VALUES (?, ?)').run(gid, sid);

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.mesDistancia.value, 20000,
    'o lado Strava do link tem de sair da soma — Garmin vence');
  assert.strictEqual(r.velMedia.nome, 'G', 'e o campeão é o lado que ficou');
});

test('Strava SEM link continua entrando', async () => {
  garmin({ nome: 'G devagar', dist: 20000, vel: 6.0 });
  strava({ nome: 'S rápido', dist: 20000, vel: 9.0 });
  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia.nome, 'S rápido');
});

/* ── 5. calorias é só-Garmin ─────────────────────────────────────────── */

test('banco só-Strava: calorias null, as outras quatro preenchidas', async () => {
  strava({ nome: 'Só Strava', dist: 30000, mov: 3600, vel: 8.0, watts: 200 });
  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.calorias, null, 'strava_activities não tem coluna calorias');
  assert.strictEqual(r.velMedia.nome, 'Só Strava');
  assert.strictEqual(r.duracao.nome, 'Só Strava');
  assert.strictEqual(r.potencia.nome, 'Só Strava');
  assert.strictEqual(r.mesDistancia.value, 30000);
});

/* ── 6. Mês recorde ──────────────────────────────────────────────────── */

test('o mês recorde SOMA o mês, e não pega o maior passeio', async () => {
  garmin({ nome: 'Jun a', data: '2026-06-02', dist: 40000 });
  garmin({ nome: 'Jun b', data: '2026-06-20', dist: 40000 });   // junho = 80 km
  garmin({ nome: 'Jul solo', data: '2026-07-10', dist: 70000 }); // julho = 70 km

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.mesDistancia.mes, '2026-06', 'junho soma mais, embora o maior passeio seja de julho');
  assert.strictEqual(r.mesDistancia.value, 80000);
});

/* ── 7. Autenticação ─────────────────────────────────────────────────── */

test('sem cookie, 401 — é rota autenticada como as outras', async () => {
  const res = await h.app.inject({ method: 'GET', url: '/api/activities/ride-records' });
  assert.strictEqual(res.statusCode, 401);
});

/* ── 8. Sanidade do dado: o lixo que o piso não pega ──────────────────── */

test('média maior que a máxima é descartada — o invariante físico', async () => {
  // A atividade real que motivou esta guarda: Garmin 21591570301, 18/01/2026.
  // distancia_m=15300 com tempo_mov_s=317 dá 173 km/h, e a velocidade_max
  // registrada é 7,4 m/s — MENOR que a média, o que não existe. O piso de 10 km
  // não pega: 15,3 km passa folgado.
  garmin({ nome: 'Dado podre', dist: 15300, mov: 317, vel: 47.41, vmax: 7.399 });
  garmin({ nome: 'Real', dist: 40000, mov: 6130, vel: 6.52, vmax: 11.0 });

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia.nome, 'Real',
    'um recorde com dado podre é pior que recorde nenhum — é número falso com cara de conquista');
});

test('o teto absoluto cobre quem não tem velocidade_max registrada', async () => {
  garmin({ nome: 'Sem vmax e absurdo', dist: 15300, mov: 317, vel: 47.41, vmax: null });
  garmin({ nome: 'Real', dist: 40000, mov: 6130, vel: 6.52, vmax: null });

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia.nome, 'Real', 'sem vmax, o teto de 60 km/h é a única rede');
});

test('o teto não corta velocidade alta porém plausível', async () => {
  // 45 km/h de média é excepcional, mas é ciclismo. 60 km/h é o corte.
  garmin({ nome: 'Pelotão rápido', dist: 40000, mov: 3200, vel: 12.5, vmax: 18.0 });
  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia.nome, 'Pelotão rápido');
  assert.strictEqual(+(r.velMedia.value * 3.6).toFixed(0), 45);
});

test('velocidade_max = 0 vale como AUSENTE, não como pico real', async () => {
  // O Strava grava 0 quando não tem pico: a atividade real 17618154815 tem
  // vmax 0 com média de 4,248 m/s (15,3 km/h), coerente com 11,47 km em 45 min.
  // Tratar o 0 como pico faria `vel <= vmax` descartar um passeio bom em
  // silêncio — o inverso do erro que a guarda existe para evitar.
  strava({ nome: 'Oficina', dist: 11470, mov: 2700, vel: 4.248, vmax: 0 });

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia?.nome, 'Oficina', 'vmax 0 é dado faltando, não teto');
});

test('a guarda de sanidade NÃO vaza para os outros recordes', async () => {
  // A mesma atividade podre segue valendo onde o dado dela é bom: o tempo de
  // movimento e as calorias não foram contaminados pela distância errada.
  garmin({ nome: 'Dado podre', dist: 15300, mov: 317, vel: 47.41, vmax: 7.399, cal: 48, watts: 400 });
  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.velMedia, null, 'velocidade: descartada');
  assert.strictEqual(r.duracao.nome, 'Dado podre', 'duração: o tempo dela é confiável');
  assert.strictEqual(r.calorias.nome, 'Dado podre', 'calorias: idem');
  assert.strictEqual(r.potencia.nome, 'Dado podre',
    'potência: só tem piso — não há invariante equivalente para watts');
});


/* ── Maior distância num passeio, e a marca de distância corrompida (#414) ── */

test('maior distância num passeio sai do banco, sem piso de distância', async () => {
  /* Este recorde vinha SÓ do PR nativo da Garmin (type 8), que sincroniza 1x/dia
     às 7h — um passeio que terminasse depois disso só era reconhecido no dia
     seguinte. Medido em 25/12/2026: century de 100,2 km não apareceu. */
  garmin({ nome: 'Century',   dist: 100200, mov: 17344 });
  garmin({ nome: 'Habitual',  dist: 82510,  mov: 15839 });

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.distancia.nome, 'Century');
  assert.strictEqual(r.distancia.value, 100200);
  assert.strictEqual(r.distancia.data, '2026-06-01', 'data vem junto, pro meta do card');

  /* Sem piso, ao contrário de velocidade e potência: ali o piso existe porque a
     MÉDIA de um trecho curto em descida trava o recorde para sempre. Distância
     não tem esse problema — a maior é a maior. */
  garmin({ nome: 'Volta no quarteirão', dist: 1200, mov: 300 });
  assert.strictEqual((await json('/api/activities/ride-records')).distancia.nome, 'Century',
    'passeio curto não desloca o recorde de distância');
});

test('distancia_ignorada tira a DISTÂNCIA do recorde, não a atividade inteira', async () => {
  /* A marca existe para a atividade 21591570301, cuja distância a Garmin repete
     errada nos dois resumos. Antes da #414 nenhuma query de recorde a filtrava —
     inofensivo enquanto a distância não era calculada aqui, e o caminho por onde
     um dado corrompido viraria recorde assim que passou a ser. */
  garmin({ nome: 'Corrompida', dist: 999000, mov: 18000, elev: 500, ignorada: 1 });
  garmin({ nome: 'Legítima',   dist: 100200, mov: 17344 });

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.distancia.nome, 'Legítima',
    '999 km marcados como corrompidos não podem virar recorde');
  assert.strictEqual(r.distancia.value, 100200);

  /* Mas a atividade NÃO sai inteira: o tempo dela é bom. Descartar a linha toda
     tiraria do recorde de duração um passeio legítimo — a marca é sobre a
     distância, e só. */
  assert.strictEqual(r.duracao.nome, 'Corrompida',
    'o tempo da atividade corrompida continua disputando duração');

  // E o mesmo vale para o acumulado mensal, que soma distância.
  assert.strictEqual(r.mesDistancia.value, 100200,
    'o mês não pode somar a distância corrompida');
});

test('weekly-records também ignora a distância corrompida, mas mantém a elevação', async () => {
  garmin({ nome: 'Corrompida', dist: 999000, mov: 18000, ignorada: 1 });
  h.app.db.prepare('UPDATE garmin_activities SET elevacao_m = 1500 WHERE nome = ?').run('Corrompida');
  garmin({ nome: 'Legítima', dist: 100200, mov: 17344 });

  const w = await json('/api/activities/weekly-records');
  assert.strictEqual(w.distancia.value, 100200, 'a semana não soma a distância corrompida');
  assert.strictEqual(w.elevacao.value, 1500,
    'a elevação da mesma atividade continua valendo — a marca é só da distância');
});


/* ── Maior elevação num passeio (#418) ───────────────────────────────── */

test('maior elevação num passeio sai do banco, SEM piso de distância', async () => {
  /* Mesma causa da #414: vinha só do type 9 nativo, com a latência do job diário
     das 7h. Sem piso de propósito — o piso de 10 km existe para MÉDIA, que um
     trecho curto em descida trava para sempre. Elevação é acumulada. */
  const curto = garmin({ nome: 'Serra curta', dist: 15000, mov: 3600 });
  const longo = garmin({ nome: 'Plano longo', dist: 80000, mov: 10800 });
  h.app.db.prepare('UPDATE garmin_activities SET elevacao_m = ? WHERE id_garmin = ?').run(800, curto);
  h.app.db.prepare('UPDATE garmin_activities SET elevacao_m = ? WHERE id_garmin = ?').run(420, longo);

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.elevacao.nome, 'Serra curta',
    'subir 800 m em 15 km é mais difícil que 420 m em 80 km — o piso não pode excluí-lo');
  assert.strictEqual(r.elevacao.value, 800);
  assert.strictEqual(r.elevacao.data, '2026-06-01', 'data vem junto, pro meta do card');
});

test('a elevação da atividade de distância corrompida continua valendo', async () => {
  /* A marca zera a DISTÂNCIA, não a linha: a atividade 21591570301 tem elevação e
     tempo bons. Já valia para o weekly-records; agora vale também por passeio. */
  const ruim = garmin({ nome: 'Corrompida', dist: 999000, mov: 18000, ignorada: 1 });
  h.app.db.prepare('UPDATE garmin_activities SET elevacao_m = ? WHERE id_garmin = ?').run(1500, ruim);
  garmin({ nome: 'Legítima', dist: 100200, mov: 17344 });

  const r = await json('/api/activities/ride-records');
  assert.strictEqual(r.distancia.nome, 'Legítima', 'a distância corrompida segue fora');
  assert.strictEqual(r.elevacao.value, 1500, 'mas a elevação dela disputa normalmente');
});
