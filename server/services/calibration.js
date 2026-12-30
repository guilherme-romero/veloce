/* ═══════════════════════════════════════════════════════════════════════
   CALIBRAÇÃO DE LIMIARES — percentis do próprio histórico do atleta para os
   3 cortes que a Sugestão de Treino e o Treino IA usariam fixos (ADR-0003).

   Extraído do closure de GET /api/garmin/calibration (server/routes/garmin.js)
   na #289, pelo mesmo motivo de server/services/activities.js: o job
   automático do Treino IA precisa do MESMO número sem passar por HTTP. Antes
   disto, `montarInsumos` deixava `limiares: null` porque o cálculo era
   inalcançável de fora da rota — e como o job é o caminho primário desde a
   #160, o plano que o usuário recebe nunca teve a linha de limiar calibrado.

   ⚠️ SEM CACHE, de propósito. O `_calibCache` fica na rota, onde sempre
   esteve: ele é por instância de plugin, e movê-lo para escopo de módulo o
   tornaria por PROCESSO — compartilhado com a suíte inteira. Como ele nunca é
   invalidado (nem depois de um sync), um teste que semeia atividades
   envenenaria o seguinte por 7 dias de TTL. O job roda 1×/dia e paga o
   cálculo inteiro, que é barato.

   ⚠️ As fórmulas vieram COMO ESTAVAM. `_calibTss` e `_calibEmaSeries` são
   clones de js/core/metrics.js, e o comentário original dizia "sem import
   possível" — o que deixou de ser verdade com server/utils/core-modules.js.
   Trocar os clones pelos reais é mudança de comportamento silenciosa
   (`tssDeAtividade` recebe um objeto, não três escalares), e exige teste de
   equivalência numérica antes. Fica fora da extração.

   ⚠️ A convenção de data é MISTA e deliberada: `_isoSub` corta em UTC, mas os
   laços de janela usam `new Date(d + 'T12:00:00')`, que é meio-dia LOCAL.
   "Limpar" isso muda qual dia cai em qual bucket perto da meia-noite.
═══════════════════════════════════════════════════════════════════════ */
'use strict';

const CALIB_JANELA_DIAS = 90;
const CALIB_WARMUP_DIAS = 60; // mesmo warm-up de calcTSBMetrics
const CALIB_MIN_DIAS = 30;    // abaixo disso, cada limiar cai no valor fixo
// Igual a tssDeAtividade (js/core/metrics.js), exceto pelo console.warn de
// FC média > FCMax — omitido de propósito (é telemetria de debug de UI, sem
// valor num cálculo de calibração em background).
function _calibTss(tempoMovS, fcMedia, fcMax) {
  if (!tempoMovS || !fcMax) return 0;
  const tempoH = tempoMovS / 3600;
  const min = tempoMovS / 60;
  let intensity = min > 0 && min < 45 ? 0.75 : (min > 180 ? 0.65 : 0.70);
  if (fcMedia) intensity = Math.min(fcMedia / fcMax, 1.0);
  return tempoH * intensity * intensity * 100;
}

function _calibEmaSeries(serie, tau) {
  const out = [];
  let ema = 0;
  for (let i = 0; i < serie.length; i++) { ema = ema + (serie[i] - ema) / tau; out.push(ema); }
  return out;
}

// Percentil por interpolação linear — em p=50 equivale exatamente à mediana
// (média dos dois valores centrais em array de tamanho par), mesma definição
// usada em js/core/suggestion-history.js.
function _calibPercentil(valores, p) {
  if (!valores.length) return 0;
  const ord = [...valores].sort((a, b) => a - b);
  const idx = (p / 100) * (ord.length - 1);
  const lo = Math.floor(idx), hi = Math.ceil(idx);
  return lo === hi ? ord[lo] : ord[lo] + (ord[hi] - ord[lo]) * (idx - lo);
}

function _isoSub(n) {
  return new Date(Date.now() - n * 86400_000).toISOString().slice(0, 10);
}

/**
 * Calcula os 3 limiares calibrados sobre os últimos CALIB_JANELA_DIAS dias.
 *
 * @param {object} db      better-sqlite3 (mesmo processo, mesmo banco)
 * @param {number} fcMax   FC máxima do atleta — do perfil ou da estimativa
 *   (Metrics.calcFCMax). Sem ela o TSS é 0 e os percentis não significam nada,
 *   por isso o guard abaixo.
 * @return {{calibradoEm:string, amostraDias:number, zonaAltaMinPct:number,
 *   tssRecuperacaoIgnorada:number, tsbSobrecarga:number,
 *   fallback:{zonaAlvo:boolean, tss:boolean, tsb:boolean}}}
 * @throws {Error} com .fcMaxInvalido quando fcMax não serve — quem chama
 *   decide (a rota vira 400; o job deixa `limiares: null`).
 */
function calcularCalibracao(db, fcMax) {
  if (!Number.isFinite(fcMax) || fcMax <= 0 || fcMax > 250) {
    const e = new Error('fcMax inválido'); e.fcMaxInvalido = true; throw e;
  }

  const cutoff = _isoSub(CALIB_JANELA_DIAS + CALIB_WARMUP_DIAS);
  const rows = db
    .prepare(`SELECT data_inicio, tempo_mov_s, fc_media, hr_zones
              FROM garmin_activities WHERE data_inicio >= ?`)
    .all(cutoff);

  const tssPorDia = {};
  const zonaPorDia = {};
  for (const r of rows) {
    const tss = _calibTss(r.tempo_mov_s, r.fc_media, fcMax);
    if (tss > 0) tssPorDia[r.data_inicio] = (tssPorDia[r.data_inicio] || 0) + tss;

    if (r.hr_zones && r.hr_zones !== 'null') {
      let zs;
      try { zs = JSON.parse(r.hr_zones); } catch (_) { zs = null; }
      if (Array.isArray(zs)) {
        const arr = zonaPorDia[r.data_inicio] || (zonaPorDia[r.data_inicio] = [0, 0, 0, 0, 0]);
        for (const z of zs) {
          const idx = (z.zona || 0) - 1;
          if (idx >= 0 && idx < 5 && Number.isFinite(z.segundos)) arr[idx] += z.segundos;
        }
      }
    }
  }

  // Amostra = dias com atividade DENTRO da janela de calibração (90 dias),
  // não do período estendido de 150 dias buscado só pro warm-up do TSB.
  const dias90 = [];
  for (let i = CALIB_JANELA_DIAS - 1; i >= 0; i--) dias90.push(_isoSub(i));
  const amostraDias = dias90.filter(d => tssPorDia[d] != null || zonaPorDia[d] != null).length;
  // Amostra específica de TSS — amostraDias combina TSS OU zona; um atleta com
  // muita zona e pouco TSS "real" passaria o gate geral mas teria mediana
  // degenerada (perto de 0). Guard dedicado, mesmo espírito do de zona-alvo.
  const amostraDiasTss = dias90.filter(d => tssPorDia[d] != null).length;

  const fallback = { zonaAlvo: false, tss: false, tsb: false };

  let tssRecuperacaoIgnorada = 50; // referência genérica pré-calibração
  if (amostraDiasTss >= CALIB_MIN_DIAS) {
    tssRecuperacaoIgnorada = _calibPercentil(dias90.map(d => tssPorDia[d] || 0), 50);
  } else {
    fallback.tss = true;
  }

  let zonaAltaMinPct = 0.10;
  if (amostraDias >= CALIB_MIN_DIAS) {
    const serieJanelas = [];
    for (const d of dias90) {
      let altaSeg = 0, totalSeg = 0;
      for (let j = 0; j < 30; j++) {
        const dj = new Date(d + 'T12:00:00'); dj.setDate(dj.getDate() - j);
        const arr = zonaPorDia[dj.toISOString().slice(0, 10)];
        if (!arr) continue;
        altaSeg += (arr[3] || 0) + (arr[4] || 0);
        totalSeg += arr.reduce((s, v) => s + v, 0);
      }
      if (totalSeg > 0) serieJanelas.push(altaSeg / totalSeg);
    }
    if (serieJanelas.length >= CALIB_MIN_DIAS) {
      zonaAltaMinPct = _calibPercentil(serieJanelas, 25);
    } else {
      fallback.zonaAlvo = true;
    }
  } else {
    fallback.zonaAlvo = true;
  }

  let tsbSobrecarga = -20;
  if (amostraDias >= CALIB_MIN_DIAS) {
    const serieTsb = [];
    for (const d of dias90) {
      const refDate = new Date(d + 'T12:00:00');
      const serie60 = [];
      for (let k = 59; k >= 0; k--) {
        const dk = new Date(refDate); dk.setDate(dk.getDate() - k);
        serie60.push(tssPorDia[dk.toISOString().slice(0, 10)] || 0);
      }
      const ctlSerie = _calibEmaSeries(serie60, 42);
      const atlSerie = _calibEmaSeries(serie60, 7);
      const ctl = ctlSerie[ctlSerie.length - 1] || 0;
      const atl = atlSerie[atlSerie.length - 1] || 0;
      serieTsb.push(ctl - atl);
    }
    tsbSobrecarga = _calibPercentil(serieTsb, 10);
  } else {
    fallback.tsb = true;
  }

  const dados = {
    calibradoEm: new Date().toISOString(),
    amostraDias,
    zonaAltaMinPct,
    tssRecuperacaoIgnorada,
    tsbSobrecarga,
    fallback,
  };
  return dados;
}

module.exports = { calcularCalibracao, CALIB_JANELA_DIAS, CALIB_MIN_DIAS };
