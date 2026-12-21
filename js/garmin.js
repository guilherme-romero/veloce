/* ═══════════════════════════════════════════════════════════════════════
   GARMIN — UI da integracao (Fase 4.5c)
   - Carrega /api/garmin/status e popula o card #garmin-card
   - Botao Sincronizar dispara POST /api/garmin/sync
   - Login inicial: se status diz no_session, mostra botao Conectar
═══════════════════════════════════════════════════════════════════════ */
(function () {
  const $ = (id) => document.getElementById(id);

  // Data + hora do último sync para o mini-card (ex.: { data: "20 jun", hora: "17:01" })
  function fmtSyncParts(iso) {
    if (!iso) return { data: 'nunca', hora: '' };
    try {
      const d = new Date(iso);
      return {
        data: d.toLocaleDateString('pt-BR', { day: '2-digit', month: 'short' }).replace(' de ', ' ').replace('.', ''),
        hora: d.toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' }),
      };
    } catch { return { data: '—', hora: '' }; }
  }
  // Linha de provedor degradado (#186). Só aparece quando há algo errado:
  // com a Personal API respondendo, ou sem chave configurada, não há o que
  // dizer — e aviso que aparece sempre ninguém lê.
  /* O que dizer por CAUSA da falha. Até a v2.12.39 havia uma frase só, com um
     palpite no fim ("Se a chave expirou, gere outra") — e em 02/12/2026 a
     Personal API caiu com HTTP 504, provedor fora, e a tela mandou gerar chave
     nova. A causa vem classificada do backend desde sempre; o que faltava era
     chegar aqui.

     A ação é o que muda: `auth` é a única em que há algo a fazer. */
  const CAUSA_TEXTO = {
    auth:       { o: 'Chave da Personal API recusada',      fazer: 'A chave foi revogada ou expirou — gere outra no Garmin Developer Center.' },
    servidor:   { o: 'Personal API fora do ar',             fazer: 'É do lado da Garmin; o conector Python está cobrindo. Nada a fazer.' },
    transporte: { o: 'Personal API inalcançável',           fazer: 'Timeout ou rede; o conector Python está cobrindo. Nada a fazer.' },
    rate_limit: { o: 'Personal API aplicou limite de uso',  fazer: 'Volta sozinho quando a janela de limite passar.' },
    token:      { o: 'Personal API devolveu token estranho',fazer: 'Formato inesperado na troca de chave — vale olhar o log se persistir.' },
    // #298: em 21/12/2026 a Garmin parou de expor /activity-service/.../details
    // (404 em TODA atividade, enquanto o resumo seguia em 200). Nada quebrou
    // em tela porque o mapa só sumia — e sumir calado é o bug.
    rota_ausente: { o: 'Personal API não expõe mais o detalhe da atividade', fazer: 'A rota do mapa devolve 404 desde 21/12/2026; o conector Python está cobrindo. Nada a fazer.' },
  };
  const CAUSA_PADRAO = { o: 'Personal API indisponível', fazer: 'O conector Python está cobrindo.' };

  function avisoProvedor(status) {
    if (!status.personalApiConfigured || !status.personalApiFalhaDesde) return '';
    const desde = fmtSyncParts(status.personalApiFalhaDesde);
    // A idade é o que separa transitório de permanente — por isso ela fica,
    // qualquer que seja a causa.
    const quando = desde.data === 'nunca' ? ''
      : ` desde ${esc(desde.data)}${desde.hora ? ' ' + esc(desde.hora) : ''}`;
    const c = CAUSA_TEXTO[status.personalApiCausa] || CAUSA_PADRAO;
    return '<div class="conn-aviso-provedor">' +
      `<i class="fa-solid fa-triangle-exclamation"></i> ${esc(c.o)}${quando}` +
      ` — ${esc(c.fazer)}` +
      '</div>';
  }
  // Linha de extras parados (#194). Mesma filosofia do avisoProvedor acima:
  // silêncio = saudável, e por isso só aparece quando há o que dizer. Os
  // extras (estado de treino, recordes, Hill+Endurance) têm job DIÁRIO, então
  // mais de 2 dias sem sync significa que o job não está rodando — foi assim
  // que a tabela de fitness scores ficou cinco semanas parada sem ninguém ver,
  // levando com ela o card e o modal do Guia do Endurance Score.
  const EXTRAS_DIAS_TOLERANCIA = 2;
  function avisoExtras(status) {
    const iso = status.extrasLastSync;
    if (iso) {
      const d = new Date(iso);
      if (isNaN(d)) return '';
      const dias = Math.floor((Date.now() - d.getTime()) / 86400000);
      if (dias <= EXTRAS_DIAS_TOLERANCIA) return '';
      return '<div class="conn-aviso-provedor">' +
        `<i class="fa-solid fa-triangle-exclamation"></i> Estado de treino, recordes e scores sem sincronizar há ${dias} dias` +
        ' — o job diário de extras não está rodando.' +
        '</div>';
    }
    return '<div class="conn-aviso-provedor">' +
      '<i class="fa-solid fa-triangle-exclamation"></i> Estado de treino, recordes e scores nunca sincronizados' +
      ' — rode o Sincronizar uma vez para preencher o histórico.' +
      '</div>';
  }
  function fmtDate(iso) {
    if (!iso) return '—';
    try { return new Date(iso).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }); }
    catch { return iso; }
  }

  let _ultimoStatus = {};

  function render(status) {
    const stateEl = $('garmin-state');
    const bodyEl  = $('garmin-body');
    if (!stateEl || !bodyEl) return;
    const esc = window.esc || (s => String(s || ''));
    _ultimoStatus = status || {};

    if (!status.configured) {
      // Sem credenciais não há o que ligar ou desligar: o toggle só confundiria.
      stateEl.textContent = 'não configurado';
      stateEl.className = 'strava-state disconnected';
      bodyEl.innerHTML = '<div class="strava-msg">Defina <code>GARMIN_EMAIL</code> e <code>GARMIN_PASSWORD</code> no <code>server/.env</code> e reinicie o backend.</div>';
      return;
    }

    // #135 — sync automático desligado: o card para de cobrar o estado da
    // conexão. Login e sync manual continuam acessíveis.
    if (!window.ConnAuto.ligado('garminSyncAuto')) {
      stateEl.textContent = 'sync automático desativado';
      stateEl.className = 'strava-state muted';
      // Login/logout NÃO são afetados pelo toggle (escopo da #135): sem isto,
      // desligar o sync deixaria o usuário sem como conectar ou desconectar a
      // conta até religar — o toggle é sobre sincronizar, não sobre a sessão.
      const acaoSessao = status.connected
        ? '<button type="button" id="btn-garmin-logout" class="btn btn-ghost">' +
            '<i class="fa-solid fa-right-from-bracket"></i> Desconectar' +
          '</button>'
        : '<button type="button" id="btn-garmin-login" class="btn btn-ghost">' +
            '<i class="fa-solid fa-plug"></i> Conectar' +
          '</button>';
      bodyEl.innerHTML =
        '<div class="strava-msg">O sync a cada 30 minutos está desligado para o Garmin. ' +
        'Você ainda pode sincronizar manualmente quando quiser.</div>' +
        '<div class="strava-actions">' +
          '<button type="button" id="btn-garmin-sync" class="btn btn-primary">' +
            '<i class="fa-solid fa-rotate"></i> Sincronizar' +
          '</button>' + acaoSessao +
        '</div>' +
        window.ConnAuto.html('garmin-auto', 'garminSyncAuto');
      $('btn-garmin-sync')?.addEventListener('click', sync);
      $('btn-garmin-logout')?.addEventListener('click', doLogout);
      $('btn-garmin-login')?.addEventListener('click', doLogin);
      window.ConnAuto.wire('garmin-auto', 'garminSyncAuto', (ligado) => ligado ? load() : render(_ultimoStatus));
      return;
    }

    if (!status.connected) {
      stateEl.textContent = status.reason === 'no_session' ? 'desconectado' : 'erro';
      stateEl.className = 'strava-state disconnected';
      const motivo = status.reason === 'no_session'
        ? 'Sessão Garmin não estabelecida. Clique em "Conectar" para fazer login.'
        : 'Falha ao consultar Garmin: ' + esc(status.reason || 'sem detalhes');
      bodyEl.innerHTML =
        `<div class="strava-msg">${motivo}</div>` +
        '<div class="strava-actions">' +
          '<button type="button" id="btn-garmin-login" class="btn btn-primary">' +
            '<i class="fa-solid fa-plug"></i> Conectar' +
          '</button>' +
        '</div>' +
        window.ConnAuto.html('garmin-auto', 'garminSyncAuto');
      const btn = $('btn-garmin-login');
      if (btn) btn.addEventListener('click', doLogin);
      window.ConnAuto.wire('garmin-auto', 'garminSyncAuto', (ligado) => ligado ? load() : render(_ultimoStatus));
      return;
    }

    stateEl.textContent = 'conectado';
    stateEl.className = 'strava-state connected';

    const name = esc(status.fullName || status.email || 'Atleta');
    const totalAct = Number(status.totalActivities || 0);
    // syncMeta (não `sync`): evita sombrear a função sync() do módulo, senão o
    // addEventListener abaixo liga um objeto no lugar da função e o botão não faz nada.
    const syncMeta = fmtSyncParts(status.lastSyncAt);
    const syncLabel = syncMeta.hora ? `${esc(syncMeta.hora)} · último sync` : 'último sync';

    bodyEl.innerHTML =
      '<div class="strava-stats">' +
        `<div class="strava-stat"><div class="strava-stat-val">${totalAct}</div><div class="strava-stat-label">atividades</div></div>` +
        `<div class="strava-stat"><div class="strava-stat-val">${esc(syncMeta.data)}</div><div class="strava-stat-label">${syncLabel}</div></div>` +
      '</div>' +
      '<div class="conn-athlete">Sincroniza atividades, peso, sono, HRV e readiness. Auto-sync a cada 30 min; estado de treino, recordes e scores uma vez por dia.</div>' +
      // #186: a Personal API oficial atende saúde diária e polyline, com o
      // conector Python como fallback. A chave dela EXPIRA sem aviso (o token
      // só carrega a validade de 24h, não a da chave) e, quando morre, o
      // fallback assume e tudo segue funcionando — calado. Esta linha existe
      // para a queda não passar meses sem ser notada, como o Gemini na #163.
      avisoProvedor(status) +
      // #194: os extras têm ciclo próprio (diário). A tabela congelar não
      // aparecia em tela nenhuma — os cards que dependem dela só desaparecem.
      avisoExtras(status) +
      '<div class="strava-actions">' +
        '<button type="button" id="btn-garmin-sync" class="btn btn-primary">' +
          '<i class="fa-solid fa-rotate"></i> Sincronizar' +
        '</button>' +
        '<button type="button" id="btn-garmin-logout" class="btn btn-ghost">' +
          '<i class="fa-solid fa-right-from-bracket"></i> Desconectar' +
        '</button>' +
      '</div>' +
      window.ConnAuto.html('garmin-auto', 'garminSyncAuto');

    $('btn-garmin-sync')?.addEventListener('click', sync);
    $('btn-garmin-logout')?.addEventListener('click', doLogout);
    window.ConnAuto.wire('garmin-auto', 'garminSyncAuto', (ligado) => ligado ? load() : render(_ultimoStatus));

    // Carrega Training Status sob demanda (não bloqueia render)
    loadTrainingStatus();
  }

  async function loadTrainingStatus() {
    const badge = $('garmin-training-badge');
    if (!badge) return;
    try {
      const items = await window.Api.get('/garmin/training-status?days=7');
      if (!Array.isArray(items) || items.length === 0) return;
      // Pega o item mais recente com status válido
      const latest = items.find(i => i.status_label && i.status_label !== 'NO_STATUS');
      if (!latest) return;

      const STATUS_LABELS = {
        PRODUCTIVE: { txt: 'Produtivo', icon: '↑', color: 'var(--green)' },
        MAINTAINING: { txt: 'Mantendo', icon: '→', color: 'var(--teal)' },
        RECOVERY: { txt: 'Recuperação', icon: '↓', color: 'var(--blue)' },
        DETRAINING: { txt: 'Destreino', icon: '↓', color: 'var(--muted2)' },
        PEAKING: { txt: 'Picando', icon: '↑↑', color: 'var(--amber)' },
        OVERREACHING: { txt: 'Sobrecarga', icon: '⚠', color: 'var(--red)' },
        UNPRODUCTIVE: { txt: 'Improdutivo', icon: '↓', color: 'var(--red)' },
        STRAINED: { txt: 'Tensionado', icon: '⚠', color: 'var(--red)' },
        NO_STATUS: { txt: 'Sem dados', icon: '', color: 'var(--muted2)' },
      };
      const info = STATUS_LABELS[latest.status_label] || { txt: latest.status_label, icon: '', color: 'var(--muted2)' };
      const trendIcon = latest.fitness_trend > 0 ? ' ↑' : latest.fitness_trend < 0 ? ' ↓' : '';
      badge.innerHTML =
        `<div class="garmin-status-badge" style="border-color:${info.color}; color:${info.color}; background:${info.color}20;">` +
          `<span class="garmin-status-label">Status:</span> ` +
          `<strong>${info.txt}${trendIcon}</strong>` +
        `</div>`;
    } catch (e) {
      console.warn('[garmin training-status]', e);
    }
  }

  // Modal explicativo (i) — como funciona a conexão Garmin (Fase 17.4)
  function openInfo() {
    if (!window.Modals) return;
    Modals.open({
      tag: 'Conexões',
      title: 'Como funciona o Garmin Connect',
      bodyHTML: `
        <div class="conn-info-body">
          <p><strong>Login não-oficial.</strong> A conexão usa a biblioteca
          <code>python-garminconnect</code> fazendo login com seu e-mail e senha
          (definidos em <code>server/.env</code>). A sessão SSO fica salva em
          <code>data/garmin_session/</code> no servidor.</p>
          <p><strong>MFA:</strong> se a sua conta tem verificação em duas etapas,
          o app pede o código no momento de <em>Conectar</em>.</p>
          <p><strong>O que importa:</strong> atividades, pesagens da balança,
          dados de saúde (sono, HRV, stress, Body Battery), Training Readiness,
          recordes pessoais e scores.</p>
          <p><strong>Atenção:</strong> por ser um login não-oficial, muitos
          acessos em sequência podem levar a bloqueio temporário de IP pela Garmin.
          A sincronização automática roda a cada 30 min para manter os dados frescos.</p>
        </div>`,
      actions: [{ label: 'Entendi', kind: 'primary', onClick: () => Modals.close() }],
    });
  }

  async function load() {
    const stateEl = $('garmin-state');
    if (!stateEl) return;
    $('garmin-info') && ($('garmin-info').onclick = openInfo);
    stateEl.textContent = 'verificando…';
    stateEl.className = 'strava-state';
    try {
      const status = await window.Api.get('/garmin/status');
      render(status);
    } catch (err) {
      console.error('[garmin]', err);
      stateEl.textContent = 'offline';
      stateEl.className = 'strava-state disconnected';
      const body = $('garmin-body');
      // Mantém o toggle na tela também aqui: um /status que falha não pode
      // deixar o card em vermelho sem como desligar o aviso (#135).
      if (body) {
        body.innerHTML = '<div class="strava-msg">Falha ao consultar o backend.</div>' +
          window.ConnAuto.html('garmin-auto', 'garminSyncAuto');
        window.ConnAuto.wire('garmin-auto', 'garminSyncAuto', (ligado) => ligado ? load() : render(_ultimoStatus));
      }
    }
  }

  async function doLogin() {
    const btn = $('btn-garmin-login');
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Conectando…'; }
    try {
      await window.Api.post('/garmin/login', {});
      if (window.toast) window.toast('Conectado à Garmin', { kind: 'success' });
      await load();
    } catch (err) {
      if (err.status === 409) {
        // MFA — pede o codigo via modal (valida 6–8 dígitos, igual ao backend)
        const code = await window.Modals.prompt({
          tag: 'Garmin',
          title: 'Verificação em duas etapas',
          message: 'Digite o código (MFA) enviado pela Garmin.',
          placeholder: '000000',
          confirmLabel: 'Confirmar',
          inputMode: 'numeric',
          maxlength: 8,
          validate: (v) => /^\d{6,8}$/.test(v) ? null : 'Informe um código de 6 a 8 dígitos.',
        });
        if (!code) {
          if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-plug"></i> Conectar'; }
          return;
        }
        try {
          await window.Api.post('/garmin/login', { mfa: code });
          if (window.toast) window.toast('Conectado à Garmin', { kind: 'success' });
          await load();
        } catch (e2) {
          if (window.toast) window.toast('Falha no login: ' + (e2.message || e2), { kind: 'error' });
          if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-plug"></i> Conectar'; }
        }
        return;
      }
      if (window.toast) window.toast('Falha no login: ' + (err.message || err), { kind: 'error' });
      if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-plug"></i> Conectar'; }
    }
  }

  async function doLogout() {
    const ok = await window.Modals.confirm({
      title: 'Desconectar a sessão Garmin?',
      message: 'Será necessário reconectar para sincronizar novas atividades e dados de saúde.',
      confirmLabel: 'Desconectar',
      danger: true,
    });
    if (!ok) return;
    try {
      await window.Api.post('/garmin/logout', {});
      if (window.toast) window.toast('Sessão Garmin removida');
      await load();
    } catch (err) {
      if (window.toast) window.toast('Falha: ' + (err.message || err), { kind: 'error' });
    }
  }

  async function sync() {
    const btn = $('btn-garmin-sync');
    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Sincronizando…'; }
    try {
      const [actRes, weiRes, healthRes, extrasRes] = await Promise.all([
        window.Api.post('/garmin/sync', { days: 90 }),
        window.Api.post('/garmin/sync-weights', { days: 365 }).catch(e => ({ error: e })),
        window.Api.post('/garmin/sync-health', { days: 30 }).catch(e => ({ error: e })),
        window.Api.post('/garmin/sync-extras', { days: 14 }).catch(e => ({ error: e })),
      ]);
      window.UnifiedActivities?.invalidate();   // #52 — sync pode ter trazido atividade nova
      const parts = [
        `${actRes.imported} ativ.`,
        `${actRes.daysMarked} dias marcados`,
      ];
      if (!weiRes.error && weiRes.imported) parts.push(`${weiRes.imported} pesagens`);
      if (!healthRes.error && healthRes.synced) parts.push(`${healthRes.synced} dias de saúde`);
      if (!extrasRes.error) {
        const extras = [];
        if (extrasRes.readiness) extras.push(`${extrasRes.readiness} readiness`);
        if (extrasRes.prs) extras.push(`${extrasRes.prs} PBs`);
        if (extrasRes.scores) extras.push(`${extrasRes.scores} scores`);
        if (extras.length) parts.push(extras.join(' + '));
      }
      if (window.toast) window.toast(parts.join(' · '), { kind: 'success' });
      try {
        // Sync mudou dado: derruba o cache de seção (js/core/data-cache.js) e o
        // das atividades unificadas ANTES de recarregar. Sem isto o usuário
        // sincroniza e as telas servem o de 5 min atrás — o cache viraria bug.
        window.DataCache?.invalidate();
        window.UnifiedActivities?.invalidate();
        if (window.Storage && Storage.loadAll) await Storage.loadAll();
        if (window.Rides && Rides.render) Rides.render();
        if (window.renderMiniReport) renderMiniReport();
        if (window.renderWeightAnalysis) renderWeightAnalysis();
        if (window.Activities && Activities.load) await Activities.load();
      } catch (e) { console.warn('[garmin] refresh local falhou', e); }
      await load();
      window.Notifications?.load();  // atualiza o sino sem recarregar a página
    } catch (err) {
      console.error('[garmin] sync', err);
      if (window.toast) window.toast('Falha ao sincronizar: ' + (err.message || err), { kind: 'error' });
      if (btn) { btn.disabled = false; btn.innerHTML = '<i class="fa-solid fa-rotate"></i> Sincronizar'; }
    }
  }

  window.Garmin = { load, sync, doLogin, doLogout, openInfo };
})();
