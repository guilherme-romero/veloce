'use strict';
// CALIBRAÇÃO DE LIMIARES — server/services/calibration.js (#289).
//
// Por que este arquivo existe: o cálculo viveu dentro do closure de
// GET /api/garmin/calibration desde que nasceu e NUNCA teve teste nenhum —
// nem unitário nem de rota. Ele decide três números que a Sugestão de Treino,
// o Cruzamento sugestão×execução e o prompt do Treino IA consomem, e o modo
// de falha é silencioso: amostra curta devolve os fixos, e nada na tela
// distingue "calibrado" de "chute genérico" além do campo `fallback`.
//
// A extração para service (#289) foi o que tornou isto testável sem subir a
// app. O cache NÃO veio junto, de propósito — ele ficou na rota, por instância
// de plugin; aqui ele envenenaria um teste com o resultado do anterior.
const test = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tb-calib-'));
process.env.ADMIN_USER = 'tester';
process.env.ADMIN_PASS_HASH = '$2b$12$ZSJrjrNAiKHPNUWEbcoteeCmdEQXDRVhfz7fbTPIxpQRWGzHilBT2';
process.env.JWT_SECRET = 'test-secret';
process.env.DATA_DIR = dir;
process.env.DB_PATH = path.join(dir, 'training.db');
process.env.TZ = 'America/Sao_Paulo';

const db = require('../server/db/init.js');
const { calcularCalibracao, CALIB_MIN_DIAS } = require('../server/services/calibration.js');

test.after(() => {
  try { db.close(); } catch (_) {}
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
});

const DIA_MS = 86400_000;
const isoAtras = (n) => new Date(Date.now() - n * DIA_MS).toISOString().slice(0, 10);
const FC_MAX = 180;

const limpar = () => db.prepare('DELETE FROM garmin_activities').run();

/**
 * Semeia uma atividade por dia nos últimos `dias` dias.
 * `zonaAltaFrac` = fração do tempo em Z4+Z5 (o que vira zonaAltaMinPct).
 */
function semear(dias, { fcMedia = 140, tempoMovS = 3600, zonaAltaFrac = 0.2 } = {}) {
  const ins = db.prepare(`INSERT INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, tempo_mov_s, fc_media, distancia_m, elevacao_m, hr_zones)
    VALUES (?, 'Pedal', 'cycling', ?, ?, ?, ?, 30000, 300, ?)`);
  for (let i = 0; i < dias; i++) {
    const d = isoAtras(i);
    const alta = Math.round(tempoMovS * zonaAltaFrac);
    const baixa = tempoMovS - alta;
    const zonas = [
      { zona: 1, segundos: 0 }, { zona: 2, segundos: baixa }, { zona: 3, segundos: 0 },
      { zona: 4, segundos: alta }, { zona: 5, segundos: 0 },
    ];
    ins.run(900000 + i, d, `${d}T06:00:00`, tempoMovS, fcMedia, JSON.stringify(zonas));
  }
}

/* ── Guard de entrada ────────────────────────────────────────────────── */

function capturar(fn) {
  try { fn(); } catch (e) { return e; }
  assert.fail('esperava que lançasse, e não lançou');
}

test('fcMax fora de faixa lança com .fcMaxInvalido — a rota traduz para 400', () => {
  for (const mau of [0, -1, 251, NaN, undefined, 'abc']) {
    const e = capturar(() => calcularCalibracao(db, mau));
    assert.equal(e.fcMaxInvalido, true, 'fcMax recusado: ' + String(mau));
  }
});

/* ── Amostra curta: os três caem no fixo ─────────────────────────────── */

test('banco vazio: os três limiares são os fixos, e fallback marca os três', () => {
  limpar();
  const c = calcularCalibracao(db, FC_MAX);
  assert.equal(c.amostraDias, 0);
  assert.equal(c.tssRecuperacaoIgnorada, 50);
  assert.equal(c.zonaAltaMinPct, 0.10);
  assert.equal(c.tsbSobrecarga, -20);
  assert.deepEqual(c.fallback, { zonaAlvo: true, tss: true, tsb: true });
});

test(`amostra logo ABAIXO do mínimo (${CALIB_MIN_DIAS - 1} dias) ainda cai no fixo`, () => {
  limpar();
  semear(CALIB_MIN_DIAS - 1);
  const c = calcularCalibracao(db, FC_MAX);
  assert.equal(c.amostraDias, CALIB_MIN_DIAS - 1);
  assert.deepEqual(c.fallback, { zonaAlvo: true, tss: true, tsb: true });
  assert.equal(c.tssRecuperacaoIgnorada, 50, 'é o valor genérico, não um percentil de amostra curta');
});

/* ── Amostra suficiente: percentis de verdade ────────────────────────── */

test('amostra suficiente: os três são calculados e fallback zera', () => {
  limpar();
  semear(60);
  const c = calcularCalibracao(db, FC_MAX);
  assert.ok(c.amostraDias >= CALIB_MIN_DIAS);
  assert.deepEqual(c.fallback, { zonaAlvo: false, tss: false, tsb: false });
  assert.notEqual(c.tssRecuperacaoIgnorada, 50, 'passou a ser o p50 do próprio atleta');
  assert.notEqual(c.zonaAltaMinPct, 0.10);
});

test('zonaAltaMinPct reflete a fração REAL em Z4+Z5', () => {
  limpar();
  semear(60, { zonaAltaFrac: 0.4 });
  const c = calcularCalibracao(db, FC_MAX);
  // Todos os dias têm a mesma fração, então qualquer percentil cai nela.
  assert.ok(Math.abs(c.zonaAltaMinPct - 0.4) < 0.02,
    `esperava ~0,40 e veio ${c.zonaAltaMinPct}`);
});

test('o p50 do TSS acompanha a carga: mais tempo e mais FC ⇒ limiar maior', () => {
  limpar();
  semear(60, { tempoMovS: 3600, fcMedia: 130 });
  const leve = calcularCalibracao(db, FC_MAX).tssRecuperacaoIgnorada;
  limpar();
  semear(60, { tempoMovS: 7200, fcMedia: 165 });
  const pesado = calcularCalibracao(db, FC_MAX).tssRecuperacaoIgnorada;
  assert.ok(pesado > leve, `${pesado} devia superar ${leve}`);
});

test('fcMax MENOR eleva o TSS do mesmo histórico — a intensidade é relativa', () => {
  limpar();
  semear(60, { fcMedia: 150 });
  const alto = calcularCalibracao(db, 190).tssRecuperacaoIgnorada;
  const baixo = calcularCalibracao(db, 160).tssRecuperacaoIgnorada;
  assert.ok(baixo > alto, 'mesma FC média contra FCMax menor = esforço relativo maior');
});

/* ── Gates independentes ─────────────────────────────────────────────── */

test('atividade SEM hr_zones calibra TSS mas não zona-alvo', () => {
  limpar();
  const ins = db.prepare(`INSERT INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, tempo_mov_s, fc_media, distancia_m, elevacao_m)
    VALUES (?, 'Pedal', 'cycling', ?, ?, 3600, 150, 30000, 300)`);
  for (let i = 0; i < 60; i++) { const d = isoAtras(i); ins.run(910000 + i, d, `${d}T06:00:00`); }

  const c = calcularCalibracao(db, FC_MAX);
  assert.equal(c.fallback.tss, false, 'há TSS de sobra');
  assert.equal(c.fallback.zonaAlvo, true, 'sem zonas não há o que calibrar');
  assert.equal(c.zonaAltaMinPct, 0.10);
});

test('hr_zones corrompido não derruba o cálculo', () => {
  limpar();
  const ins = db.prepare(`INSERT INTO garmin_activities
    (id_garmin, nome, tipo, data_inicio, inicio_local, tempo_mov_s, fc_media, distancia_m, elevacao_m, hr_zones)
    VALUES (?, 'Pedal', 'cycling', ?, ?, 3600, 150, 30000, 300, ?)`);
  for (let i = 0; i < 40; i++) {
    const d = isoAtras(i);
    ins.run(920000 + i, d, `${d}T06:00:00`, i % 2 ? '{nao e json' : 'null');
  }
  const c = calcularCalibracao(db, FC_MAX);
  assert.equal(c.fallback.zonaAlvo, true);
  assert.ok(Number.isFinite(c.tsbSobrecarga));
});

/* ── Shape ───────────────────────────────────────────────────────────── */

test('o shape é exatamente o que os 4 consumidores leem', () => {
  limpar();
  semear(40);
  const c = calcularCalibracao(db, FC_MAX);
  assert.deepEqual(Object.keys(c).sort(), [
    'amostraDias', 'calibradoEm', 'fallback', 'tsbSobrecarga',
    'tssRecuperacaoIgnorada', 'zonaAltaMinPct',
  ]);
  assert.match(c.calibradoEm, /^\d{4}-\d{2}-\d{2}T/);
  assert.deepEqual(Object.keys(c.fallback).sort(), ['tsb', 'tss', 'zonaAlvo']);
});

test('sem cache: semear mais dias muda o resultado na mesma sessão', () => {
  // É o contrato da extração. Com cache de 7 dias dentro do service, este
  // teste leria o resultado do anterior — e foi por isso que o cache ficou
  // na rota.
  limpar();
  semear(10);
  const antes = calcularCalibracao(db, FC_MAX).amostraDias;
  limpar();                       // `semear` reusa os ids, então recomeça
  semear(50);
  const depois = calcularCalibracao(db, FC_MAX).amostraDias;
  assert.ok(depois > antes, `${depois} devia superar ${antes}`);
});
