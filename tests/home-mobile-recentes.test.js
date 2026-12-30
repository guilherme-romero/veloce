'use strict';
/* "Últimas atividades" da Home mobile (v2.12.127).
 *
 * Duas mudanças que andaram juntas: o bloco passou de 3 para 5 pedaladas e o
 * link "Ver tudo" saiu. Com 5 cartões a Home responde "o que andei fazendo" sem
 * trocar de tela, que era o único trabalho do link.
 *
 * O que estes casos travam é o par: subir o corte e DEIXAR o link seria manter
 * um atalho redundante; tirar o link e deixar 3 seria tirar informação da tela.
 * Nenhum dos dois tem teste de comportamento possível sem navegador — é guarda
 * estática, e ela diz por quê.
 */
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { semComentarios } = require('./sem-comentarios.js');

const RAIZ = path.join(__dirname, '..');
const SRC = fs.readFileSync(path.join(RAIZ, 'js', 'mobile', 'home-mobile.js'), 'utf8');
const NU = semComentarios(SRC);

test('o bloco mostra 5 pedaladas, por uma constante nomeada', () => {
  assert.match(NU, /const RECENTES = 5;/, 'o corte é uma constante, não um número solto');
  assert.match(NU, /items\.slice\(0, RECENTES\)/, 'o render tem de usar a constante');
  assert.doesNotMatch(NU, /slice\(0,\s*3\)/, 'o corte de 3 ficou para trás');
});

test('o link "Ver tudo" saiu do markup E do wiring', () => {
  /* Os dois juntos: deixar o `addEventListener` órfão não quebra nada visível
     (o `?.` engole o nó ausente), e é assim que sobra código morto apontando
     para um botão que não existe mais. */
  assert.doesNotMatch(NU, /m-home-vertudo/, 'o id do botão não pode sobrar em lugar nenhum');
  assert.doesNotMatch(NU, /Ver tudo/, 'o rótulo saiu do template');
  assert.doesNotMatch(NU, /MRouter\.navigate\('atividades'\)/,
    'o handler do link saiu junto — era o único uso aqui');
});

test('o rótulo da seção continua lá, agora sozinho', () => {
  // Sem o botão, `.m-section-head` ficou com um filho só; o eyebrow é o que
  // sobra para dizer o que a lista é.
  const head = /<div class="m-section-head">([\s\S]*?)<\/div>/.exec(NU);
  assert.ok(head, 'a seção "Últimas atividades" sumiu do esqueleto');
  assert.match(head[1], /Últimas atividades/);
  assert.doesNotMatch(head[1], /<button/, 'nenhum botão deve restar no cabeçalho da seção');
});

test('os 30 dias de dados continuam vindo da mesma chamada', () => {
  /* O corte maior NÃO custa requisição: `buscarDados()` já trazia 30 dias e o
     `slice` só decide quantos desenhar. Se alguém trocar a janela por causa
     deste bloco, o custo muda de lugar sem ninguém pedir. */
  assert.match(NU, /UnifiedActivities\.get\(30\)/,
    'a janela de dados da Home é 30 dias — o corte de exibição não a governa');
});
