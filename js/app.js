/* ═══════════════════════════════════════════════════════════════════════
   APP — bootstrap, navegação, handlers globais
═══════════════════════════════════════════════════════════════════════ */

const NAV_SECTIONS = ['home', 'profile', 'rides', 'routes', 'activities', 'insights', 'integrations'];

function setActiveNav(id) {
  NAV_SECTIONS.forEach(sec => {
    const btn = document.getElementById('nav-' + sec);
    if (btn) btn.classList.toggle('active', sec === id);
  });
}
// DEPRECATED: window.scrollToSection é sobrescrito por router.js (alias de
// navigate(), ver linha ~339 ali) assim que o Router inicializa no boot —
// a versão abaixo só roda em código que chame scrollToSection() antes disso.
function scrollToSection(id) {
  const el = document.getElementById(id);
  if (el) el.scrollIntoView({ behavior: 'smooth' });
  setActiveNav(id);
}
window.scrollToSection = scrollToSection;

// CSP (issue #19): nav-links usava onclick="scrollToSection(...)" inline.
// NÃO precisa de wiring novo aqui — Router.rebindNav() (chamado no boot,
// abaixo) já liga btn.onclick em cada botão de nav (procura pelo id listado
// em ROUTES), substituindo o antigo onclick inline por navigate() de
// verdade (SPA routing). Um listener delegado aqui também chamaria
// scrollToSection, que o próprio router.js sobrescreve como alias de
// navigate() — ligar os dois gerava clique duplo (scroll concorrente +
// setActiveNav incompleto, achado em revisão).

/* ═══════════════════════════════════════════════════════════════════════
   RENDER GLOBAL
═══════════════════════════════════════════════════════════════════════ */
function renderAll() {
  const user = Storage.getUser();
  const weights = Storage.getWeights();

  // Cada bloco é independente — falha em um não impede os outros
  try { Profile.render(user); }                                                            catch (e) { console.error('[render] Profile:', e); }
  try { Charts.renderWeight(user, weights); }                                             catch (e) { console.error('[render] Charts:', e); }
  // Argumento ignorado por Charts.renderIntensity (fonte real: hr_zones do
  // Garmin, agregado no backend) — mantido sem args após a remoção de
  // Workouts (issue #36).
  try { Charts.renderIntensity(); }                                                       catch (e) { console.error('[render] Charts.renderIntensity:', e); }
  try { Rides.render(); }                                                                  catch (e) { console.error('[render] Rides:', e); }
  try { if (typeof renderMiniReport === 'function') renderMiniReport(); }                 catch (e) { console.error('[render] MiniReport:', e); }
  try { if (typeof renderWeightAnalysis === 'function') renderWeightAnalysis(); }         catch (e) { console.error('[render] WeightAnalysis:', e); }
}

/* ═══════════════════════════════════════════════════════════════════════
   MODAL: Editar perfil
═══════════════════════════════════════════════════════════════════════ */
function openProfileModal() {
  const u = Storage.getUser();

  Modals.open({
    tag: 'Perfil',
    title: 'Editar dados pessoais',
    bodyHTML: `
      <div class="field avatar-upload-field">
        <label class="field-label">Foto do perfil</label>
        <div class="avatar-upload-row">
          <div class="avatar-upload-preview" id="avatar-preview">
            ${window.Avatar.html({ src: u.hasAvatar ? '/api/user/avatar?ts=' + (u.avatarUpdatedAt || '') : null, name: u.nome, size: 'lg' })}
          </div>
          <div class="avatar-upload-actions">
            <input id="f-avatar-file" type="file" accept="image/jpeg,image/png" hidden />
            <button type="button" id="btn-avatar-pick" class="btn btn-sm btn-primary">
              <i class="fa-solid fa-upload"></i> Enviar
            </button>
            <button type="button" id="btn-avatar-del" class="btn btn-sm btn-ghost" ${u.hasAvatar ? '' : 'hidden'}>
              <i class="fa-solid fa-trash"></i> Remover
            </button>
            <span class="field-hint">JPG ou PNG · até 3 MB · proporção quadrada recomendada</span>
          </div>
        </div>
      </div>

      <div class="field">
        <label class="field-label" for="f-nome">Nome</label>
        <input id="f-nome" class="field-input" type="text" value="${esc(u.nome)}" placeholder="Seu nome" />
      </div>

      <div class="field-row">
        <div class="field">
          <label class="field-label" for="f-nasc">Data de nascimento</label>
          <input id="f-nasc" class="field-input" type="date" value="${esc(u.dataNascimento)}" />
        </div>
        <div class="field">
          <label class="field-label" for="f-altura">Altura (cm)</label>
          <input id="f-altura" class="field-input" type="number" min="100" max="230" step="1" value="${escAttr(u.altura || '')}" />
        </div>
      </div>

      <div class="field-row">
        <div class="field">
          <label class="field-label" for="f-sexo">Sexo</label>
          <select id="f-sexo" class="field-select">
            <option value="m"${u.sexo !== 'f' ? ' selected' : ''}>Masculino</option>
            <option value="f"${u.sexo === 'f' ? ' selected' : ''}>Feminino</option>
          </select>
          <span class="field-hint">Usado no guia do Endurance Score (tabela de referência Garmin).</span>
        </div>
      </div>

      <div class="field-row">
        <div class="field">
          <label class="field-label" for="f-meta">Peso meta (kg)</label>
          <input id="f-meta" class="field-input" type="number" min="30" max="250" step="0.1" value="${escAttr(u.pesoMeta || '')}" />
          <span class="field-hint">O peso atual vem automaticamente da balança Garmin.</span>
        </div>
        <div class="field">
          <label class="field-label" for="f-inicio">Data de início do plano</label>
          <input id="f-inicio" class="field-input" type="date" value="${esc(u.dataInicioPlano)}" />
          <span class="field-hint">A projeção das 12 semanas começa nesta data.</span>
        </div>
      </div>

      <div class="field-row" style="border-top:1px solid var(--border); padding-top:16px; margin-top:8px;">
        <div class="field">
          <label class="field-label" for="f-bmodelo">Modelo da bike</label>
          <input id="f-bmodelo" class="field-input" type="text" value="${esc(u.bikeModelo)}" placeholder="Gravel / MTB / Road" />
        </div>
        <div class="field">
          <label class="field-label" for="f-bpeso">Peso da bike (kg)</label>
          <input id="f-bpeso" class="field-input" type="number" min="3" max="30" step="0.1" value="${escAttr(u.bikePeso || '')}" />
        </div>
      </div>

      ${profileTreinoIaFieldsHTML(u)}
    `,
    actions: [
      { label: 'Cancelar', kind: 'ghost', onClick: () => Modals.close() },
      { label: 'Salvar',   kind: 'primary', onClick: (modal) => saveProfile(modal) },
    ],
    onMount: (modal) => {
      window.Avatar.wireFallbacks(modal);
      wireAvatarUpload(modal);
      wirePushToggle(modal);
      modal.querySelector('#f-nome').focus();
    },
  });
}

// Treino IA (IDEIA-7) — intake de perfil usado por js/weekly-training-plan.js
// para montar os insumos do plano. Bloco dentro do mesmo modal de perfil
// (mantém o perfil como fonte única da verdade), mesmo padrão visual do
// bloco "bike" acima (field-row com border-top).
const TREINO_IA_OBJETIVOS = [
  { v: 'condicionamento', label: 'Condicionamento geral' },
  { v: 'performance',     label: 'Performance/velocidade' },
  { v: 'perdaPeso',       label: 'Perda de peso' },
];
const TREINO_IA_DIAS = [
  { v: 'segunda', label: 'Seg' }, { v: 'terca', label: 'Ter' }, { v: 'quarta', label: 'Qua' },
  { v: 'quinta', label: 'Qui' }, { v: 'sexta', label: 'Sex' }, { v: 'sabado', label: 'Sáb' }, { v: 'domingo', label: 'Dom' },
];
const TREINO_IA_NIVEIS = [
  { v: 'iniciante', label: 'Iniciante' }, { v: 'intermediario', label: 'Intermediário' }, { v: 'avancado', label: 'Avançado' },
];

function profileTreinoIaFieldsHTML(u) {
  const objetivos = u.objetivosPrioridade || [];
  const diasSet = new Set(u.diasDisponiveis || []);

  const selectObjetivo = (idx) => {
    const opts = ['<option value="">— selecione —</option>']
      .concat(TREINO_IA_OBJETIVOS.map((o) => `<option value="${o.v}"${objetivos[idx] === o.v ? ' selected' : ''}>${o.label}</option>`));
    return `<select id="f-tia-objetivo-${idx}" class="field-select">${opts.join('')}</select>`;
  };

  const diasCheckboxes = TREINO_IA_DIAS.map((d) => `
    <label style="display:flex;flex-direction:column;align-items:center;gap:4px;font-size:11px;color:var(--muted);">
      <input type="checkbox" id="f-tia-dia-${d.v}" ${diasSet.has(d.v) ? 'checked' : ''} />
      ${d.label}
    </label>
  `).join('');

  const selectDiaLongao = ['<option value="">— selecione —</option>']
    .concat(TREINO_IA_DIAS.map((d) => `<option value="${d.v}"${u.diaLongao === d.v ? ' selected' : ''}>${d.label}</option>`))
    .join('');

  const selectNivel = ['<option value="">— selecione —</option>']
    .concat(TREINO_IA_NIVEIS.map((n) => `<option value="${n.v}"${u.nivelExperiencia === n.v ? ' selected' : ''}>${n.label}</option>`))
    .join('');

  return `
    <div style="border-top:1px solid var(--border); padding-top:16px; margin-top:8px;">
      <label class="field-label" style="display:block;margin-bottom:8px;">Treino IA — preferências</label>

      <div class="field-row">
        <div class="field"><label class="field-label" for="f-tia-objetivo-0">1º objetivo</label>${selectObjetivo(0)}</div>
        <div class="field"><label class="field-label" for="f-tia-objetivo-1">2º objetivo</label>${selectObjetivo(1)}</div>
        <div class="field"><label class="field-label" for="f-tia-objetivo-2">3º objetivo (opcional)</label>${selectObjetivo(2)}</div>
      </div>

      <div class="field" style="margin-top:12px;">
        <label class="field-label">Dias disponíveis para treinar</label>
        <div style="display:flex;gap:10px;flex-wrap:wrap;">${diasCheckboxes}</div>
      </div>

      <div class="field-row" style="margin-top:12px;">
        <div class="field">
          <label class="field-label" for="f-tia-duracao">Duração preferida por sessão (min)</label>
          <input id="f-tia-duracao" class="field-input" type="number" min="15" max="300" step="5" value="${escAttr(u.duracaoSessaoMin || '')}" />
          <small class="field-hint">Referência, não obrigação: o plano pode variar a duração entre os dias para se aproximar do que você de fato treina.</small>
        </div>
        <div class="field">
          <label class="field-label" for="f-tia-longao">Dia do treino longão</label>
          <select id="f-tia-longao" class="field-select">${selectDiaLongao}</select>
        </div>
        <div class="field">
          <label class="field-label" for="f-tia-nivel">Nível de experiência</label>
          <select id="f-tia-nivel" class="field-select">${selectNivel}</select>
        </div>
      </div>
    </div>

    <div style="border-top:1px solid var(--border); padding-top:16px; margin-top:16px;">
      <label class="field-label" style="display:block;margin-bottom:8px;">Relatório mensal</label>
      <label style="display:flex;align-items:center;gap:10px;font-size:13px;color:var(--text2);cursor:pointer;">
        <input type="checkbox" id="f-relatorio-telegram" ${u.relatorioMensalTelegram ? 'checked' : ''} />
        Enviar o resumo mensal pelo Telegram (todo dia 1º)
      </label>
      <p style="font-size:11px;color:var(--muted2);margin-top:6px;">
        Requer o bot do Telegram configurado no servidor (<code>scripts/telegram-setup.sh</code>).
      </p>
    </div>

    <div style="border-top:1px solid var(--border); padding-top:16px; margin-top:16px;">
      <label class="field-label" style="display:block;margin-bottom:8px;">Google Calendar</label>
      <label style="display:flex;align-items:center;gap:10px;font-size:13px;color:var(--text2);cursor:pointer;">
        <input type="checkbox" id="f-google-calendar" ${u.googleCalendarSync ? 'checked' : ''} />
        Refletir os passeios num calendário do Google
      </label>
      <label style="display:flex;align-items:center;gap:10px;font-size:13px;color:var(--text2);cursor:pointer;margin-top:8px;">
        <input type="checkbox" id="f-google-calendar-import" ${u.googleCalendarImport ? 'checked' : ''} />
        Trazer para cá o que eu criar ou editar no Google
      </label>
      <p style="font-size:11px;color:var(--muted2);margin-top:6px;">
        A ida é imediata. A volta entra a cada 30 minutos, importa até 180 dias
        à frente e traz data, horário, duração, destino e notas — distância e
        altimetria continuam só suas. Excluir um evento <strong>futuro</strong> no
        Google <strong>exclui</strong> o passeio aqui (fica 90 dias recuperável);
        passeio que já aconteceu não é tocado. Requer a conta de serviço
        configurada no servidor.
      </p>
    </div>

    <div style="border-top:1px solid var(--border); padding-top:16px; margin-top:16px;">
      <label class="field-label" style="display:block;margin-bottom:8px;">Notificações no celular</label>
      <label style="display:flex;align-items:center;gap:10px;font-size:13px;color:var(--text2);cursor:pointer;">
        <input type="checkbox" id="f-push-optin" disabled />
        Avisar na véspera dos passeios (horário + clima)
      </label>
      <p id="f-push-note" style="font-size:11px;color:var(--muted2);margin-top:6px;">Verificando suporte…</p>
    </div>
  `;
}

// Toggle de notificações push (#3 F3). Age no `change` (não no Salvar): o
// clique é o user-gesture que o Notification.requestPermission() exige, e o
// "ligado" é estado do device (permissão + subscription), não preferência de
// perfil — por isso saveProfile não lê este campo.
async function wirePushToggle(modal) {
  const cb = modal.querySelector('#f-push-optin');
  const note = modal.querySelector('#f-push-note');
  if (!cb || !note) return;

  if (!window.PushOptin || !PushOptin.isSupported()) {
    cb.checked = false; cb.disabled = true;
    note.textContent = (window.PushOptin && PushOptin.unsupportedReason() === 'ios-install')
      ? 'No iPhone/iPad, instale o app na tela inicial para ativar as notificações.'
      : 'Este navegador não suporta notificações push.';
    return;
  }

  const NOTES = {
    on:      'Ativado neste dispositivo.',
    off:     'Receba um aviso por volta das 18h na véspera dos passeios.',
    blocked: 'Notificações bloqueadas — libere nas configurações do navegador.',
  };
  const applyState = (st) => {
    cb.checked = st === 'on';
    cb.disabled = st === 'blocked';
    note.textContent = NOTES[st] || NOTES.off;
  };
  applyState(await PushOptin.currentState());
  // Conserto automático da subscription órfã (#181/#198): se o par VAPID do
  // servidor mudou, a subscription deste device foi assinada contra uma chave
  // que já não existe e o push parou SEM SINAL. Fire-and-forget de propósito —
  // não atrasa a abertura do modal, e falhar aqui não é erro de usuário.
  PushOptin.reconcile();

  cb.addEventListener('change', async () => {
    cb.disabled = true;
    try {
      if (cb.checked) {
        const r = await PushOptin.enable();
        if (r === 'on') { toast('Notificações ativadas'); applyState('on'); }
        else if (r === 'blocked')   { toast('Permissão negada', { kind: 'error' });              applyState('blocked'); }
        else if (r === 'no-server') { toast('Push não configurado no servidor', { kind: 'error' }); applyState('off'); }
        else                        { toast('Notificações não suportadas', { kind: 'error' });    applyState('off'); }
      } else {
        await PushOptin.disable();
        toast('Notificações desativadas');
        applyState('off');
      }
    } catch (e) {
      toast('Falha nas notificações: ' + (e.message || e), { kind: 'error' });
      applyState(await PushOptin.currentState());
    }
  });
}

function wireAvatarUpload(modal) {
  const fileInput = modal.querySelector('#f-avatar-file');
  const pickBtn   = modal.querySelector('#btn-avatar-pick');
  const delBtn    = modal.querySelector('#btn-avatar-del');
  const preview   = modal.querySelector('#avatar-preview');
  if (!fileInput || !pickBtn) return;

  const refreshPreview = (src) => {
    const u = Storage.getUser();
    preview.innerHTML = window.Avatar.html({ src, name: u.nome, size: 'lg' });
    window.Avatar.wireFallbacks(preview);
  };

  pickBtn.addEventListener('click', () => fileInput.click());

  fileInput.addEventListener('change', async () => {
    const file = fileInput.files && fileInput.files[0];
    if (!file) return;
    if (!['image/jpeg', 'image/png'].includes(file.type)) {
      toast('Use JPG ou PNG', { kind: 'error' }); return;
    }
    if (file.size > 3 * 1024 * 1024) {
      toast('Arquivo maior que 3 MB', { kind: 'error' }); return;
    }
    pickBtn.disabled = true;
    pickBtn.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Enviando…';
    try {
      const base64 = await new Promise((res, rej) => {
        const reader = new FileReader();
        reader.onload  = () => {
          const parts = String(reader.result).split(',');
          if (parts.length !== 2 || !parts[1]) {
            rej(new Error('Arquivo não gerou data URI válido'));
            return;
          }
          res(parts[1]);
        };
        reader.onerror = rej;
        reader.readAsDataURL(file);
      });
      const resp = await window.Api.post('/user/avatar', { data: base64, mime: file.type });
      const u = Storage.getUser();
      Storage.setUser({ ...u, hasAvatar: true, avatarUpdatedAt: resp.updatedAt });
      refreshPreview('/api/user/avatar?ts=' + encodeURIComponent(resp.updatedAt));
      delBtn.hidden = false;
      toast('Foto atualizada');
      // re-renderiza ID card no fundo
      try { renderAll(); } catch (_) {}
    } catch (err) {
      toast('Falha no upload: ' + (err.message || err), { kind: 'error' });
    } finally {
      pickBtn.disabled = false;
      pickBtn.innerHTML = '<i class="fa-solid fa-upload"></i> Enviar';
      fileInput.value = '';
    }
  });

  delBtn?.addEventListener('click', async () => {
    const ok = await window.Modals.confirm({
      title: 'Remover a foto do perfil?',
      confirmLabel: 'Remover',
      danger: true,
    });
    if (!ok) return;
    try {
      await window.Api.del('/user/avatar');
      const u = Storage.getUser();
      Storage.setUser({ ...u, hasAvatar: false, avatarUpdatedAt: null });
      refreshPreview(null);
      delBtn.hidden = true;
      toast('Foto removida');
      try { renderAll(); } catch (_) {}
    } catch (err) {
      toast('Falha ao remover: ' + (err.message || err), { kind: 'error' });
    }
  });
}

// `async` desde a #375: o toast de sucesso espera a confirmação do PUT.
async function saveProfile(modal) {
  const get = (id) => modal.querySelector('#' + id).value.trim();
  const num = (id) => {
    const v = parseFloat(get(id));
    return isNaN(v) ? 0 : v;
  };

  // Treino IA — objetivos em ordem (descarta vazios, sem reindexar seleção
  // do usuário: se pular o 2º e preencher o 3º, perde o 3º — UX aceitável
  // pra v1, já que o form já mostra os 3 selects sequenciais). O mesmo
  // objetivo em duas posições é rejeitado aqui — a whitelist do backend
  // (arrEnum) já descarta o campo inteiro nesse caso, mas só loga um
  // warning, sem avisar o usuário; melhor bloquear antes de enviar.
  const objetivosBrutos = [0, 1, 2]
    .map((i) => modal.querySelector('#f-tia-objetivo-' + i)?.value)
    .filter(Boolean);
  const objetivosPrioridade = [...new Set(objetivosBrutos)];
  if (objetivosPrioridade.length !== objetivosBrutos.length) {
    toast('Não repita o mesmo objetivo em posições diferentes', { kind: 'error' });
    return;
  }
  const diasDisponiveis = ['segunda', 'terca', 'quarta', 'quinta', 'sexta', 'sabado', 'domingo']
    .filter((d) => modal.querySelector('#f-tia-dia-' + d)?.checked);

  const current = Storage.getUser();
  const updated = {
    ...current,
    nome:            get('f-nome'),
    dataNascimento:  get('f-nasc'),
    sexo:            get('f-sexo') || 'm',
    altura:          num('f-altura'),
    // pesoAtual NÃO é editável aqui — vem do sync da balança Garmin
    pesoMeta:        num('f-meta'),
    dataInicioPlano: get('f-inicio') || tbToday(),
    bikeModelo:      get('f-bmodelo'),
    bikePeso:        num('f-bpeso'),
    objetivosPrioridade,
    diasDisponiveis,
    duracaoSessaoMin: num('f-tia-duracao'),
    diaLongao:        get('f-tia-longao'),
    nivelExperiencia: get('f-tia-nivel'),
    relatorioMensalTelegram: !!modal.querySelector('#f-relatorio-telegram')?.checked,
    googleCalendarSync:      !!modal.querySelector('#f-google-calendar')?.checked,
    googleCalendarImport:    !!modal.querySelector('#f-google-calendar-import')?.checked,
  };

  if (!updated.nome)                          { toast('Informe seu nome', { kind: 'error' }); return; }
  if (!updated.altura || updated.altura < 100) { toast('Altura inválida', { kind: 'error' }); return; }

  /* Confirma a GRAVAÇÃO antes de dizer "Perfil atualizado" (#375).
     Antes o toast saía sempre: com o PUT falhando, o cache local ficava com o
     valor novo, a tela repintava, a mensagem afirmava sucesso — e num reload o
     dado voltava ao antigo, sem nada explicando.
     A tela repinta e o modal fecha de qualquer forma: o cache local JÁ mudou, e
     deixar o modal aberto sobre um estado que a tela por trás já reflete seria
     mais confuso. O que muda é a FRASE. */
  const { salvo } = Storage.setUser(updated);
  renderAll();
  Modals.close();
  try {
    await salvo;
    toast('Perfil atualizado');
  } catch (_) {
    // O toast de erro já veio do `_apiError` dentro do setUser; aqui só não
    // afirmamos o contrário dele.
  }
}

/* ═══════════════════════════════════════════════════════════════════════
   ONBOARDING — abre automaticamente no primeiro acesso (sem nome)
═══════════════════════════════════════════════════════════════════════ */
function openOnboardingModal() {
  Modals.open({
    tag: 'Bem-vindo',
    title: 'Bem-vindo ao VELOCE LABS',
    bodyHTML: `
      <p style="color:var(--muted2);font-size:13px;line-height:1.6;margin-bottom:20px;">
        Vamos configurar seu perfil para personalizar as zonas de treino e a projeção de peso.
      </p>
      <div class="field">
        <label class="field-label" for="ob-nome">Nome *</label>
        <input id="ob-nome" class="field-input" type="text" placeholder="Seu nome" />
      </div>
      <div class="field-row">
        <div class="field">
          <label class="field-label" for="ob-nasc">Data de nascimento</label>
          <input id="ob-nasc" class="field-input" type="date" />
        </div>
        <div class="field">
          <label class="field-label" for="ob-altura">Altura (cm)</label>
          <input id="ob-altura" class="field-input" type="number" min="100" max="230" step="1" placeholder="170" />
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label class="field-label" for="ob-sexo">Sexo</label>
          <select id="ob-sexo" class="field-select">
            <option value="m" selected>Masculino</option>
            <option value="f">Feminino</option>
          </select>
        </div>
        <div class="field">
          <label class="field-label" for="ob-peso">Peso atual (kg)</label>
          <input id="ob-peso" class="field-input" type="number" min="30" max="250" step="0.1" placeholder="80,0" />
        </div>
        <div class="field">
          <label class="field-label" for="ob-meta">Peso meta (kg)</label>
          <input id="ob-meta" class="field-input" type="number" min="30" max="250" step="0.1" placeholder="70,0" />
        </div>
      </div>
      <div class="field-row">
        <div class="field">
          <label class="field-label" for="ob-bmodelo">Modelo da bike</label>
          <input id="ob-bmodelo" class="field-input" type="text" placeholder="Gravel / MTB / Road" />
        </div>
        <div class="field">
          <label class="field-label" for="ob-bpeso">Peso da bike (kg)</label>
          <input id="ob-bpeso" class="field-input" type="number" min="3" max="30" step="0.1" placeholder="11,0" />
        </div>
      </div>
    `,
    actions: [
      { label: 'Começar!', kind: 'primary', onClick: (modal) => saveOnboarding(modal) },
    ],
    onMount: (modal) => modal.querySelector('#ob-nome').focus(),
  });
}

function saveOnboarding(modal) {
  const get = (id) => modal.querySelector('#' + id).value.trim();
  const num = (id) => { const v = parseFloat(get(id)); return isNaN(v) ? 0 : v; };

  const nome = get('ob-nome');
  if (!nome) { toast('Informe seu nome', { kind: 'error' }); return; }

  const u = Storage.getUser();
  Storage.setUser({
    ...u,
    nome,
    dataNascimento:  get('ob-nasc'),
    sexo:            get('ob-sexo') || 'm',
    altura:          num('ob-altura') || 170,
    pesoAtual:       num('ob-peso')   || 80,
    pesoMeta:        num('ob-meta')   || 70,
    bikeModelo:      get('ob-bmodelo') || 'Gravel',
    bikePeso:        num('ob-bpeso')  || 11,
    dataInicioPlano: u.dataInicioPlano || tbToday(),
  });

  renderAll();
  Modals.close();
  toast(`Bem-vindo, ${esc(nome)}! Perfil configurado.`);
}

/* ═══════════════════════════════════════════════════════════════════════
   MINI-RELATÓRIO 90 DIAS
═══════════════════════════════════════════════════════════════════════ */
function renderMiniReport() {
  if (window.Heatmap) Heatmap.render();
  const el = document.getElementById('report-90d');
  if (!el || typeof TrainingLog === 'undefined') return;

  const stats = TrainingLog.get90DayStats();

  if (stats.diasTreinados === 0) {
    el.style.display = 'none';
    return;
  }

  el.style.display = '';
  document.getElementById('r90-dias').textContent = stats.diasTreinados;
  document.getElementById('r90-tipo').textContent =
    stats.tipoMaisFreq ? (TrainingLog.TL_TYPES[stats.tipoMaisFreq]?.label || stats.tipoMaisFreq) : '—';
  document.getElementById('r90-peso').textContent =
    stats.mediaPeso ? stats.mediaPeso.toString().replace('.', ',') + ' kg' : '—';
}
window.renderMiniReport = renderMiniReport;

/* ═══════════════════════════════════════════════════════════════════════
   ANÁLISE DE PESO — taxa semanal por regressão linear + previsão da meta
   (Fase 5b)
═══════════════════════════════════════════════════════════════════════ */
// #92 — aderência ao plano: minutos pedalados (Garmin) nas últimas 4 semanas
// ÷ minutos planejados no plano ativo. O I/O vive aqui na borda; a razão e o
// cenário são puros (WeightStats). Devolve a razão (0..1+) ou null (sem plano).
async function gatherAdherence() {
  try {
    /* Janela de `WeightStats.JANELA_ADERENCIA`, não `28`/`4` cravados (#378).
       As outras quatro chamadas já liam a constante (`proximo-treino.js:63,154`
       e `desempenho-mobile.js:221,317`); estes dois pontos do Perfil ficaram
       para trás, e o comentário de `weight-stats.js:235-244` avisa justamente
       que, ao subir a janela, o resto tem de acompanhar. Subir para 8 semanas
       movia os dois anéis de Desempenho e deixava o cenário de meta do Perfil em
       4 — em silêncio, nas duas superfícies. */
    const janelaCfg = window.WeightStats.JANELA_ADERENCIA;
    const [planResp, acts] = await Promise.all([
      window.Api.get('/weekly-training-plan').catch(() => ({ ok: false })),
      window.UnifiedActivities.get(janelaCfg.dias).catch(() => ({ items: [] })),
    ]);
    if (!planResp || !planResp.ok || !planResp.payload) return null;
    // #292 — as duas somas saíram daqui para WeightStats: estavam copiadas no
    // profile-mobile e a seção Desempenho ia virar a 3ª e a 4ª cópia.
    const planejado = WeightStats.plannedWeeklyMin(planResp.payload);
    const items = (acts && acts.items) || [];   // já filtrados à janela pelo backend
    return WeightStats.adherence(planejado, WeightStats.realizedMin(items), janelaCfg.semanas);
  } catch (_) { return null; }
}

// Guarda de render única (#207); era um `_waToken` próprio.
const _guardaWa = window.RenderGuard.criar('weight-analysis');
async function renderWeightAnalysis() {
  const meuRender = _guardaWa.novo();
  const card = document.getElementById('weight-analysis');
  if (!card) return;

  // Todo o cálculo base (consolidação por dia, janela da regressão, previsão)
  // vive em js/core/weight-stats.js, compartilhado com a tela Perfil mobile.
  const user = Storage.getUser();
  const a = WeightStats.weightAnalysis(user, Storage.getWeights());
  if (!a.ok) { card.style.display = 'none'; return; }

  card.style.display = '';

  // Sinal reflete o número literal (kg/semana); a cor reflete se a tendência
  // bate com o objetivo (taxaPositiva já normaliza isso pros dois sentidos).
  const sign = a.taxaKgSem > 0 ? '+' : '';
  const taxaEl = document.getElementById('wa-taxa');
  taxaEl.textContent = `${sign}${a.taxaKgSem.toString().replace('.', ',')}`;
  taxaEl.style.color = a.taxaPositiva ? 'var(--lime)' : 'var(--magenta)';

  const faltamEl = document.getElementById('wa-faltam');
  const faltamAbs = Math.abs(a.faltam).toString().replace('.', ',');
  faltamEl.textContent = a.metaAtingida
    ? '✓ Meta atingida'
    : a.objetivoGanho ? `${faltamAbs} kg para ganhar` : `${faltamAbs} kg`;
  // Ainda ter peso a perder/ganhar é "negativo" → magenta; meta atingida → lime.
  faltamEl.style.color = a.metaAtingida ? 'var(--lime)' : 'var(--magenta)';

  document.getElementById('wa-previsao').textContent = a.previsao;
  document.getElementById('wa-semanas').textContent  = a.semanas;

  // #92 — cenário "potencial" por aderência (assíncrono). Tiles começam
  // escondidos; só aparecem quando há dado real pra mostrar (anti-#94).
  const potBox = document.getElementById('wa-potencial-box');
  const adBox  = document.getElementById('wa-aderencia-box');
  if (potBox) potBox.hidden = true;
  if (adBox)  adBox.hidden  = true;

  const aderencia = await gatherAdherence();
  if (!meuRender.valido()) return;   // um render mais novo já assumiu
  const scenario  = WeightStats.metaScenario(a, { aderencia, pesoCorporal: a.pesoAtual });

  if (aderencia != null && isFinite(aderencia) && adBox) {
    document.getElementById('wa-aderencia').textContent = Math.round(aderencia * 100) + '%';
    adBox.hidden = false;
  }
  if (scenario.mostra && potBox) {
    document.getElementById('wa-potencial').textContent = scenario.previsao;
    potBox.hidden = false;
  }

  const msgEl = document.getElementById('wa-msg');
  if (msgEl) {
    const notes = [];
    if (a.msg) notes.push(a.msg);
    if (aderencia == null) notes.push('Gere um plano em TREINO pra ver a projeção por aderência.');
    else if (scenario.motivo === 'ja-cumpre') notes.push('Você já cumpre o plano — este é seu ritmo real.');
    else if (scenario.motivo === 'sem-treino') notes.push('Sem treino registrado nas últimas 4 semanas.');
    msgEl.textContent = notes.join(' · ');
    msgEl.style.display = notes.length ? '' : 'none';
  }

  // Redesenha o gráfico adicionando a projeção potencial (a projeção no ritmo
  // atual já saiu na 1ª passada síncrona de Charts.renderWeight).
  try { Charts.renderWeight(user, Storage.getWeights(), scenario); } catch (_) {}
}
window.renderWeightAnalysis = renderWeightAnalysis;

/* MODO DE EDIÇÃO — removido na #138.
   Era um toggle global (body.edit-mode) acionado por um lápis na top bar, que
   não abria nada: só revelava o SEGUNDO lápis, dentro do cartão de Perfil.
   Editar o perfil custava dois cliques. O lápis do cartão agora é permanente.
   A classe não deixou órfão: a #138 alertava que body.edit-mode também
   destravava .exercise-actions (edição dos exercícios da agenda), mas isso
   já era CSS morto — o HTML/JS da aba Treinos saiu no commit bb1fd48 e só as
   regras ficaram para trás. Verificado antes de remover. */

/* ═══════════════════════════════════════════════════════════════════════
   AUTH — gate de boot e logout. Lógica em js/core/session.js (issue #13),
   compartilhada com js/mobile/boot.js + js/mobile/more-mobile.js.
═══════════════════════════════════════════════════════════════════════ */
const { ensureAuthenticated, doLogout } = window.Session;

/* ═══════════════════════════════════════════════════════════════════════
   BOOT
═══════════════════════════════════════════════════════════════════════ */
async function boot() {
  console.log(`%c[VELOCE LABS] Boot v${window.APP_VERSION || '?'}`, 'color:#14d9b8;font-weight:bold');

  // 0. Gate de autenticação — redireciona pra /login.html se não há sessão
  const authed = await ensureAuthenticated();
  if (!authed) return;

  // Helper: roda passo do boot capturando erro mas não interrompendo
  const safe = async (label, fn) => {
    try {
      const r = fn();
      if (r && typeof r.then === 'function') await r;
      console.log(`  ✓ ${label}`);
    } catch (e) {
      console.error(`  ✗ ${label}:`, e);
    }
  };

  /* 1. Coleções do CAMINHO CRÍTICO — as que a primeira tela (Início) e o sino
        leem (#216). `profile` e `training-log` para a Home (getUser e a streak),
        `rides` para o sino (RidesSchedule.nextRide em js/notifications.js:72).

        `weights` e `routes` ficaram de fora: são lidas só por seções
        (Perfil/Desempenho/Atividades e Rotas), que as pedem com
        `Storage.ensure([...])` na entrada. É o padrão que o mobile já
        documentava em js/mobile/boot.js. */
  await safe('Storage.load(crítico)', () => Storage.load(['profile', 'training-log', 'rides']));

  // 1.1 Sinaliza falhas de carga (BUG-015) — evita o usuário pensar que
  // o banco sumiu e tentar recadastrar dados.
  if (Array.isArray(window.LOAD_ERRORS) && window.LOAD_ERRORS.length) {
    const labels = window.LOAD_ERRORS.map(f => f.label).join(', ');
    console.error('[boot] Falhas ao carregar dados:', window.LOAD_ERRORS);
    const msg = `Falha ao carregar: ${labels}. Recarregue a página antes de modificar dados.`;
    try {
      // Erro crítico — toast de erro com duração longa (não some rápido);
      // modal do sistema como fallback. Sem alert() nativo.
      if (typeof window.toast === 'function') {
        window.toast(msg, { kind: 'error', duration: 8000 });
      } else if (window.Modals && Modals.open) {
        Modals.open({ tag: 'Erro', title: 'Falha ao carregar',
          bodyHTML: `<p class="modal-confirm-text">${esc(msg)}</p>` });
      }
    } catch (_) {}
  }

  // 1.5. Migracao legada (1a execucao): se backend vazio, le dados_usuario.txt
  await safe('Migração legada', () => tbMigrate());

  // 2. Charts — inicia estrutura vazia antes de renderizar
  await safe('Charts.init()', () => Charts && Charts.init && Charts.init());

  // 3. Rides — init ANTES de renderAll (registra addEventListener nos botões)
  await safe('Rides.init()', () => Rides && Rides.init && Rides.init());

  // 3.5 Bikes — init listeners (load só quando navegar para a seção)
  await safe('Bikes.init()', () => window.Bikes && window.Bikes.init && window.Bikes.init());

  // 4. TrainingLog.init
  await safe('TrainingLog.init()', () => TrainingLog && TrainingLog.init && TrainingLog.init());

  // 6. Routes.init
  await safe('Routes.init()', () => Routes && Routes.init && Routes.init());

  /* 6.5 Seções que NÃO são a landing carregam na entrada, não aqui (v2.12.32).
     Antes o boot enfileirava Strava → Garmin → Atividades → Insights, cada um
     com `await`, e o comentário do passo dizia "fire-and-forget; nao bloqueia
     boot" enquanto o código bloqueava. Medido em 01/12/2026: abrir o app em
     Início custava 39 requisições em ondas seriais — 22 delas de seções que o
     usuário podia nunca abrir, incluindo hr-zones e polyline por atividade.

     Quem chama agora é o js/router.js, com cache de 5 min por seção
     (js/core/data-cache.js), então entrar e voltar não repete a carga. */

  // 6.8 Home (Fase 8.2) — landing page: esta FICA, é a tela que abre.
  await safe('Home.load()', () => window.Home && window.Home.load && window.Home.load());

  /* 7. Render global — NÃO no boot (#216).
        Medido: `renderAll()` pinta quatro superfícies e NENHUMA delas é a tela
        que abre. `wa-msg` e `weightChart` vivem em #profile, `heatmap-card` em
        #activities, `Rides.render()` no calendário de #rides, `Profile.render()`
        em #profile — todas escondidas por `display:none` no boot. Início é
        pintada pelo `Home.load()` acima.

        Quem chama agora é o js/router.js, na entrada das seções que ele pinta.
        Os caminhos de MUDANÇA de dado (salvar perfil, pesagem) seguem chamando
        `renderAll()` direto, e isso não mudou — a função é idempotente e cada
        render seu já no-opa quando o alvo não existe. */

  // 8. Wire dos botões fixos da nav
  await safe('Wire dos botões da nav', () => {
    document.getElementById('btn-edit-profile-2')?.addEventListener('click', openProfileModal);
    document.getElementById('btn-backup')?.addEventListener('click', () => Backup && Backup.open && Backup.open());
    document.getElementById('btn-logout')?.addEventListener('click', doLogout);
    document.getElementById('btn-notif')?.addEventListener('click', () => window.Notifications && Notifications.open());
  });

  // 9. Footer — versão e ano
  await safe('Footer', () => {
    const fv = document.getElementById('footer-version');
    const fy = document.getElementById('footer-year');
    if (fv) fv.textContent = 'v' + (window.APP_VERSION || '?');
    if (fy) fy.textContent = new Date().getFullYear();
  });

  // 10. Router SPA — substitui o IntersectionObserver de scroll por hash routing
  await safe('Router.init()', () => {
    if (window.Router) {
      Router.rebindNav();
      Router.init();
    }
  });

  // 11. Onboarding — abre se não há nome cadastrado (primeiro acesso)
  await safe('Onboarding', () => {
    const u = Storage.getUser();
    if (!u.nome) setTimeout(() => openOnboardingModal(), 400);
  });

  // 12. Notificações (sino) — computa em background, não bloqueia o boot.
  window.Notifications?.load();

  console.log('[VELOCE LABS] Boot concluído');
}

document.addEventListener('DOMContentLoaded', boot);
