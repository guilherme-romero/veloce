/* ═══════════════════════════════════════════════════════════════════════
   PROFILE — cálculos derivados + renderização do ID Card, goal metrics e zonas
═══════════════════════════════════════════════════════════════════════ */

/* ── Pure helpers ───────────────────────────────────────────────────── */
function calcAge(isoBirth) {
  if (!isoBirth) return 0;
  const parts = isoBirth.split('-').map(Number);
  if (parts.length !== 3 || parts.some(isNaN)) return 0;
  const [y, m, d] = parts;
  const today = new Date();
  let age = today.getFullYear() - y;
  if (today.getMonth() + 1 < m || (today.getMonth() + 1 === m && today.getDate() < d)) age--;
  return age > 0 ? age : 0;
}

function calcBMI(pesoKg, alturaCm) {
  if (!pesoKg || !alturaCm) return 0;
  const m = alturaCm / 100;
  return +(pesoKg / (m * m)).toFixed(1);
}

function bmiInfo(imc) {
  if (!imc)      return { label: '—',                color: 'var(--muted)' };
  if (imc < 18.5) return { label: 'Abaixo do peso', color: 'var(--blue)' };
  if (imc < 25)   return { label: 'Peso normal',    color: 'var(--lime)' };
  if (imc < 30)   return { label: 'Sobrepeso',      color: 'var(--amber)' };
  return            { label: 'Obesidade',           color: 'var(--magenta)' };
}

/* FC máxima EFETIVA — a mesma que gera TSS, CTL e a sugestão de treino (#348).
   Delega a `Metrics.calcFCMax`, que respeita `user.fcMax` quando salvo e cai em
   220−idade quando não.

   Antes isto era `220 - age` aqui dentro, ignorando `user.fcMax` — e o servidor
   ACEITA esse campo (`routes/profile.js:53`). Quem o tivesse salvo via os dois
   Perfis mostrarem um número e o resto do app calcular com outro: as zonas
   exibidas não eram as que geraram o TSS.

   A assinatura mudou de `(age)` para `(user)` de propósito: a regra precisa do
   `fcMax` salvo, e não dava para alcançá-lo a partir da idade. O mobile, que
   reusa esta função (`js/mobile/profile-mobile.js`), foi atualizado junto. */
function calcFCMax(user) {
  if (window.Metrics && typeof window.Metrics.calcFCMax === 'function') {
    return window.Metrics.calcFCMax(user) || 0;
  }
  // Sem o núcleo carregado a tela ainda tem de renderizar: mesma fórmula, e a
  // ordem dos scripts garante que este caminho não acontece em produção.
  const idade = calcAge(user && user.dataNascimento);
  return idade > 0 ? 220 - idade : 0;
}

/* Faixas em BPM derivadas de `window.FC_ZONES` (#364).
   Os limiares estavam RECRAVADOS aqui (0.60/0.70/0.80/0.90) ao lado de um
   `FC_ZONES` que se declara "fonte única de verdade" — então mudar uma fronteira
   lá movia gráficos e rosca mas NÃO mudava o texto "Zona 2: 109–127 BPM" do
   Perfil, em nenhuma das duas superfícies (o mobile consome esta função).
   Z6 continua definida aqui porque ela não é faixa de BPM: é "acima da FCM",
   e o `FC_ZONES` a representa com `max: Infinity`. */
function calcZones(fcm) {
  if (!fcm) return null;
  const Z = (window.FC_ZONES || []).filter((z) => z.max !== Infinity);
  if (Z.length < 5) return null;   // sem a fonte, não inventa faixa
  const tetos = Z.map((z) => Math.round(fcm * z.max));
  const [z1max, z2max, z3max, z4max] = tetos;
  return {
    z1: { max: z1max },
    z2: { min: z1max + 1, max: z2max },
    z3: { min: z2max + 1, max: z3max },
    z4: { min: z3max + 1, max: z4max },
    z5: { min: z4max + 1, max: fcm },
    z6: { min: fcm, max: Infinity, label: 'Sprint (FCM máx)' },
  };
}

/* ── Render: ID Card + Goal metrics + intro + zonas ─────────────────── */
function renderProfile(user) {
  const idade   = calcAge(user.dataNascimento);
  const imc     = calcBMI(user.pesoAtual, user.altura);
  const imcMeta = calcBMI(user.pesoMeta,  user.altura);
  const fcm     = calcFCMax(user);
  const perda   = +(((user.pesoAtual || 0) - (user.pesoMeta || 0)).toFixed(1));
  const info    = bmiInfo(imc);

  // ── ID Card ───────────────────────────────
  const avatarEl = document.getElementById('profile-avatar');
  if (avatarEl && window.Avatar) {
    if (user.nome) {
      const src = user.hasAvatar
        ? '/api/user/avatar?ts=' + encodeURIComponent(user.avatarUpdatedAt || '')
        : null;
      avatarEl.innerHTML = window.Avatar.html({ name: user.nome, src, size: 'lg' });
      window.Avatar.wireFallbacks(avatarEl);
    } else {
      avatarEl.innerHTML = '<i class="fa-solid fa-user"></i>';
    }
  }
  setText('stat-nome',   user.nome || '—');
  setHTML('stat-idade',  idade ? `${idade}` : '—');
  setHTML('stat-altura', user.altura ? `${user.altura}` : '—');
  setHTML('stat-peso',
    user.pesoAtual
      ? `${user.pesoAtual.toFixed(1).replace('.', ',')}<span class="unit">kg</span>`
      : '—');
  setHTML('stat-imc',
    imc
      ? `<span style="color:${info.color}">${imc.toString().replace('.', ',')}</span> <span class="unit">${info.label}</span>`
      : '—');
  setHTML('stat-bike',
    user.bikeModelo
      ? `${escHTML(user.bikeModelo)} · ${(user.bikePeso || 0).toFixed(1).replace('.', ',')} <span class="unit">kg</span>`
      : '—');

  // ── Goal metrics ──────────────────────────
  setHTML('stat-meta', user.pesoMeta
    ? `${Math.round(user.pesoMeta)}<span class="unit" style="font-size:14px">kg</span>` : '—');
  setHTML('stat-perda', perda > 0
    ? `−${perda.toString().replace('.', ',')}<span class="unit" style="font-size:14px">kg</span>`
    : (perda < 0
      ? `+${Math.abs(perda).toString().replace('.', ',')}<span class="unit" style="font-size:14px">kg</span>`
      : '—'));
  // Ainda ter peso a perder (valor exibido com "−") é negativo → magenta; já na meta → lime.
  const perdaEl = document.getElementById('stat-perda');
  if (perdaEl) perdaEl.style.color = perda > 0 ? 'var(--magenta)' : 'var(--lime)';
  setHTML('stat-imc-meta',
    imcMeta
      ? `${imcMeta.toString().replace('.', ',')}<span class="unit" style="font-size:14px;color:var(--muted)"> ${bmiInfo(imcMeta).label}</span>`
      : '—');

  // ── Tip box ───────────────────────────────
  if (perda > 0 && user.bikePeso) {
    const sistemaAtual = (user.pesoAtual + user.bikePeso).toFixed(1);
    const sistemaMeta  = (user.pesoMeta  + user.bikePeso).toFixed(1);
    setHTML('goal-tip',
      `<i class="fa-solid fa-circle-info"></i> Perder <strong>${perda.toString().replace('.', ',')} kg</strong> melhora drasticamente a subida. Sistema atual: <strong>${sistemaAtual.replace('.', ',')} kg</strong> → meta <strong>${sistemaMeta.replace('.', ',')} kg</strong>.`);
  } else if (perda < 0) {
    setHTML('goal-tip',
      `<i class="fa-solid fa-circle-info"></i> Sua meta é <strong>ganhar peso</strong>. Foque em treinos de força e nutrição calórica positiva.`);
  } else {
    setHTML('goal-tip',
      `<i class="fa-solid fa-circle-info"></i> Configure suas metas no botão de edição do perfil.`);
  }

  // ── Intro ─────────────────────────────────
  if (user.nome && user.pesoAtual && user.altura) {
    setText('profile-intro',
      `Análise do perfil de ${user.nome}. Com ${user.pesoAtual.toFixed(1).replace('.', ',')}kg e ${user.altura}cm (IMC ${imc.toString().replace('.', ',')} – ${info.label}), o foco é otimizar a relação peso/potência para longos percursos.`);
  } else {
    setText('profile-intro',
      'Configure seus dados no botão de edição do perfil para começar.');
  }

  // ── FC máxima + Zonas FC ──────────────────
  // Render inicial com a FCM estimada (220 − idade); em seguida tenta refinar
  // com o pico real observado no Garmin (assíncrono, não bloqueia).
  updateFcmZones(fcm, idade, user.nome, false);
  refineFcMaxFromGarmin(user);
}

/* ── FC máxima + zonas (reutilizável p/ fórmula ou pico Garmin) ──────── */
function updateFcmZones(fcm, idade, nome, fromGarmin) {
  setHTML('stat-fcm', fcm ? `${fcm}<span class="unit">bpm</span>` : '—');

  const zones = calcZones(fcm);
  if (zones) {
    setText('zone1-range', `< ${zones.z1.max} BPM`);
    setText('zone2-range', `${zones.z2.min} – ${zones.z2.max} BPM`);
    setText('zone3-range', `${zones.z3.min} – ${zones.z3.max} BPM`);
    setText('zone4-range', `${zones.z4.min} – ${zones.z4.max} BPM`);
    setText('zone5-range', `${zones.z5.min} – ${zones.z5.max} BPM`);
    const z6El = document.getElementById('zone6-range');
    if (z6El) z6El.textContent = `> ${zones.z6.min} BPM (Sprint)`;

    const origem = fromGarmin
      ? `FC máx <strong>${fcm} bpm</strong> (pico observado no <strong>Garmin</strong>)`
      : `FCM estimada <strong>${fcm} bpm</strong> (220 − idade)`;
    if (nome) {
      setHTML('zones-subtitle', `Calculado para <strong>${escHTML(nome)}</strong>, ${idade} anos · ${origem}.`);
    } else {
      setHTML('zones-subtitle', `${origem}.`);
    }
  } else {
    ['zone1-range', 'zone2-range', 'zone3-range', 'zone4-range', 'zone5-range', 'zone6-range']
      .forEach(id => setText(id, '—'));
    setText('zones-subtitle', 'Cadastre sua data de nascimento para calcular as zonas.');
  }
}

/* Acrescenta o pico observado ao subtítulo das zonas (#348).
   NÃO toca nas zonas: elas seguem a FC máxima efetiva, que é a que o resto do
   app usa. Quando o pico é MAIOR que a efetiva, diz como adotá-lo — salvar no
   campo `FC máx` do Perfil faz o núcleo inteiro passar a usá-lo. */
function mostrarPicoObservado(pico, fcmEfetiva) {
  const el = document.getElementById('zones-subtitle');
  if (!el) return;
  const maior = pico > (fcmEfetiva || 0);
  const nota = maior
    ? ` Seu maior pico registrado no Garmin é <strong>${pico} bpm</strong> — se quiser que as zonas e o TSS usem esse valor, salve-o no campo <strong>FC máx</strong> do Perfil.`
    : ` Maior pico registrado no Garmin: <strong>${pico} bpm</strong>.`;
  // `insertAdjacentHTML` em vez de reescrever: o subtítulo já traz nome e idade,
  // montados com escape no updateFcmZones.
  el.insertAdjacentHTML('beforeend', nota);
}

/* ── Lê o maior fc_max observado no Garmin (informativo — ver #348) ──── */
async function refineFcMaxFromGarmin(user) {
  if (!window.Api) return;
  try {
    const resp = await window.Api.get('/activities/max-hr?days=365');
    const maxObs = (resp && typeof resp.maxHr === 'number' && isFinite(resp.maxHr)) ? resp.maxHr : 0;
    /* O pico observado deixou de REESCREVER a FC máxima (#348).
       Antes isto fazia `Math.max(fórmula, pico)` e recalculava as zonas: a tela
       passava a mostrar zonas que NENHUM cálculo do app usava — TSS, CTL e a
       sugestão de treino seguem `Metrics.calcFCMax`, que não conhece o pico.
       Mostrar o pico como informação resolve a contradição sem mexer em métrica
       nenhuma: usá-lo no cálculo mudaria TSS/CTL/TSB retroativamente, o que é
       decisão de produto e não refactor.
       A saída fica nas mãos do usuário, e é exata: salvar o pico no campo
       `FC máx` do Perfil faz o app inteiro passar a usá-lo, porque o núcleo
       respeita `user.fcMax`. Faixa plausível mantida (120–230: descarta zero,
       ruído e artefato de sensor). */
    if (maxObs >= 120 && maxObs <= 230) {
      mostrarPicoObservado(Math.round(maxObs), calcFCMax(user || {}));
    }
  } catch (_) { /* mantém a FCM estimada já renderizada */ }
}

/* ── DOM helpers ─────────────────────────────────────────────────────── */
function setText(id, txt) {
  const el = document.getElementById(id);
  if (el) el.textContent = txt;
}
function setHTML(id, html) {
  const el = document.getElementById(id);
  if (el) el.innerHTML = html;
}
function escHTML(s) {
  return String(s ?? '').replace(/[&<>"']/g, m => ({
    '&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'
  }[m]));
}
function escAttr(s) {
  return escHTML(s);
}

/* expor */
window.Profile = {
  render: renderProfile,
  calcAge,
  calcBMI,
  bmiInfo,
  calcFCMax,
  calcZones,
};
