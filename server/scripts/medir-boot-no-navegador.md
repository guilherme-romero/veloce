# Medir o boot do app em PRODUÇÃO, na sua sessão

O `tests/boot-requests.js` mede contra o repositório servido estaticamente, com a API falseada.
Isso cobre a regressão (o teto de 9 requisições), mas **não** é produção: não tem a sua sessão, o
seu volume de dados nem o Cloudflare no caminho.

Sondar produção autenticada do meu lado exigiria forjar um cookie de sessão, o que não faço. Você
já tem a sessão aberta — então a medição é sua, e leva 30 segundos.

## Como rodar

1. Abra **https://veloce.arkhamcloud.net** logado.
2. Abra o DevTools (**F12**) → aba **Console**.
3. Cole o bloco abaixo e dê Enter. Ele **recarrega a página** e mede o boot.

```js
// Mede o boot: conta as chamadas /api/* até a página terminar de carregar.
// Guarda no sessionStorage porque o reload limpa o console.
(() => {
  const K = 'vl.medicao.boot';
  const feito = sessionStorage.getItem(K);
  if (feito) {
    sessionStorage.removeItem(K);
    const r = performance.getEntriesByType('resource');
    const api = r.filter(e => e.name.includes('/api/'));
    const porRota = {};
    api.forEach(e => {
      const u = new URL(e.name).pathname + (new URL(e.name).search || '');
      porRota[u] = (porRota[u] || 0) + 1;
    });
    const nav = performance.getEntriesByType('navigation')[0] || {};
    console.log('%c── BOOT MEDIDO EM PRODUÇÃO ──', 'font-weight:bold');
    console.log(`rota: ${location.hash || '#/inicio'}`);
    console.log(`requisições /api/*: ${api.length}`);
    Object.entries(porRota).sort((a, b) => b[1] - a[1])
      .forEach(([u, n]) => console.log(`   ${n > 1 ? n + '× ' : '   '}${u}`));
    const dup = Object.entries(porRota).filter(([, n]) => n > 1);
    if (dup.length) console.warn('DUPLICADAS:', dup.map(([u, n]) => `${n}× ${u}`).join(' | '));
    console.log(`Chart.js carregado no boot: ${!!window.Chart}   (esperado: false)`);
    console.log(`Leaflet carregado no boot:  ${!!window.L}       (esperado: false)`);
    console.log(`scripts baixados: ${r.filter(e => e.initiatorType === 'script' || /\.js(\?|$)/.test(e.name)).length}`);
    if (nav.loadEventEnd) console.log(`load: ${Math.round(nav.loadEventEnd)} ms`);
    console.log('%cCompare com o teto local: 9 requisições.', 'color:#c6f135');
  } else {
    sessionStorage.setItem(K, '1');
    location.reload();
  }
})();
```

## O que o resultado quer dizer

- **Até ~9–11 requisições** em `#/inicio`: bate com o medido localmente. Diferenças pequenas são
  esperadas — produção tem o seu volume de dados e o service worker pode servir parte do cache.
- **Muito acima disso**: alguma carga voltou para o caminho crítico. O `tests/boot-requests.js`
  deveria ter pegado; se não pegou, é caso que o stub local não reproduz.
- **Qualquer linha marcada como DUPLICADA**: duas chamadas à mesma URL no mesmo boot. Foi assim
  que a previsão do tempo apareceu sendo buscada duas vezes (v2.12.34).
- **`Chart.js` ou `Leaflet` como `true`**: a carga tardia da v2.12.32 regrediu.

> O service worker pode servir respostas do cache sem aparecer como requisição de rede. Para medir
> o caminho completo, use uma **janela anônima** (sem SW registrado) ou marque *Bypass for network*
> na aba Application → Service Workers.
