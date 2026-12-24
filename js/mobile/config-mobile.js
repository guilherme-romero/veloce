/* ═══════════════════════════════════════════════════════════════════════
   CONFIGURAÇÕES (mobile) — settings editáveis do app no celular (#103).

   É a PRIMEIRA tela de escrita de perfil no mobile: o Perfil
   (profile-mobile.js) é só-leitura por design e o resto das preferências se
   edita no desktop. Hoje só o toggle do relatório mensal do Telegram; base
   para futuros settings. Grava via Storage.setUser — mesmo fluxo/PUT
   /api/profile do desktop (js/app.js), com whitelist no backend.

   Alcançada pela aba "Mais" (more-mobile.js). Slug mobile nativo, então o
   deep link #/configuracoes funciona e não cai no FALLBACK "só no desktop".
═══════════════════════════════════════════════════════════════════════ */
(function () {
  /* Grava um toggle e espera a confirmação do servidor (#375).
     O estado do checkbox é uma AFIRMAÇÃO sobre o servidor ("a integração está
     ligada"), então ele não pode ficar marcado quando o PUT falhou. O toast de
     erro vem do `_apiError` dentro do `Storage.setUser`. */
  async function _salvarToggle(el, chave) {
    const anterior = !el.checked;
    const { salvo } = Storage.setUser({ ...Storage.getUser(), [chave]: el.checked });
    try {
      await salvo;
      return true;
    } catch (_) {
      el.checked = anterior;
      Storage.setUser({ ...Storage.getUser(), [chave]: anterior });
      return false;
    }
  }

  const VIEW_ID = 'm-view-configuracoes';

  function render() {
    const view = document.getElementById(VIEW_ID);
    if (!view) return;
    const u = Storage.getUser();

    view.innerHTML = `
      <div class="m-card">
        <span class="m-eyebrow">Relatório mensal</span>
        <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;margin-top:10px">
          <input type="checkbox" id="mcfg-relatorio-telegram" ${u.relatorioMensalTelegram ? 'checked' : ''} />
          <span>Enviar o resumo mensal pelo Telegram (todo dia 1º)</span>
        </label>
        <p class="m-sub" style="margin-top:10px">Requer o bot do Telegram configurado no servidor.</p>
      </div>

      <div class="m-card">
        <span class="m-eyebrow">Google Calendar</span>
        <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;margin-top:10px">
          <input type="checkbox" id="mcfg-google-calendar" ${u.googleCalendarSync ? 'checked' : ''} />
          <span>Refletir os passeios num calendário do Google</span>
        </label>
        <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;margin-top:10px">
          <input type="checkbox" id="mcfg-google-calendar-import" ${u.googleCalendarImport ? 'checked' : ''} />
          <span>Trazer para cá o que eu criar no Google</span>
        </label>
        <p class="m-sub" style="margin-top:10px">
          A volta entra a cada 30 min, até 180 dias à frente. Excluir um evento
          futuro no Google <strong>exclui</strong> o passeio aqui — fica 90 dias
          recuperável. Passeio que já aconteceu não é apagado.
        </p>
      </div>

      <div class="m-card">
        <span class="m-eyebrow">Notificações</span>
        <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;margin-top:10px">
          <input type="checkbox" id="mcfg-push-optin" disabled />
          <span>Avisar na véspera dos passeios (horário + clima)</span>
        </label>
        <p class="m-sub" id="mcfg-push-note" style="margin-top:10px">Verificando suporte…</p>
      </div>
    `;

    const cb = document.getElementById('mcfg-relatorio-telegram');
    cb?.addEventListener('change', async () => {
      // getUser() devolve o merge completo; só trocamos o toggle, o resto fica.
      // Espera o PUT e REVERTE o checkbox no erro (#375) — mesma regra do
      // `connAutoWire` no desktop.
      /* O toast de sucesso depende do RESULTADO (#375). Antes ele saía sempre:
         o usuário lia "ativado" mesmo quando o PUT falhava, e no reload o toggle
         voltava sozinho — exatamente a mentira que esta issue descreve. */
      if (await _salvarToggle(cb, 'relatorioMensalTelegram')) {
        window.toast?.(cb.checked ? 'Relatório mensal ativado' : 'Relatório mensal desativado');
      }
    });

    const cbCal = document.getElementById('mcfg-google-calendar');
    cbCal?.addEventListener('change', async () => {
      // Espera o PUT e REVERTE o checkbox no erro (#375) — mesma regra do
      // `connAutoWire` no desktop.
      /* O toast de sucesso depende do RESULTADO (#375). Antes ele saía sempre:
         o usuário lia "ativado" mesmo quando o PUT falhava, e no reload o toggle
         voltava sozinho — exatamente a mentira que esta issue descreve. */
      if (await _salvarToggle(cbCal, 'googleCalendarSync')) {
        window.toast?.(cbCal.checked ? 'Calendário do Google ativado' : 'Calendário do Google desativado');
      }
    });

    const cbImp = document.getElementById('mcfg-google-calendar-import');
    cbImp?.addEventListener('change', async () => {
      // Espera o PUT e REVERTE o checkbox no erro (#375) — mesma regra do
      // `connAutoWire` no desktop.
      /* O toast de sucesso depende do RESULTADO (#375). Antes ele saía sempre:
         o usuário lia "ativado" mesmo quando o PUT falhava, e no reload o toggle
         voltava sozinho — exatamente a mentira que esta issue descreve. */
      if (await _salvarToggle(cbImp, 'googleCalendarImport')) {
        window.toast?.(cbImp.checked ? 'Importação do Google ativada' : 'Importação do Google desativada');
      }
    });

    wirePushToggle();
  }

  // Toggle de push (#3 F3): age no change (user-gesture p/ requestPermission).
  // Estado do device (permissão + subscription), reusa window.PushOptin.
  async function wirePushToggle() {
    const cb = document.getElementById('mcfg-push-optin');
    const note = document.getElementById('mcfg-push-note');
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
          if (r === 'on') { window.toast?.('Notificações ativadas'); applyState('on'); }
          else if (r === 'blocked')   { window.toast?.('Permissão negada', { kind: 'error' });              applyState('blocked'); }
          else if (r === 'no-server') { window.toast?.('Push não configurado no servidor', { kind: 'error' }); applyState('off'); }
          else                        { window.toast?.('Notificações não suportadas', { kind: 'error' });    applyState('off'); }
        } else {
          await PushOptin.disable();
          window.toast?.('Notificações desativadas');
          applyState('off');
        }
      } catch (e) {
        window.toast?.('Falha nas notificações: ' + (e.message || e), { kind: 'error' });
        applyState(await PushOptin.currentState());
      }
    });
  }

  MRouter.register({
    slug: 'configuracoes',
    viewId: VIEW_ID,
    label: 'Configurações',
    onEnter: () => {
      MShell.setHeader({ eyebrow: 'Perfil', title: 'CONFIGURAÇÕES', back: 'mais' });
      render();
    },
  });
})();
