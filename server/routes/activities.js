/* ═══════════════════════════════════════════════════════════════════════
   ROTAS — /api/activities (visao unificada Strava + Garmin)
   GET /api/activities/unified?days=N
     Retorna lista combinada, deduplicada via activity_links.
     Regra de prioridade: Garmin > Strava quando ha link.
   GET /api/activities/latest
     Só a atividade mais recente (issue #42) — sino de notificações.
   GET /api/activities/ride-records
     Recordes derivados das atividades (velocidade média, duração, potência,
     calorias e mês de maior distância) — linhas sintéticas do card de Recordes.
   POST /api/activities/match
     Roda o matcher manualmente (geralmente automatico apos sync).
═══════════════════════════════════════════════════════════════════════ */
const { requireAuth } = require('../middleware/auth');
const { runMatching } = require('../utils/activity-matcher');
const { getUnifiedActivities, getLatestActivity, getMaxHr } = require('../services/activities');

const DEFAULT_DAYS = 180;

// Tipos excluídos do record semanal: e-bike e indoor/virtual contam para
// fitness mas não são "saída de bike" pra fins de recorde de distância/
// elevação. Mesmo critério de server/routes/bikes.js (EXCLUDED_*_TYPES) —
// duplicado aqui de propósito, ver issue #13 (unificação de módulos, ainda
// não feita).
const EXCLUDED_STRAVA_TYPES = ['VirtualRide', 'EBikeRide'];

// Piso de distância para os recordes de MÉDIA (velocidade e potência): abaixo
// disso um deslocamento curto em descida crava um número que nenhum treino
// alcança, e o recorde para de significar qualquer coisa. Não se aplica aos
// recordes de total (duração, calorias, mês), onde mais é inequivocamente mais.
const PISO_DIST_M = 10000;

// Teto de sanidade da velocidade MÉDIA, em m/s (60 km/h).
//
// Medido em produção em 13/12/2026, logo depois de a v2.12.57 subir: o recorde
// saiu **170,7 km/h** num passeio de 15,3 km. A atividade (Garmin 21591570301,
// 18/01/2026) traz `distancia_m = 15300` com `tempo_mov_s = 317` — e
// `velocidade_max = 7,4 m/s`, MENOR que a média, o que é fisicamente
// impossível. FC média 119 e 48 kcal batem com cinco minutos leves, então o
// tempo está certo e a distância é que veio errada por um fator de 10.
//
// O piso de distância não pega isso: 15,3 km passa folgado. Um recorde com dado
// podre é pior que recorde nenhum — é um número falso com cara de conquista.
const TETO_VEL_MS = 60 / 3.6;
const EXCLUDED_GARMIN_TYPES = ['virtual_ride', 'indoor_cycling', 'e_bike_fitness'];

async function routes(fastify) {
  fastify.addHook('preHandler', requireAuth);

  // Issue #42: o sino de notificações só precisa de 1 item, mas chamava
  // /unified?days=1825&limit=1 — paginação acontecia DEPOIS do SELECT *
  // completo. Endpoint dedicado com ORDER BY + LIMIT 1 em SQL.
  fastify.get('/api/activities/latest', async () => {
    return { item: getLatestActivity(fastify.db) };
  });

  // Issue #43: refinar a FC máxima (js/profile.js) só precisa do pico, não
  // da lista inteira de atividades — MAX(fc_max) em SQL.
  fastify.get('/api/activities/max-hr', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || DEFAULT_DAYS, 10) || DEFAULT_DAYS, 1), 1825);
    return { maxHr: getMaxHr(fastify.db, days) };
  });

  fastify.get('/api/activities/unified', async (req) => {
    const days = Math.min(Math.max(parseInt(req.query?.days || DEFAULT_DAYS, 10) || DEFAULT_DAYS, 1), 1825);
    const { items: all, garminCount, stravaCount } = getUnifiedActivities(fastify.db, days);
    const totalLinks = fastify.db.prepare('SELECT COUNT(*) AS n FROM activity_links').get().n || 0;

    // Paginação OPT-IN e não-quebrável: sem ?limit, retorna tudo (comportamento
    // atual — os gráficos dependem da janela completa por ?days). Com ?limit, capa
    // em [offset, offset+limit) para consumidores que só querem as primeiras N.
    const rawLimit  = parseInt(req.query?.limit, 10);
    const rawOffset = parseInt(req.query?.offset, 10);
    const limit  = (Number.isFinite(rawLimit) && rawLimit > 0) ? Math.min(rawLimit, 1000) : null;
    const offset = (Number.isFinite(rawOffset) && rawOffset > 0) ? rawOffset : 0;
    const items  = limit != null ? all.slice(offset, offset + limit) : all;

    return {
      items,
      counts: {
        strava: stravaCount,
        garmin: garminCount,
        links: totalLinks,
        total: all.length,   // total antes da paginação (novo, aditivo)
      },
    };
  });

  // GET /api/activities/weekly-records
  // Maior distância e maior elevação SEMANAL (semana começando no domingo),
  // considerando só atividades de ciclismo real (exclui e-bike/indoor/virtual),
  // sobre todo o histórico. Usa a mesma regra de dedup do /unified (Garmin +
  // Strava sem link — Garmin vence).
  //
  // Issue #41: antes, agrupava por semana num Map em JS depois de puxar TODAS
  // as linhas pro Node. Agora o agrupamento (strftime pra achar o domingo da
  // semana + SUM) e o top-1 de cada métrica são feitos em SQL — só 1 linha
  // volta pro JS. Bônus: a query antiga filtrava Strava por `tipo IN
  // ('cycling','road_biking',...)` (vocabulário do GARMIN) — o `tipo` real do
  // Strava é 'Ride'/'VirtualRide'/etc., então NENHUMA atividade Strava jamais
  // entrava nesse cálculo. Corrigido usando o vocabulário certo de cada fonte.
  const weeklyRecordsStmt = fastify.db.prepare(`
    WITH combined AS (
      -- distancia_ignorada zera a DISTANCIA, nao a linha (#414): a atividade
      -- corrompida tem elevacao e tempo bons, e descarta-la inteira tiraria do
      -- recorde de elevacao um passeio legitimo. A coluna so existe em
      -- garmin_activities; o ramo Strava entra sem ela.
      SELECT data_inicio AS d,
             CASE WHEN COALESCE(distancia_ignorada,0)=1 THEN NULL ELSE distancia_m END AS dist,
             elevacao_m AS elev
        FROM garmin_activities
       WHERE tipo IS NULL OR tipo NOT IN (${EXCLUDED_GARMIN_TYPES.map(() => '?').join(',')})
      UNION ALL
      SELECT s.data_inicio AS d, s.distancia_m AS dist, s.elevacao_m AS elev
        FROM strava_activities s
        LEFT JOIN activity_links l ON l.strava_id = s.id_strava
       WHERE l.strava_id IS NULL
         AND (s.tipo IS NULL OR s.tipo NOT IN (${EXCLUDED_STRAVA_TYPES.map(() => '?').join(',')}))
    ),
    weekly AS (
      SELECT date(d, '-' || strftime('%w', d) || ' days') AS wk,
             SUM(dist) AS dist, SUM(elev) AS elev
        FROM combined
       WHERE d IS NOT NULL
       GROUP BY wk
    )
    SELECT
      (SELECT wk   FROM weekly WHERE dist > 0 ORDER BY dist DESC LIMIT 1) AS dist_week,
      (SELECT dist FROM weekly WHERE dist > 0 ORDER BY dist DESC LIMIT 1) AS dist_value,
      (SELECT wk   FROM weekly WHERE elev > 0 ORDER BY elev DESC LIMIT 1) AS elev_week,
      (SELECT elev FROM weekly WHERE elev > 0 ORDER BY elev DESC LIMIT 1) AS elev_value
  `);

  fastify.get('/api/activities/weekly-records', async () => {
    const row = weeklyRecordsStmt.get(...EXCLUDED_GARMIN_TYPES, ...EXCLUDED_STRAVA_TYPES);
    return {
      distancia: row.dist_week != null ? { value: row.dist_value, weekStart: row.dist_week } : null,
      elevacao:  row.elev_week != null ? { value: row.elev_value, weekStart: row.elev_week } : null,
    };
  });

  // GET /api/activities/ride-records
  // Recordes derivados das atividades REAIS, que viram linhas sintéticas no card
  // de Recordes pessoais (js/core/records.js). Mesma dedup e as mesmas exclusões
  // de tipo do /unified e do weekly-records acima.
  //
  // Rota separada do weekly-records de propósito: aquela agrega por SEMANA e
  // quatro destes são recordes POR PASSEIO. Estender aquela deixaria o nome
  // mentiroso e tocaria os três consumidores vivos (Insights desktop, Insights
  // mobile e o card do PDF).
  //
  // ⚠️ Piso de 10 km na velocidade média e na potência: sem ele o recorde trava
  // num deslocamento curto em descida e nunca mais muda. O piso vai no RÓTULO do
  // card ("Melhor velocidade média (10 km+)"), não escondido aqui — um recorde
  // com critério invisível parece arbitrário.
  //
  // ⚠️ `velocidade_avg` é usada COMO A FONTE REPORTOU (m/s, sobre o tempo em
  // movimento), e não derivada de distancia_m/tempo_mov_s. É o mesmo número que
  // a tela de atividades mostra por passeio (js/activities.js:276, velMediaKmh):
  // um recorde que não bate com o que o usuário vê na própria atividade
  // contradiz a tela. O repo já tem as duas semânticas convivendo —
  // server/routes/bikes.js:331 faz média das médias, js/activities.js:93 deriva.
  //
  // `calorias` só existe em garmin_activities; o ramo Strava entra com NULL e
  // passeios só-Strava simplesmente não disputam esse recorde — igual ao VO2máx,
  // que some sozinho quando não há dado.
  const rideRecordsStmt = fastify.db.prepare(`
    WITH combined AS (
      -- Mesma regra do weekly-records: a marca zera a DISTANCIA, nao a linha
      -- (#414). Sem isto, a atividade 21591570301 — cuja distancia a Garmin
      -- repete errada nos dois resumos — viraria "maior distancia" assim que
      -- esse recorde passou a ser calculado aqui.
      SELECT data_inicio AS d, nome,
             CASE WHEN COALESCE(distancia_ignorada,0)=1 THEN NULL ELSE distancia_m END AS dist,
             tempo_mov_s AS mov, elevacao_m AS elev,
             velocidade_avg AS vel, velocidade_max AS vmax, watts_avg AS watts,
             calorias AS cal
        FROM garmin_activities
       WHERE tipo IS NULL OR tipo NOT IN (${EXCLUDED_GARMIN_TYPES.map(() => '?').join(',')})
      UNION ALL
      SELECT s.data_inicio AS d, s.nome, s.distancia_m AS dist, s.tempo_mov_s AS mov,
             s.elevacao_m AS elev,
             s.velocidade_avg AS vel, s.velocidade_max AS vmax, s.watts_avg AS watts,
             NULL AS cal
        FROM strava_activities s
        LEFT JOIN activity_links l ON l.strava_id = s.id_strava
       WHERE l.strava_id IS NULL
         AND (s.tipo IS NULL OR s.tipo NOT IN (${EXCLUDED_STRAVA_TYPES.map(() => '?').join(',')}))
    ),
    mensal AS (
      SELECT strftime('%Y-%m', d) AS mes, SUM(dist) AS dist
        FROM combined
       WHERE d IS NOT NULL
       GROUP BY mes
    )
    SELECT
      -- vel <= vmax e o invariante FISICO: a media de um passeio nao pode
      -- superar o pico dele. E o que pega a distancia corrompida descrita no
      -- comentario de TETO_VEL_MS. O teto absoluto e a rede para quando vmax
      -- e NULL (ha uma atividade assim) ou veio corrompido junto. vmax <= 0 vale
      -- como AUSENTE: o Strava grava 0 quando nao tem pico (a atividade 17618154815
      -- tem vmax 0 com media de 15,3 km/h, coerente), e trata-lo como pico real
      -- descartaria passeio bom em silencio.
      -- (sem crases nem acentos: isto vive dentro de um template literal)
      (SELECT vel  FROM combined WHERE vel > 0 AND dist >= ? AND vel <= ? AND (vmax IS NULL OR vmax <= 0 OR vel <= vmax) ORDER BY vel DESC LIMIT 1) AS vel_value,
      (SELECT nome FROM combined WHERE vel > 0 AND dist >= ? AND vel <= ? AND (vmax IS NULL OR vmax <= 0 OR vel <= vmax) ORDER BY vel DESC LIMIT 1) AS vel_nome,
      (SELECT d    FROM combined WHERE vel > 0 AND dist >= ? AND vel <= ? AND (vmax IS NULL OR vmax <= 0 OR vel <= vmax) ORDER BY vel DESC LIMIT 1) AS vel_data,

      -- Maior distancia num passeio (#414). Ate a v2.12.120 este recorde vinha
      -- SO do PR nativo da Garmin (type 8), que sincroniza 1x/dia as 7h: um
      -- passeio que termina depois disso so era reconhecido no dia seguinte.
      -- Calculado aqui, acompanha o sync de atividades (30 min) como ja faziam
      -- duracao, velocidade e potencia.
      (SELECT dist FROM combined WHERE dist > 0 ORDER BY dist DESC LIMIT 1) AS dist_value,
      (SELECT nome FROM combined WHERE dist > 0 ORDER BY dist DESC LIMIT 1) AS dist_nome,
      (SELECT d    FROM combined WHERE dist > 0 ORDER BY dist DESC LIMIT 1) AS dist_data,

      -- Maior elevacao num passeio (#418). Mesma causa da #414: vinha so do PR
      -- nativo da Garmin (type 9), que sincroniza 1x/dia as 7h.
      -- SEM piso de distancia, ao contrario de velocidade e potencia: o piso
      -- existe para MEDIA, que um trecho curto em descida trava para sempre.
      -- Elevacao e ACUMULADA — subir 800 m em 15 km e mais dificil que em 80 km,
      -- nao menos, e por um piso o passeio curto e ingreme nunca seria recorde.
      (SELECT elev FROM combined WHERE elev > 0 ORDER BY elev DESC LIMIT 1) AS elev_value,
      (SELECT nome FROM combined WHERE elev > 0 ORDER BY elev DESC LIMIT 1) AS elev_nome,
      (SELECT d    FROM combined WHERE elev > 0 ORDER BY elev DESC LIMIT 1) AS elev_data,

      (SELECT mov  FROM combined WHERE mov > 0 ORDER BY mov DESC LIMIT 1) AS mov_value,
      (SELECT nome FROM combined WHERE mov > 0 ORDER BY mov DESC LIMIT 1) AS mov_nome,
      (SELECT d    FROM combined WHERE mov > 0 ORDER BY mov DESC LIMIT 1) AS mov_data,

      (SELECT watts FROM combined WHERE watts > 0 AND dist >= ? ORDER BY watts DESC LIMIT 1) AS pot_value,
      (SELECT nome  FROM combined WHERE watts > 0 AND dist >= ? ORDER BY watts DESC LIMIT 1) AS pot_nome,
      (SELECT d     FROM combined WHERE watts > 0 AND dist >= ? ORDER BY watts DESC LIMIT 1) AS pot_data,

      (SELECT cal  FROM combined WHERE cal > 0 ORDER BY cal DESC LIMIT 1) AS cal_value,
      (SELECT nome FROM combined WHERE cal > 0 ORDER BY cal DESC LIMIT 1) AS cal_nome,
      (SELECT d    FROM combined WHERE cal > 0 ORDER BY cal DESC LIMIT 1) AS cal_data,

      (SELECT mes  FROM mensal WHERE dist > 0 ORDER BY dist DESC LIMIT 1) AS mes_mes,
      (SELECT dist FROM mensal WHERE dist > 0 ORDER BY dist DESC LIMIT 1) AS mes_value
  `);

  fastify.get('/api/activities/ride-records', async () => {
    const row = rideRecordsStmt.get(
      ...EXCLUDED_GARMIN_TYPES, ...EXCLUDED_STRAVA_TYPES,
      // Nove ?: as três subqueries da velocidade levam piso + teto; as três da
      // potência, só o piso (não há invariante equivalente para watts, e os
      // dados de potência foram conferidos em produção).
      PISO_DIST_M, TETO_VEL_MS, PISO_DIST_M, TETO_VEL_MS, PISO_DIST_M, TETO_VEL_MS,
      PISO_DIST_M, PISO_DIST_M, PISO_DIST_M,
    );
    const linha = (v, n, d) => (v != null ? { value: v, nome: n, data: d } : null);
    return {
      velMedia:     linha(row.vel_value, row.vel_nome, row.vel_data),
      distancia:    linha(row.dist_value, row.dist_nome, row.dist_data),
      elevacao:     linha(row.elev_value, row.elev_nome, row.elev_data),
      duracao:      linha(row.mov_value, row.mov_nome, row.mov_data),
      potencia:     linha(row.pot_value, row.pot_nome, row.pot_data),
      calorias:     linha(row.cal_value, row.cal_nome, row.cal_data),
      mesDistancia: row.mes_mes != null ? { value: row.mes_value, mes: row.mes_mes } : null,
      pisoKm:       PISO_DIST_M / 1000,
    };
  });

  // ?full=1 força reexame total, ignorando a otimização de last_run (issue
  // #40) — ferramenta manual/debug pra recuperar um match perdido.
  fastify.post('/api/activities/match', async (req) => {
    const full = req.query?.full === '1' || req.query?.full === 'true';
    const res = runMatching(fastify.db, { full });
    return { ok: true, ...res };
  });

  // DELETE /api/activities/:fonte/:id
  // Remove atividade do banco local. O próximo sync re-importará se ainda existir na fonte.
  fastify.delete('/api/activities/:fonte/:id', async (req, reply) => {
    const { fonte, id } = req.params;
    /* `parseInt` frouxo numa rota DESTRUTIVA (#368): `parseInt('12abc')` devolve
       12, então `/api/activities/garmin/12abc` apagava a atividade 12. Aqui a
       string tem de ser só dígitos. */
    if (!/^\d+$/.test(String(id))) return reply.code(400).send({ error: 'id inválido' });
    const numId = Number(id);
    if (!Number.isSafeInteger(numId)) return reply.code(400).send({ error: 'id inválido' });

    let result;
    if (fonte === 'garmin') {
      result = fastify.db.prepare('DELETE FROM garmin_activities WHERE id_garmin = ?').run(numId);
    } else if (fonte === 'strava') {
      result = fastify.db.prepare('DELETE FROM strava_activities WHERE id_strava = ?').run(numId);
    } else {
      return reply.code(400).send({ error: 'fonte inválida' });
    }
    if (result.changes === 0) return reply.code(404).send({ error: 'atividade não encontrada' });
    return { ok: true, fonte, id: numId };
  });
}

module.exports = routes;
