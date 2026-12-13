'use strict';
/* UnifiedActivities: reuso de janela maior (#213).
 *
 * O cache era por valor EXATO de `days`, e o app pede CINCO janelas do mesmo
 * histórico — 30, 180, 365, 1095 e 1825 (medido em 02/12/2026). Nenhuma
 * aproveitava a outra, embora 1825 seja superconjunto de todas.
 *
 * A objeção registrada na issue era que servir a janela grande poderia ser
 * pior no celular. A medição em produção derrubou isso: as cinco janelas
 * somam ~128 KB, a maior sozinha são 54 KB (9 KB comprimidos), e 1095 devolve
 * exatamente o mesmo que 1825.
 *
 * O que estes testes protegem é a CORREÇÃO da fatia, que é onde um reuso de
 * cache erra sem avisar: devolver item fora da janela pedida (gráfico de 30
 * dias com dado de 3 anos), ou errar a borda do corte.
 */
const test = require('node:test');
const assert = require('node:assert');
const { loadCore, loadUtils } = require('./core-load.js');

const DIA = 86400000;

/* ⚠️ O corte TEM de ser calculado em hora LOCAL, com a mesma função que o
   código de produção usa (`Utils.dataLocalISO`, #151/BUG-#88). Este helper
   usava `toISOString().slice(0,10)`, que resolve em UTC: das 21:00 à
   meia-noite em São Paulo o UTC já virou o dia, então o teste montava os itens
   e esperava o corte um dia À FRENTE do que o `fatiar` calcula, e os quatro
   testes de borda falhavam — só nessas três horas, o que é por que ninguém
   viu. O comentário do `montar()` abaixo já citava a lição; o helper é que não
   a seguia. */
loadUtils();
const iso = (dias) => global.window.Utils.dataLocalISO(new Date(Date.now() - dias * DIA));

/* Histórico sintético com um item por "idade" escolhida para cair em cada lado
   das bordas que importam. */
const ITENS = [0, 1, 27, 29, 31, 89, 179, 181, 364, 366, 1000, 1800]
  .map((d, i) => ({ id: 1000 + i, data: iso(d), fonte: i % 3 === 0 ? 'strava' : 'garmin', _idade: d }));

function montar() {
  const chamadas = [];
  if (!global.window) global.window = {};
  global.window.Api = {
    get: async (url) => {
      chamadas.push(url);
      const days = Number(url.match(/days=(\d+)/)[1]);
      const corte = iso(days);
      const items = ITENS.filter((a) => a.data >= corte);
      return {
        items,
        counts: {
          total: items.length,
          garmin: items.filter((a) => a.fonte === 'garmin').length,
          strava: items.filter((a) => a.fonte === 'strava').length,
          links: 7,
        },
      };
    },
  };
  // Utils ANTES do módulo de core: o `fatiar` usa Utils.dataLocalISO para o
  // corte da janela (BUG-#88 — toISOString resolve em UTC e corta um dia à
  // frente à noite no fuso de SP).
  loadUtils();
  const w = loadCore('unified-activities.js');
  return { UA: w.UnifiedActivities, chamadas };
}

test('janela menor é servida como FATIA da maior já em cache — sem ida à rede', async () => {
  const { UA, chamadas } = montar();
  const grande = await UA.get(1825);
  assert.equal(chamadas.length, 1, 'a primeira janela vai à rede');

  const pequena = await UA.get(30);
  assert.equal(chamadas.length, 1, 'a segunda NÃO vai à rede — é o ponto da #213');
  assert.ok(pequena.items.length > 0, 'e devolve dado, não vazio');
  assert.ok(pequena.items.length < grande.items.length, 'menos itens que a janela grande');
});

test('a fatia não devolve NADA fora da janela pedida', async () => {
  // O erro silencioso que um reuso de cache mal feito causa: um gráfico de
  // "últimos 30 dias" desenhando atividade de três anos atrás.
  const { UA } = montar();
  await UA.get(1825);
  for (const janela of [28, 30, 90, 180, 365]) {
    const r = await UA.get(janela);
    const corte = iso(janela);
    for (const a of r.items) {
      assert.ok(a.data >= corte, `janela ${janela}: item de ${a.data} está fora do corte ${corte}`);
    }
  }
});

test('a fatia traz TODOS os itens dentro da janela — nada a menos', async () => {
  const { UA } = montar();
  await UA.get(1825);
  for (const janela of [30, 180, 365]) {
    const fatia = await UA.get(janela);
    const esperados = ITENS.filter((a) => a.data >= iso(janela)).map((a) => a.id).sort();
    assert.deepEqual(fatia.items.map((a) => a.id).sort(), esperados, `janela ${janela}`);
  }
});

test('a fatia dá o MESMO conjunto que a rede daria para aquela janela', async () => {
  // Equivalência contra a fonte, não contra a minha expectativa: pede 180 da
  // rede num cache frio e compara com a fatia de 1825.
  const direto = await (async () => { const { UA } = montar(); return UA.get(180); })();
  const fatiado = await (async () => { const { UA } = montar(); await UA.get(1825); return UA.get(180); })();
  assert.deepEqual(fatiado.items.map((a) => a.id).sort(), direto.items.map((a) => a.id).sort());
});

test('counts é RECONTADO para a fatia, não herdado da janela grande', async () => {
  const { UA } = montar();
  const grande = await UA.get(1825);
  const fatia = await UA.get(30);
  assert.notEqual(fatia.counts.total, grande.counts.total, 'não herdou o total da janela grande');
  assert.equal(fatia.counts.total, fatia.items.length);
  assert.equal(fatia.counts.garmin + fatia.counts.strava, fatia.items.length,
    'garmin + strava fecham com o total da fatia');
  assert.equal(fatia.counts.links, 7, 'links vem da origem — é global, não por janela');
});

test('janela MAIOR que a do cache vai à rede (não se inventa dado que não se tem)', async () => {
  const { UA, chamadas } = montar();
  await UA.get(30);
  assert.equal(chamadas.length, 1);
  await UA.get(365);
  assert.equal(chamadas.length, 2, '365 não pode ser derivada de 30');
});

test('a MESMA janela ainda é servida do cache, como antes da #213', async () => {
  const { UA, chamadas } = montar();
  await UA.get(365);
  await UA.get(365);
  assert.equal(chamadas.length, 1);
});

test('escolhe a MENOR janela que cobre, para o filtro percorrer menos itens', async () => {
  const { UA, chamadas } = montar();
  await UA.get(1825);
  await UA.get(365);
  assert.equal(chamadas.length, 1, '365 saiu de 1825');
  const r = await UA.get(30);
  assert.equal(chamadas.length, 1, '30 também não foi à rede');
  assert.ok(r.items.every((a) => a.data >= iso(30)));
});

test('invalidate derruba as fatias junto com a origem', async () => {
  // Sem isto, um sync limparia a janela grande e as fatias velhas continuariam
  // sendo servidas — dado novo invisível até o TTL.
  const { UA, chamadas } = montar();
  await UA.get(1825);
  await UA.get(30);
  assert.equal(chamadas.length, 1);
  UA.invalidate();
  await UA.get(30);
  assert.equal(chamadas.length, 2, 'depois de invalidar, a fatia refaz a carga');
});
