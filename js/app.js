import {
  Vault, S, D, ops, q, COUPLE_FILE, personalFile, PasswordChangedError, isLocalhost,
  newSalt, emptyData, migrate, needsMigration, slugify, uid, RENDIMENTO, parseEnvelope, decryptEnvelope, cleanText,
} from './db.js';
import * as inv from './invest.js';
import { github, parseRepo } from './github.js';
import { diagnoseLogin, showLoginError } from './login-diagnostics.js';
import { deriveKey, deriveRawKey, importRawKey, sealText, openText, ITERATIONS } from './crypto.js';
import { local } from './store.js';
import { icons } from './icons.js';
import { toast, openSheet, closeSheet, openPicker, confirmSheet, busy } from './ui.js';
import { bindNumericKeypad } from './keypad.js';
import {
  esc, applyStyles, money, bindMoneyInput, today, yesterday, currentMonth, shiftMonth,
  monthLabel, monthShort, dayLabel, shortDate, pct, parsePercent, friendlyError, AppError,
} from './utils.js';

const app = document.getElementById('app');
const SPLASH = '<div class="splash"><div class="spinner"></div></div>';
const COLORS = ['#7c5cff', '#a29bfe', '#3b82f6', '#22d3ee', '#34d399', '#84cc16',
  '#fbbf24', '#fb923c', '#ef4444', '#ec4899', '#f472b6', '#94a3b8'];
const TYPE_LABEL = { despesa: 'Despesa', receita: 'Receita', transferencia: 'Transferência' };
const ACCOUNT_TYPE = { corrente: 'Corrente', poupanca: 'Poupança' };
const MIN_PASSWORD = 10;
const TOKEN_URL = 'https://github.com/settings/personal-access-tokens/new';
const LOCAL_DATA = 'test-data';
const LOCAL_COUPLE = 'test-couple';

const state = {
  month: currentMonth(),
  investYear: null, // ano visto em Investimentos (null = ano corrente)
  investPersonFilter: 'todos',
  txFilter: 'todos',
  catTab: 'despesa',
  syncedAt: 0,
};

const showError = (e) => toast(friendlyError(e), { error: true });
const isLocalMode = () => S.mode === 'local';

// =====================================================================
// Inicialização
// =====================================================================
boot();

// Nunca deixa o app preso no "carregando": qualquer erro inesperado na abertura vira uma mensagem.
async function boot() {
  try {
    await bootInner();
  } catch (e) {
    console.error(e);
    renderMessage('Não foi possível abrir', `Erro: ${e?.message || e}`, { retry: true, device: true });
  }
}

async function bootInner() {
  app.innerHTML = SPLASH;
  if (!window.isSecureContext || !window.crypto?.subtle || !window.indexedDB) {
    return renderMessage('Abra pelo endereço correto',
      'O app precisa ser aberto pelo endereço https:// do GitHub Pages (ou, no computador, pelo arquivo abrir-local.bat).');
  }
  let device;
  let key;
  try {
    device = await local.get('device');
    key = await local.get('key');
  } catch {
    return renderMessage('Armazenamento bloqueado',
      'O navegador não permitiu salvar dados neste aparelho (modo anônimo?). Abra em uma aba normal.');
  }
  if (!device) return renderSetup();
  if (device.mode === 'local') {
    if (!isLocalhost()) { await local.clear(); return renderSetup(); }
    return startLocalMode();
  }
  if (!device.profile) { // configuração de uma versão antiga do app
    await local.clear();
    return renderSetup({ message: 'O app foi atualizado. Conecte este aparelho novamente.' });
  }
  if (!key) return renderUnlock(device);
  app.innerHTML = SPLASH;
  try {
    await openSession(device, key);
    enterApp();
  } catch (e) {
    handleOpenError(e, device);
  }
}

async function openSession(device, key) {
  const ref = { owner: device.owner, repo: device.repo };
  const context = { ref, profile: device.profile };
  return diagnoseLogin(context, async (step) => {
    step('Desbloquear credenciais salvas neste aparelho');
    const token = await openText(key, device.token);
    context.token = token;
    const personal = new Vault({
      path: personalFile(device.profile), token, ref, key, salt: device.salt, iter: device.iter || ITERATIONS,
    });
    step('Ler e descriptografar o arquivo pessoal');
    await personal.reload();
    step('Abrir a sessão e os investimentos compartilhados');
    await finishOpen({ mode: 'github', ref, token, profile: device.profile, personal });
  });
}

async function finishOpen({ mode, ref = null, token = null, profile, personal }) {
  Object.assign(S, { mode, ref, token, profile, personal, couple: null, coupleLocked: false });
  if (needsMigration(personal.data)) await personal.commit(migrate);
  await openCouple();
  state.syncedAt = Date.now();
}

// Abre o arquivo do casal com a chave guardada dentro dos dados pessoais.
async function openCouple() {
  S.couple = null;
  S.coupleLocked = false;
  if (isLocalMode()) {
    const v = new Vault({ mode: 'local', localKey: LOCAL_COUPLE });
    await v.reload();
    S.couple = v;
    return;
  }
  const c = D().couple;
  if (!c?.key) { S.coupleLocked = true; return; }
  try {
    const v = new Vault({
      path: COUPLE_FILE, token: S.token, ref: S.ref, key: await importRawKey(c.key), salt: c.salt, iter: c.iter,
    });
    await v.reload();
    S.couple = v;
  } catch (e) {
    if (e instanceof PasswordChangedError || e?.name === 'WrongPasswordError') { S.coupleLocked = true; return; }
    throw e;
  }
}

function handleOpenError(e, device) {
  if (e instanceof PasswordChangedError) {
    return renderUnlock(device, { changed: e, message: 'Sua senha foi alterada em outro aparelho. Digite a nova senha.' });
  }
  if (e?.name === 'WrongPasswordError') return renderUnlock(device, { message: 'Senha incorreta.', error: e });
  if (e?.name === 'GitHubError' && (e.status === 401 || e.status === 404)) {
    return renderSetup({ repo: `${device.owner}/${device.repo}`, message: friendlyError(e) });
  }
  renderMessage('Não foi possível abrir', friendlyError(e), { retry: true, device, error: e });
}

async function saveDevice(device, token, key, remember) {
  await local.set('device', {
    owner: device.owner, repo: device.repo, profile: device.profile,
    salt: device.salt, iter: device.iter, remember,
    token: await sealText(key, token),
  });
  if (remember) await local.set('key', key);
  else await local.del('key');
}

function resetSession() {
  clearTimeout(investTimer);
  Object.assign(S, { mode: null, ref: null, token: null, profile: null, personal: null, couple: null, coupleLocked: false });
}

async function disconnect() {
  resetSession();
  closeSheet();
  await local.clear();
  renderSetup();
}

async function startLocalMode() {
  let data = await local.get(LOCAL_DATA);
  if (!data) { data = emptyData('Você'); await local.set(LOCAL_DATA, data); }
  if (!(await local.get(LOCAL_COUPLE))) await local.set(LOCAL_COUPLE, inv.emptyCouple('voce', data.name));
  await local.set('device', { mode: 'local' });
  const personal = new Vault({ mode: 'local', localKey: LOCAL_DATA });
  await personal.reload();
  await finishOpen({ mode: 'local', profile: 'voce', personal });
  enterApp();
}

// =====================================================================
// Telas de entrada
// =====================================================================
function authShell(icon, title, subtitle, body) {
  return `
    <div class="auth">
      <div class="brand">
        <div class="logo">${icon}</div>
        <h1>${esc(title)}</h1>
        <p>${esc(subtitle)}</p>
      </div>
      ${body}
    </div>`;
}

function rememberCheckbox(checked = true) {
  return `
    <label class="check">
      <input type="checkbox" id="remember" ${checked ? 'checked' : ''}>
      <span>Lembrar neste aparelho<br><span class="muted small">Desmarque para pedir a senha toda vez que abrir.</span></span>
    </label>`;
}

function pwField(id, label, autocomplete = 'current-password') {
  return `<div class="field"><label for="${id}">${label}</label>
    <input class="input" id="${id}" type="password" autocomplete="${autocomplete}" maxlength="200"></div>`;
}

function renderMessage(title, text, { retry = false, device = null, error = null } = {}) {
  app.innerHTML = authShell(icons.wallet, title, '', `
    <div class="card">
      <div id="message-error">${esc(text)}</div>
      ${retry ? '<button class="btn btn-primary btn-block" id="retry" type="button">Tentar de novo</button>' : ''}
      ${device ? '<button class="btn btn-ghost btn-block" id="disconnect" type="button">Desconectar este aparelho</button>' : ''}
    </div>`);
  app.querySelector('#retry')?.addEventListener('click', boot);
  app.querySelector('#disconnect')?.addEventListener('click', disconnect);
  if (error) showLoginError(app.querySelector('#message-error'), error);
}

// Liga um formulário: valida, roda a ação com o botão "Aguarde…" e mostra erros.
function onSubmit(form, errorEl, action, loginContext = null) {
  form.addEventListener('submit', (ev) => {
    ev.preventDefault();
    errorEl.textContent = '';
    const submitter = ev.submitter || form.querySelector('[type="submit"]');
    busy(submitter, async () => {
      try {
        if (loginContext) await diagnoseLogin(loginContext(), (step) => action(submitter, step));
        else await action(submitter);
      } catch (e) { showLoginError(errorEl, e); }
    });
  });
}
const val = (root, sel) => root.querySelector(sel).value;
const fail = (msg) => { throw new AppError(msg); };

function checkNewPassword(p1, p2, what = 'A senha') {
  if (p1.length < MIN_PASSWORD) fail(`${what} precisa ter pelo menos ${MIN_PASSWORD} caracteres.`);
  if (p1 !== p2) fail(`${what}: as duas digitações não conferem.`);
}

// ---------- Passo 1: repositório + token ----------
function renderSetup({ repo = '', message = '' } = {}) {
  app.innerHTML = authShell(icons.wallet, 'Finanças', 'Conectar este aparelho', `
    <form class="card" id="setup-form" novalidate>
      <h2>Repositório de dados</h2>
      <p class="note">Os dados ficam criptografados em um repositório <b>privado</b> do seu GitHub.</p>
      <div class="field">
        <label for="repo">Repositório (usuário/nome)</label>
        <input class="input" id="repo" autocomplete="off" autocapitalize="none" spellcheck="false"
          placeholder="seu-usuario/financas-dados" value="${esc(repo)}">
      </div>
      <div class="field">
        <label for="token">Token de acesso</label>
        <input class="input" id="token" type="password" autocomplete="off" autocapitalize="none" spellcheck="false"
          placeholder="github_pat_…">
        <div class="note"><a href="${TOKEN_URL}" target="_blank" rel="noopener noreferrer">Criar token no GitHub</a>
          — tipo <b>fine-grained</b>, só o repositório de dados, permissão <b>Contents: Read and write</b>.</div>
      </div>
      <div class="form-error" id="setup-error">${esc(message)}</div>
      <button class="btn btn-primary btn-block" type="submit">Continuar</button>
    </form>
    ${isLocalhost() ? `
    <div class="divider">ou</div>
    <div class="card">
      <h2>Modo de teste</h2>
      <p class="note">Use o app no computador sem GitHub. Os dados ficam só neste navegador
        (esta opção só aparece quando o app é aberto pelo localhost).</p>
      <button class="btn btn-block" type="button" id="test-mode">Testar sem GitHub</button>
    </div>` : ''}`);

  app.querySelector('#test-mode')?.addEventListener('click', startLocalMode);
  const form = app.querySelector('#setup-form');
  onSubmit(form, app.querySelector('#setup-error'), async (_, step) => {
    step('Validar repositório e formato do token');
    const ref = parseRepo(val(form, '#repo')) || fail('Informe o repositório no formato usuario/nome.');
    const token = val(form, '#token').trim();
    if (!/^(github_pat_|ghp_)[A-Za-z0-9_]{20,}$/.test(token)) fail('Token inválido. Ele começa com github_pat_.');
    step('Consultar acesso ao repositório');
    const info = await github.getRepo(token, ref);
    if (!info.private) fail('Por segurança, o repositório de dados precisa ser PRIVADO. Altere em Settings → General → Danger Zone.');
    step('Ler o cadastro compartilhado em casal.json');
    const res = await github.getFile(token, ref, COUPLE_FILE);
    if (res.notFound) renderFirstSetup(ref, token);
    else renderCouplePassword(ref, token, parseEnvelope(res.text));
  }, () => ({ ref: parseRepo(val(form, '#repo')), token: val(form, '#token').trim() }));
}

// ---------- Primeira configuração (ninguém usou ainda) ----------
function renderFirstSetup(ref, token) {
  app.innerHTML = authShell(icons.users, 'Primeira configuração', `${ref.owner}/${ref.repo}`, `
    <form class="card" id="first-form" novalidate>
      <div class="field"><label for="name">Seu nome</label>
        <input class="input" id="name" maxlength="40" autocomplete="given-name"></div>

      <div class="info"><b>Senha pessoal:</b> protege os seus lançamentos. Só você sabe e só você vê.</div>
      ${pwField('pw1', 'Sua senha pessoal', 'new-password')}
      ${pwField('pw2', 'Repita sua senha pessoal', 'new-password')}

      <div class="info"><b>Senha do casal:</b> protege só a seção Investimentos, que vocês dois veem.
        Combine com sua esposa — ela vai usar essa mesma senha.</div>
      ${pwField('cpw1', 'Senha do casal', 'off')}
      ${pwField('cpw2', 'Repita a senha do casal', 'off')}

      <div class="warn">Mínimo de ${MIN_PASSWORD} caracteres (uma frase é ótimo) e as duas senhas precisam ser diferentes.
        <b>Anote as senhas em lugar seguro:</b> se forem esquecidas, não há como recuperar os dados.</div>
      ${rememberCheckbox()}
      <div class="form-error" id="first-error"></div>
      <button class="btn btn-primary btn-block" type="submit">Criar</button>
      <button class="btn btn-ghost btn-block" type="button" id="back">Voltar</button>
    </form>`);
  app.querySelector('#back').addEventListener('click', () => renderSetup({ repo: `${ref.owner}/${ref.repo}` }));
  const form = app.querySelector('#first-form');
  const pending = {};
  onSubmit(form, app.querySelector('#first-error'), async () => {
    const name = cleanText(val(form, '#name'), 40) || fail('Informe seu nome.');
    const pw = val(form, '#pw1');
    const cpw = val(form, '#cpw1');
    checkNewPassword(pw, val(form, '#pw2'), 'A senha pessoal');
    checkNewPassword(cpw, val(form, '#cpw2'), 'A senha do casal');
    if (pw === cpw) fail('A senha pessoal precisa ser diferente da senha do casal.');
    const profile = slugify(name);

    const cSalt = pending.coupleInfo?.salt || newSalt();
    const cRaw = await deriveRawKey(cpw, cSalt, ITERATIONS);
    if (pending.coupleInfo && pending.coupleInfo.key !== cRaw) fail('Para concluir este cadastro, use a mesma senha do casal da primeira tentativa.');
    pending.coupleInfo = { key: cRaw, salt: cSalt, iter: ITERATIONS };
    const couple = new Vault({ path: COUPLE_FILE, token, ref, key: await importRawKey(cRaw), salt: cSalt, iter: ITERATIONS });
    await createPersonal({
      ref, token, profile, name, pw,
      coupleInfo: pending.coupleInfo,
      remember: form.querySelector('#remember').checked,
      pending,
      register: async () => {
        const existing = await github.getFile(token, ref, COUPLE_FILE);
        if (existing.notFound) await couple.create(inv.emptyCouple(profile, name));
        else {
          await couple.accept(existing);
          if (!couple.data.people?.[profile]) fail('O cadastro compartilhado mudou. Volte e conecte novamente.');
        }
      },
    });
    toast('Tudo pronto! Comece criando suas contas.');
  });
}

async function createPersonal({ ref, token, profile, name, pw, coupleInfo, remember, register, pending = {} }) {
  if (pending.profile && (pending.profile !== profile || pending.name !== name)) {
    fail('Para concluir a tentativa anterior, mantenha o mesmo nome de perfil.');
  }
  const salt = pending.salt || newSalt();
  const key = await deriveKey(pw, salt, ITERATIONS);
  const personal = new Vault({ path: personalFile(profile), token, ref, key, salt, iter: ITERATIONS });
  const data = emptyData(name);
  data.couple = coupleInfo;
  const existing = await github.getFile(token, ref, personal.path);
  if (existing.notFound) {
    // Guarda somente a identidade da tentativa, para retomar se a resposta se perder.
    Object.assign(pending, { profile, name, salt });
    await personal.create(data);
  } else {
    if (!pending.salt) fail('O arquivo deste perfil já existe. Volte e entre com a senha pessoal; nenhum dado foi substituído.');
    await personal.accept(existing);
    if (personal.data.couple?.key !== coupleInfo.key) fail('O arquivo pertence a outro cadastro. Volte e conecte novamente.');
  }
  // O perfil só fica disponível para login depois de seu arquivo existir no GitHub.
  if (register) await register();
  await saveDevice({ owner: ref.owner, repo: ref.repo, profile, salt, iter: ITERATIONS }, token, key, remember);
  await finishOpen({ mode: 'github', ref, token, profile, personal });
  enterApp();
}

// ---------- Já existe: senha do casal → escolher perfil ----------
function renderCouplePassword(ref, token, env) {
  app.innerHTML = authShell(icons.users, 'Senha do casal', `${ref.owner}/${ref.repo}`, `
    <form class="card" id="cpw-form" novalidate>
      <p class="note">Digite a senha do casal (a da seção Investimentos) para continuar.</p>
      ${pwField('cpw', 'Senha do casal', 'off')}
      <div class="form-error" id="cpw-error"></div>
      <button class="btn btn-primary btn-block" type="submit">Continuar</button>
      <button class="btn btn-ghost btn-block" type="button" id="back">Voltar</button>
    </form>`);
  app.querySelector('#back').addEventListener('click', () => renderSetup({ repo: `${ref.owner}/${ref.repo}` }));
  const form = app.querySelector('#cpw-form');
  onSubmit(form, app.querySelector('#cpw-error'), async (_, step) => {
    step('Validar a senha do casal e abrir a lista de perfis');
    const raw = await deriveRawKey(val(form, '#cpw'), env.kdf.salt, env.kdf.iter);
    const data = await decryptEnvelope(env, await importRawKey(raw));
    renderChooseProfile(ref, token, { raw, salt: env.kdf.salt, iter: env.kdf.iter, data });
  }, () => ({ ref, token }));
}

function renderChooseProfile(ref, token, ci) {
  const people = Object.entries(ci.data.people || {});
  app.innerHTML = authShell(icons.users, 'Quem é você?', `${ref.owner}/${ref.repo}`, `
    <p class="note">Qualquer pessoa com a senha do casal pode excluir um perfil. É necessário manter pelo menos um.</p>
    <div class="card flush">
      ${people.map(([id, p]) => `
        <div class="profile-row">
          <button class="list-item profile-select" type="button" data-profile="${esc(id)}">
            <span class="icon-circle">${icons.users}</span>
            <span class="main"><div class="title">${esc(p.name)}</div></span>
            <span class="chev">${icons.right}</span>
          </button>
          <button class="profile-delete" type="button" data-delete-profile="${esc(id)}"
            aria-label="Excluir perfil de ${esc(p.name)}" ${people.length <= 1 ? 'disabled title="É necessário manter pelo menos um perfil"' : ''}>
            Excluir
          </button>
        </div>`).join('')}
      <button class="list-item" type="button" id="new-profile">
        <span class="icon-circle green">${icons.plus}</span>
        <span class="main"><div class="title">Sou uma pessoa nova</div><div class="subtitle">Criar meu perfil com minha senha</div></span>
      </button>
    </div>`);
  app.querySelectorAll('[data-profile]').forEach((b) => b.addEventListener('click', () => {
    renderProfilePassword(ref, token, ci, b.dataset.profile);
  }));
  app.querySelectorAll('[data-delete-profile]').forEach((b) => b.addEventListener('click', async () => {
    const profile = b.dataset.deleteProfile;
    const name = ci.data.people[profile]?.name || profile;
    const ok = await confirmSheet({
      title: `Excluir o perfil de ${name}?`,
      message: 'Isso apaga permanentemente os lançamentos dessa pessoa e o histórico dela em Investimentos. O perfil será removido para todos os usuários.',
      confirmText: 'Excluir perfil',
      danger: true,
    });
    if (!ok) return;
    await busy(b, async () => {
      try {
        await deleteProfile(ref, token, ci, profile);
        toast(`Perfil de ${name} excluído.`);
        renderChooseProfile(ref, token, ci);
      } catch (e) { showError(e); }
    });
  }));
  app.querySelector('#new-profile').addEventListener('click', () => renderNewProfile(ref, token, ci));
}

async function deleteProfile(ref, token, ci, profile) {
  const couple = new Vault({
    path: COUPLE_FILE, token, ref, key: await importRawKey(ci.raw), salt: ci.salt, iter: ci.iter,
  });
  await couple.reload();
  if (!couple.data.people?.[profile]) fail('Esse perfil já foi removido. Atualize a tela.');
  if (Object.keys(couple.data.people).length <= 1) fail('É necessário manter pelo menos um perfil.');

  const file = await github.getFile(token, ref, personalFile(profile));
  let personalFileDeleted = false;
  if (!file.notFound) {
    try {
      await github.deleteFile(token, ref, personalFile(profile), file.sha, 'Atualização pelo app');
      personalFileDeleted = true;
    } catch (e) {
      if (e?.status !== 404) throw e;
      personalFileDeleted = true;
    }
  }

  try {
    await couple.commit((data) => inv.coupleOps.removePerson(data, profile));
    await couple.flush();
  } catch (e) {
    if (personalFileDeleted) {
      throw new AppError(`Os dados pessoais foram apagados, mas não foi possível atualizar a lista de perfis. Tente excluir o perfil novamente. ${friendlyError(e)}`);
    }
    throw e;
  }
  ci.data = couple.data;
}

function renderProfilePassword(ref, token, ci, profile) {
  const name = ci.data.people[profile]?.name || profile;
  app.innerHTML = authShell(icons.lock, `Olá, ${name}!`, 'Digite sua senha pessoal', `
    <form class="card" id="pp-form" novalidate>
      ${pwField('pw', 'Sua senha pessoal')}
      ${rememberCheckbox()}
      <div class="form-error" id="pp-error"></div>
      <button class="btn btn-block hidden" type="button" id="complete-profile">Concluir cadastro incompleto</button>
      <button class="btn btn-primary btn-block" type="submit">Entrar</button>
      <button class="btn btn-ghost btn-block" type="button" id="back">Voltar</button>
    </form>`);
  app.querySelector('#back').addEventListener('click', () => renderChooseProfile(ref, token, ci));
  const form = app.querySelector('#pp-form');
  const repair = app.querySelector('#complete-profile');
  repair.addEventListener('click', () => renderCompleteProfile(ref, token, ci, profile));
  form.addEventListener('submit', () => { repair.classList.add('hidden'); });
  const loginContext = { ref, token, profile, name, onMissingPersonal: () => { repair.classList.remove('hidden'); } };
  onSubmit(form, app.querySelector('#pp-error'), async (_, step) => {
    step('Buscar o arquivo pessoal no GitHub');
    const res = await github.getFile(token, ref, personalFile(profile));
    if (res.notFound) throw res.error;
    step('Validar o formato do arquivo pessoal');
    const env = parseEnvelope(res.text);
    step('Validar a senha pessoal e descriptografar os dados');
    const key = await deriveKey(val(form, '#pw'), env.kdf.salt, env.kdf.iter);
    const personal = new Vault({ path: personalFile(profile), token, ref, key, salt: env.kdf.salt, iter: env.kdf.iter });
    await personal.accept(res);
    step('Atualizar o vínculo com os investimentos');
    if (personal.data.couple?.key !== ci.raw) {
      await personal.commit((d) => { d.couple = { key: ci.raw, salt: ci.salt, iter: ci.iter }; });
    }
    step('Salvar o acesso neste aparelho');
    await saveDevice({ owner: ref.owner, repo: ref.repo, profile, salt: personal.salt, iter: personal.iter },
      token, key, form.querySelector('#remember').checked);
    step('Abrir a sessão e os investimentos compartilhados');
    await finishOpen({ mode: 'github', ref, token, profile, personal });
    enterApp();
  }, () => loginContext);
}

function renderCompleteProfile(ref, token, ci, profile) {
  const name = ci.data.people[profile]?.name || profile;
  app.innerHTML = authShell(icons.users, 'Concluir cadastro', name, `
    <form class="card" id="complete-form" novalidate>
      <p class="note">O nome está cadastrado, mas o arquivo pessoal não foi encontrado.
        Esta opção cria os dados pessoais vazios para quem nunca conseguiu usar este perfil.
        O perfil e o histórico compartilhado de investimentos serão mantidos.</p>
      <p class="warn">Se você já salvou lançamentos neste perfil, recupere o arquivo original antes de continuar.
        Esta opção não recupera lançamentos antigos.</p>
      ${pwField('pw1', 'Defina sua senha pessoal', 'new-password')}
      ${pwField('pw2', 'Repita sua senha pessoal', 'new-password')}
      ${rememberCheckbox()}
      <div class="form-error" id="complete-error"></div>
      <button class="btn btn-primary btn-block" type="submit">Criar dados pessoais e entrar</button>
      <button class="btn btn-ghost btn-block" type="button" id="back">Voltar</button>
    </form>`);
  app.querySelector('#back').addEventListener('click', () => renderProfilePassword(ref, token, ci, profile));
  const form = app.querySelector('#complete-form');
  const pending = {};
  onSubmit(form, app.querySelector('#complete-error'), async (_, step) => {
    step('Validar a nova senha pessoal');
    const pw = val(form, '#pw1');
    checkNewPassword(pw, val(form, '#pw2'), 'A senha pessoal');
    if ((await deriveRawKey(pw, ci.salt, ci.iter)) === ci.raw) fail('A senha pessoal precisa ser diferente da senha do casal.');
    step('Confirmar o cadastro compartilhado atual');
    const couple = new Vault({ path: COUPLE_FILE, token, ref, key: await importRawKey(ci.raw), salt: ci.salt, iter: ci.iter });
    await couple.reload();
    if (!couple.data.people?.[profile]) fail('Este perfil foi removido. Volte e conecte novamente.');
    step('Criar o arquivo pessoal e abrir a sessão');
    await createPersonal({ ref, token, profile, name, pw,
      coupleInfo: { key: ci.raw, salt: ci.salt, iter: ci.iter },
      remember: form.querySelector('#remember').checked, pending });
  }, () => ({ ref, token, profile, name }));
}

function renderNewProfile(ref, token, ci) {
  app.innerHTML = authShell(icons.users, 'Novo perfil', `${ref.owner}/${ref.repo}`, `
    <form class="card" id="np-form" novalidate>
      <div class="field"><label for="name">Seu nome</label>
        <input class="input" id="name" maxlength="40" autocomplete="given-name"></div>
      <div class="info"><b>Senha pessoal:</b> protege os seus lançamentos. Só você sabe e só você vê.
        Precisa ser diferente da senha do casal.</div>
      ${pwField('pw1', 'Sua senha pessoal', 'new-password')}
      ${pwField('pw2', 'Repita sua senha pessoal', 'new-password')}
      <div class="warn">Mínimo de ${MIN_PASSWORD} caracteres. <b>Anote em lugar seguro:</b> se for esquecida, não há como recuperar seus dados.</div>
      ${rememberCheckbox()}
      <div class="form-error" id="np-error"></div>
      <button class="btn btn-primary btn-block" type="submit">Criar meu perfil</button>
      <button class="btn btn-ghost btn-block" type="button" id="back">Voltar</button>
    </form>`);
  app.querySelector('#back').addEventListener('click', () => renderChooseProfile(ref, token, ci));
  const form = app.querySelector('#np-form');
  const pending = {};
  onSubmit(form, app.querySelector('#np-error'), async () => {
    const name = cleanText(val(form, '#name'), 40) || fail('Informe seu nome.');
    const pw = val(form, '#pw1');
    checkNewPassword(pw, val(form, '#pw2'), 'A senha pessoal');
    if ((await deriveRawKey(pw, ci.salt, ci.iter)) === ci.raw) fail('A senha pessoal precisa ser diferente da senha do casal.');

    const couple = new Vault({ path: COUPLE_FILE, token, ref, key: await importRawKey(ci.raw), salt: ci.salt, iter: ci.iter });
    await couple.reload();
    const taken = Object.keys(couple.data.people || {});
    let profile = pending.profile || slugify(name, taken);
    while (!pending.profile && !(await github.getFile(token, ref, personalFile(profile))).notFound) {
      taken.push(profile);
      profile = slugify(name, taken);
    }
    await createPersonal({
      ref, token, profile, name, pw,
      coupleInfo: { key: ci.raw, salt: ci.salt, iter: ci.iter },
      remember: form.querySelector('#remember').checked,
      pending,
      register: async () => {
        await couple.commit((c) => {
          if (!c.people[profile]) inv.coupleOps.addPerson(c, profile, name);
        });
        await couple.flush();
      },
    });
  });
}

// ---------- Desbloqueio (aparelho já conectado) ----------
function renderUnlock(device, { message = '', changed = null, error = null } = {}) {
  resetSession();
  closeSheet();
  app.innerHTML = authShell(icons.lock, 'App bloqueado', `${device.owner}/${device.repo}`, `
    <form class="card" id="unlock-form" novalidate>
      ${pwField('pw', 'Sua senha pessoal')}
      ${rememberCheckbox(device.remember !== false)}
      <div class="form-error" id="unlock-error">${esc(message)}</div>
      <button class="btn btn-primary btn-block" type="submit">Desbloquear</button>
      <button class="btn btn-ghost btn-block" type="button" id="disconnect">Desconectar este aparelho</button>
      <p class="note">Se a senha foi trocada no outro aparelho e a nova não funcionar aqui, desconecte e conecte de novo.</p>
    </form>`);
  app.querySelector('#disconnect').addEventListener('click', async () => {
    const ok = await confirmSheet({
      title: 'Desconectar este aparelho?',
      message: 'O token e a chave serão apagados deste aparelho. Seus dados continuam no GitHub.',
      confirmText: 'Desconectar', danger: true,
    });
    if (ok) await disconnect();
  });
  const form = app.querySelector('#unlock-form');
  if (error) showLoginError(app.querySelector('#unlock-error'), error);
  onSubmit(form, app.querySelector('#unlock-error'), async () => {
    const pw = val(form, '#pw');
    const remember = form.querySelector('#remember').checked;
    try {
      if (changed) {
        // Senha nova (alterada em outro aparelho): o token já está em memória.
        const v = changed.vault;
        const key = await deriveKey(pw, changed.env.kdf.salt, changed.env.kdf.iter);
        Object.assign(v, { key, salt: changed.env.kdf.salt, iter: changed.env.kdf.iter });
        await v.reload();
        await finishOpen({ mode: 'github', ref: v.ref, token: v.token, profile: device.profile, personal: v });
        await saveDevice({ ...device, salt: v.salt, iter: v.iter }, v.token, key, remember);
        return enterApp();
      }
      const key = await deriveKey(pw, device.salt, device.iter || ITERATIONS);
      await openSession(device, key);
      await saveDevice(device, S.token, key, remember);
      enterApp();
    } catch (e) {
      if (e instanceof PasswordChangedError) {
        renderUnlock(device, { changed: e, message: 'Sua senha foi alterada em outro aparelho. Digite a nova senha.' });
        return;
      }
      throw e;
    }
  });
}

// Erros durante o uso (token expirado, senha trocada em outro aparelho…)
async function handleSessionError(e) {
  if (e instanceof PasswordChangedError) {
    if (e.vault === S.couple) {
      S.couple = null;
      S.coupleLocked = true;
      route();
      return;
    }
    const device = await local.get('device');
    if (device) {
      renderUnlock(device, { changed: e, message: 'Sua senha foi alterada em outro aparelho. Digite a nova senha.' });
      return;
    }
  }
  showError(e);
}

// =====================================================================
// Estrutura principal e rotas
// =====================================================================
function enterApp() {
  closeSheet();
  app.innerHTML = `
    ${isLocalMode() ? '<div class="test-banner">Modo de teste — os dados ficam só neste navegador</div>' : ''}
    <div id="view" class="view"></div>
    <nav class="tabbar">
      <a href="#/inicio" data-tab="inicio">${icons.home}<span>Início</span></a>
      <a href="#/transacoes" data-tab="transacoes">${icons.list}<span>Lançamentos</span></a>
      <button class="fab" id="fab" type="button" aria-label="Novo lançamento">${icons.plus}</button>
      <a href="#/investimentos" data-tab="investimentos">${icons.chart}<span>Investimentos</span></a>
      <a href="#/mais" data-tab="mais">${icons.menu}<span>Mais</span></a>
    </nav>`;
  app.querySelector('#fab').addEventListener('click', openNewMenu);
  route();
  scheduleInvestSync(300);
}

const routes = {
  inicio: viewHome,
  transacoes: viewTransactions,
  investimentos: viewInvest,
  orcamento: viewBudget,
  mais: viewMore,
  contas: viewAccounts,
  categorias: viewCategories,
};
const TAB_OF = { contas: 'mais', categorias: 'mais', orcamento: 'inicio' };

function route() {
  const view = document.getElementById('view');
  if (!S.personal || !view) return;
  const name = location.hash.replace(/^#\/?/, '') || 'inicio';
  const render = routes[name] || viewHome;
  const tab = TAB_OF[name] || (routes[name] ? name : 'inicio');
  app.querySelectorAll('.tabbar a').forEach((a) => a.classList.toggle('active', a.dataset.tab === tab));
  const { html, bind } = render();
  view.dataset.page = name;
  view.innerHTML = html;
  applyStyles(view);
  bindMonthSwitch(view);
  bindTxClicks(view);
  bind?.(view);
}
window.addEventListener('hashchange', route);

// Salva uma alteração nos dados PESSOAIS e redesenha a tela.
async function save(mutate) {
  try {
    await S.personal.commit(mutate);
    state.syncedAt = Date.now();
    scheduleInvestSync();
  } finally {
    route();
  }
}

// Publica os totais mensais da poupança (só os totais!) no arquivo do casal.
let investTimer = null;
function scheduleInvestSync(delay = 1500) {
  clearTimeout(investTimer);
  investTimer = setTimeout(() => syncInvest().catch(handleSessionError), delay);
}
async function syncInvest() {
  if (!S.couple || !S.personal) return;
  const computed = inv.computeMyMonths(D(), currentMonth());
  const me = S.couple.data.people?.[S.profile];
  const next = inv.mergeMonths(me?.months, computed);
  if (me && me.name === D().name && JSON.stringify(me.months) === JSON.stringify(next)) return;
  await S.couple.commit((c) => inv.coupleOps.publishMine(c, S.profile, D().name, computed));
}

async function sync({ silent = true } = {}) {
  if (!S.personal) return;
  Vault.flushAll();
  try {
    let changed = await S.personal.pull();
    if (S.couple) changed = (await S.couple.pull()) || changed;
    state.syncedAt = Date.now();
    if (changed && !document.querySelector('.sheet')) route();
    if (!silent) toast(changed ? 'Dados atualizados.' : 'Tudo em dia.');
  } catch (e) {
    if (e instanceof PasswordChangedError || !silent || e?.name === 'GitHubError') handleSessionError(e);
  }
}

// Ao voltar para o app, envia o que ficou pendente e busca as novidades.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return;
  Vault.flushAll();
  if (S.personal && Date.now() - state.syncedAt > 20_000) sync();
});

// ---------- Salvamento em segundo plano ----------
// O app não espera o GitHub: a alteração aparece na hora e é enviada por trás.
// O indicador no canto mostra "Salvando…" (só se demorar) ou "Sem internet".
let saveStatusTimer = null;
function updateSaveStatus() {
  const el = document.getElementById('save-status');
  if (!el) return;
  const all = [...Vault.all].filter((v) => v.saving);
  const offline = all.some((v) => v.offline);
  clearTimeout(saveStatusTimer);
  if (!all.length) { el.classList.remove('show', 'offline'); return; }
  const show = () => {
    el.textContent = offline ? 'Sem internet · salvo no aparelho' : 'Salvando…';
    el.classList.toggle('offline', offline);
    el.classList.add('show');
  };
  if (offline || el.classList.contains('show')) show();
  else saveStatusTimer = setTimeout(show, 700);
}
Vault.onStatus = updateSaveStatus;
Vault.onError = (vault, e) => { updateSaveStatus(); handleSessionError(e); };
Vault.onLost = (vault, count) => {
  toast(count === 1
    ? 'Uma alteração não pôde ser salva porque o item foi alterado em outro aparelho.'
    : `${count} alterações não puderam ser salvas porque os itens foram alterados em outro aparelho.`, { error: true });
  if (!document.querySelector('.sheet')) route();
};
window.addEventListener('online', () => Vault.flushAll());
// Fechar a aba no computador com algo pendente: o navegador pergunta antes.
// (No celular não há aviso, mas a cópia criptografada fica no aparelho e é enviada ao reabrir.)
window.addEventListener('beforeunload', (ev) => { if (Vault.anySaving()) ev.preventDefault(); });

function monthSwitch() {
  return `
    <div class="month-switch">
      <button type="button" data-month="-1" aria-label="Mês anterior">${icons.left}</button>
      <span>${esc(monthLabel(state.month))}</span>
      <button type="button" data-month="1" aria-label="Próximo mês">${icons.right}</button>
    </div>`;
}
function bindMonthSwitch(root) {
  root.querySelectorAll('[data-month]').forEach((b) => b.addEventListener('click', () => {
    state.month = shiftMonth(state.month, Number(b.dataset.month));
    route();
  }));
}

function header(title, { back = null, month = false, extra = '', action = '' } = {}) {
  return `
    <header class="header compact">
      <div class="header-top">
        ${back ? `<a class="icon-btn" href="${back}" aria-label="Voltar">${icons.back}</a>` : '<span class="icon-btn"></span>'}
        <h1>${esc(title)}</h1>
        ${action || '<span class="icon-btn"></span>'}
      </div>
      ${month ? monthSwitch() : ''}
      ${extra}
    </header>`;
}

// ---------- Helpers ----------
// Rendimento é lançado como receita (alimenta Investimentos e o saldo da conta),
// mas não conta como receita nos totais nem no balanço do mês.
const isRendimento = (t) => t.type === 'receita' && q.category(t.category_id)?.system === RENDIMENTO;

function monthTotals(txs) {
  let inc = 0;
  let exp = 0;
  for (const t of txs) {
    if (t.type === 'receita') { if (!isRendimento(t)) inc += t.amount; }
    else if (t.type === 'despesa') exp += t.amount;
  }
  return { inc, exp };
}

const inTotal = (a) => a.include_in_total !== false;
const totalOf = (accounts) => accounts.filter(inTotal).reduce((s, a) => s + a.balance, 0);

function openAccountsSheet() {
  const accounts = q.accounts();
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>Saldo em contas</h2>
    <div class="card flush">
      ${accounts.length ? accounts.map((a) => accountItem(a, { button: true })).join('') : emptyState(icons.bank, 'Nenhuma conta cadastrada.')}
    </div>
    <div class="btn-row"><a class="btn btn-block" href="#/contas" id="manage-accounts">Gerenciar contas</a></div>`);
  sheet.querySelectorAll('[data-account]').forEach((el) => el.addEventListener('click', () => {
    openAccountForm(q.account(el.dataset.account));
  }));
}

function spentByCategory(txs) {
  const map = new Map();
  for (const t of txs) {
    if (t.type !== 'despesa') continue;
    const k = t.category_id || 'none';
    map.set(k, (map.get(k) || 0) + t.amount);
  }
  return map;
}

function txItem(t) {
  const acc = q.account(t.account_id);
  if (t.type === 'transferencia') {
    const to = q.account(t.to_account_id);
    return `
      <button class="list-item" type="button" data-tx="${esc(t.id)}">
        <span class="icon-circle blue">${icons.transfer}</span>
        <span class="main">
          <div class="title">${esc(t.description || 'Transferência')}</div>
          <div class="subtitle">${esc(acc?.name ?? '?')} → ${esc(to?.name ?? '?')}</div>
        </span>
        <span class="amount transfer">${money(t.amount)}</span>
      </button>`;
  }
  const cat = q.category(t.category_id);
  const isExp = t.type === 'despesa';
  return `
    <button class="list-item" type="button" data-tx="${esc(t.id)}">
      <span class="icon-circle" data-color="${esc(cat?.color || '#94a3b8')}">${isExp ? icons.down : icons.up}</span>
      <span class="main">
        <div class="title">${esc(t.description || cat?.name || 'Sem categoria')}</div>
        <div class="subtitle">${esc(cat?.name || 'Sem categoria')} · ${esc(acc?.name ?? '?')}</div>
      </span>
      <span class="amount ${isExp ? 'neg' : 'pos'}">${isExp ? '- ' : '+ '}${money(t.amount)}</span>
    </button>`;
}

function bindTxClicks(root) {
  root.querySelectorAll('[data-tx]').forEach((el) => el.addEventListener('click', () => {
    const tx = D().transactions.find((t) => t.id === el.dataset.tx);
    if (tx) openTxForm({ tx });
  }));
}

function accountItem(a, { button = false } = {}) {
  const tag = button ? 'button' : 'div';
  return `
    <${tag} class="list-item" ${button ? `type="button" data-account="${esc(a.id)}"` : ''}>
      <span class="icon-circle" data-color="${esc(a.color)}">${a.type === 'poupanca' ? icons.piggy : icons.bank}</span>
      <span class="main">
        <div class="title">${esc(a.name)}</div>
        <div class="subtitle"><span class="tag ${a.type === 'poupanca' ? 'poupanca' : ''}">${ACCOUNT_TYPE[a.type]}</span></div>
      </span>
      <span class="amount ${a.balance < 0 ? 'neg' : 'pos'}">${money(a.balance)}</span>
    </${tag}>`;
}

function emptyState(icon, text, action = '') {
  return `<div class="empty">${icon}<div>${esc(text)}</div>${action}</div>`;
}


// =====================================================================
// Início
// =====================================================================
function viewHome() {
  const ym = currentMonth();
  const txs = q.transactionsOfMonth(ym);
  const budgets = q.budgets(ym);
  const accounts = q.accounts();
  const { inc, exp } = monthTotals(txs);
  const balance = inc - exp;
  const total = totalOf(accounts);

  const spent = spentByCategory(txs);
  const budgetTotal = budgets.reduce((s, b) => s + b.amount, 0);
  const budgetSpent = budgets.reduce((s, b) => s + (spent.get(b.category_id) || 0), 0);
  const p = budgetTotal ? Math.round((budgetSpent / budgetTotal) * 100) : 0;

  const budgetHtml = budgets.length
    ? `<a class="card flush home-budget" href="#/orcamento">
         <div class="budget-item">
           <div class="row"><span class="main">Total</span>${icons.right}</div>
           <div class="budget-remaining">${budgetSpent > budgetTotal ? `Excedeu ${money(budgetSpent - budgetTotal)}` : `Resta ${money(budgetTotal - budgetSpent)}`}</div>
           <div class="progress" data-pct="${p}"><div></div></div>
           <div class="meta"><span>${money(budgetSpent)} de ${money(budgetTotal)}</span><span>${p}%</span></div>
         </div></a>`
    : `<div class="card">${emptyState(icons.target, 'Sem orçamento para este mês.', '<a class="btn" href="#/orcamento">Criar orçamento</a>')}</div>`;

  return {
    html: `
      <header class="header home-header">
        <div class="header-top">
          <div><div class="sub">Olá,</div><h1>${esc(D().name)}</h1></div>
          <button class="icon-btn" type="button" id="refresh" aria-label="Atualizar">${icons.refresh}</button>
        </div>
        <button type="button" class="balance-btn" id="show-accounts" aria-label="Ver contas">
          <div class="balance-label">Saldo em contas ${icons.right}</div>
          <div class="balance-big">${money(total)}</div>
        </button>
        <div class="home-summary">
          <a href="#/transacoes"><span class="icon-circle green">${icons.up}</span><div><div class="label">Receitas</div><div class="value pos">${money(inc)}</div></div></a>
          <a href="#/transacoes"><span class="icon-circle red">${icons.down}</span><div><div class="label">Despesas</div><div class="value neg">${money(exp)}</div></div></a>
        </div>
      </header>
      <div class="content">
        <section class="section">
          <div class="section-title">Planejamento mensal <a href="#/orcamento">Ver</a></div>
          ${budgetHtml}
        </section>
        <section class="section">
          <div class="section-title">Balanço mensal <a href="#/transacoes" id="see-month">Ver</a></div>
          <a class="card month-card" href="#/transacoes">
            <div class="balance-chart" aria-hidden="true">
              <div class="balance-bar income" data-pct="${inc ? Math.max(5, inc / Math.max(inc, exp) * 100) : 0}"></div>
              <div class="balance-bar expense" data-pct="${exp ? Math.max(5, exp / Math.max(inc, exp) * 100) : 0}"></div>
            </div>
            <div class="balance-rows">
              <div><span>Receitas</span><span class="pos">${money(inc)}</span></div>
              <div><span>Despesas</span><span class="neg">${money(exp)}</span></div>
              <div class="balance-total"><span>Balanço</span><span class="${balance < 0 ? 'neg' : ''}">${money(balance)}</span></div>
            </div>
          </a>
        </section>
      </div>`,
    bind(root) {
      const btn = root.querySelector('#refresh');
      btn.addEventListener('click', () => busy(btn, () => sync({ silent: false })));
      root.querySelector('#show-accounts').addEventListener('click', openAccountsSheet);
      // A Início é sempre do mês atual: os atalhos abrem as telas nesse mês.
      root.querySelectorAll('a[href="#/transacoes"], a[href="#/orcamento"]').forEach((a) =>
        a.addEventListener('click', () => { state.month = currentMonth(); }));
    },
  };
}

// =====================================================================
// Lançamentos
// =====================================================================
function viewTransactions() {
  const txs = q.transactionsOfMonth(state.month);
  const { inc, exp } = monthTotals(txs);
  const filtered = state.txFilter === 'todos' ? txs : txs.filter((t) => t.type === state.txFilter);

  const groups = new Map();
  for (const t of filtered) {
    if (!groups.has(t.date)) groups.set(t.date, []);
    groups.get(t.date).push(t);
  }
  const listHtml = filtered.length
    ? [...groups].map(([date, items]) => `
        <div class="day-header"><span>${esc(dayLabel(date))}</span><span>${esc(shortDate(date))}</span></div>
        <div class="card flush">${items.map(txItem).join('')}</div>`).join('')
    : `<div class="card">${emptyState(icons.receipt, 'Nenhum lançamento encontrado.')}</div>`;

  const filters = [['todos', 'Todos'], ['despesa', 'Despesas'], ['receita', 'Receitas'], ['transferencia', 'Transferências']];
  const balance = inc - exp;
  return {
    html: `
      ${header('Transações', { month: true })}
      <div class="content">
        <div class="summary three section">
          <div class="card"><div class="label">Receitas</div><div class="value pos">${money(inc)}</div></div>
          <div class="card"><div class="label">Despesas</div><div class="value neg">${money(exp)}</div></div>
          <div class="card"><div class="label">Balanço</div><div class="value ${balance < 0 ? 'neg' : 'pos'}">${money(balance)}</div></div>
        </div>
        <div class="chips section">
          ${filters.map(([k, label]) => `<button type="button" class="chip ${state.txFilter === k ? 'active' : ''}" data-filter="${k}">${label}</button>`).join('')}
        </div>
        ${listHtml}
      </div>`,
    bind(root) {
      root.querySelectorAll('[data-filter]').forEach((b) => b.addEventListener('click', () => {
        state.txFilter = b.dataset.filter;
        route();
      }));
    },
  };
}

// ---------- Menu do botão "+" ----------
function openNewMenu() {
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>Novo lançamento</h2>
    <div class="card flush">
      <button class="list-item" type="button" data-new="despesa"><span class="icon-circle red">${icons.down}</span><span class="main"><div class="title">Despesa</div><div class="subtitle">Gastos e pagamentos</div></span><span class="chev">${icons.right}</span></button>
      <button class="list-item" type="button" data-new="receita"><span class="icon-circle green">${icons.up}</span><span class="main"><div class="title">Receita</div><div class="subtitle">Salário e rendimentos</div></span><span class="chev">${icons.right}</span></button>
      <button class="list-item" type="button" data-new="transferencia"><span class="icon-circle blue">${icons.transfer}</span><span class="main"><div class="title">Transferência</div><div class="subtitle">Entre suas contas</div></span><span class="chev">${icons.right}</span></button>
    </div>`);
  sheet.querySelectorAll('[data-new]').forEach((b) => b.addEventListener('click', () => openTxForm({ type: b.dataset.new })));
}

// ---------- Formulário de lançamento ----------
const defaultDate = (type) => (type === 'despesa' ? yesterday() : today());

function openTxForm({ type = 'despesa', tx = null } = {}) {
  const accountUsage = new Map();
  const categoryUsage = new Map();
  for (const t of D().transactions) {
    for (const id of new Set([t.account_id, t.to_account_id].filter(Boolean))) {
      accountUsage.set(id, (accountUsage.get(id) || 0) + 1);
    }
    if (t.category_id) categoryUsage.set(t.category_id, (categoryUsage.get(t.category_id) || 0) + 1);
  }
  const byUsage = usage => (a, b) => (usage.get(b.id) || 0) - (usage.get(a.id) || 0) || a.name.localeCompare(b.name, 'pt-BR');
  const accounts = q.accounts().sort(byUsage(accountUsage));
  if (!accounts.length) {
    closeSheet();
    toast('Crie uma conta primeiro.');
    location.hash = '#/contas';
    return;
  }
  let current = tx ? tx.type : type;
  let dateTouched = Boolean(tx);
  let selectedCat = tx?.category_id || null;
  const selectedCats = new Map(tx?.category_id ? [[tx.type, tx.category_id]] : []);
  const fromId = tx?.account_id || accounts[0].id;
  const toId = tx?.to_account_id || accounts.find((a) => a.id !== fromId)?.id || '';

  const sheet = openSheet(`
    <div class="sheet-head" id="tx-head">
      <div class="sheet-handle"></div>
      <div class="segmented">
        ${Object.entries(TYPE_LABEL).map(([k, l]) => `<button type="button" data-type="${k}">${l}</button>`).join('')}
      </div>
      <div class="amount-field">
        <div class="label" id="tx-value-label">Valor</div>
        <div class="amount-entry"><span>R$</span><input class="amount-input" id="tx-amount" inputmode="numeric" autocomplete="off" aria-label="Valor" value="0,00"></div>
      </div>
    </div>
    <form id="tx-form" novalidate>
      <div class="field" id="tx-cat-field">
        <label for="tx-cat">Categoria</label>
        <button type="button" class="picker-trigger" id="tx-cat" aria-haspopup="dialog" aria-expanded="false"></button>
        <div class="note hidden" id="tx-hint">Conta poupança: use <b>Rendimentos</b> para juros. Outras categorias contam como aporte.</div>
      </div>
      <div class="field">
        <label for="tx-desc">Descrição</label>
        <input class="input" id="tx-desc" maxlength="120" autocomplete="off" placeholder="Opcional" value="${esc(tx?.description || '')}">
      </div>
      <div class="field">
        <span class="label">Data</span>
        <div class="date-row">
          <button type="button" class="chip" data-date="today">Hoje</button>
          <button type="button" class="chip" data-date="yesterday">Ontem</button>
          <input class="input" id="tx-date" type="date" required>
        </div>
      </div>
      <div class="field">
        <label for="tx-account" id="tx-account-label">Conta</label>
        <button type="button" class="picker-trigger" id="tx-account" aria-haspopup="dialog" aria-expanded="false"></button>
      </div>
      <div class="field" id="tx-to-field">
        <label for="tx-to">Para a conta</label>
        <button type="button" class="picker-trigger" id="tx-to" aria-haspopup="dialog" aria-expanded="false"></button>
      </div>
      <div class="form-error" id="tx-error"></div>
      <div class="btn-row">
        ${tx ? '<button type="button" class="btn btn-danger" id="tx-delete">Excluir</button>' : ''}
        <button type="submit" class="btn btn-primary">Salvar</button>
      </div>
    </form>`);

  sheet.classList.add('transaction-sheet');
  const amount = bindMoneyInput(sheet.querySelector('#tx-amount'));
  if (tx) amount.cents = tx.amount;
  const dateInput = sheet.querySelector('#tx-date');
  dateInput.value = tx?.date || defaultDate(current);
  const errorEl = sheet.querySelector('#tx-error');
  const accountSel = sheet.querySelector('#tx-account');
  const toSel = sheet.querySelector('#tx-to');
  const optionForAccount = a => ({ id: a.id, label: a.name, subtitle: ACCOUNT_TYPE[a.type], color: a.color, icon: a.type === 'poupanca' ? icons.piggy : icons.bank });
  const renderChoice = (button, option, emptyLabel) => {
    button.value = option?.id || '';
    button.innerHTML = option
      ? `<span class="picker-choice" data-color="${esc(option.color)}"><span class="icon-circle sm" data-color="${esc(option.color)}">${option.icon}</span><span>${esc(option.label)}</span></span>${icons.right}`
      : `<span class="muted">${esc(emptyLabel)}</span>${icons.right}`;
    applyStyles(button);
  };
  const renderAccount = (button, id) => {
    const account = accounts.find(a => a.id === id);
    renderChoice(button, account && optionForAccount(account), 'Escolha a conta');
  };
  renderAccount(accountSel, fromId);
  renderAccount(toSel, toId);

  const syncDateChips = () => {
    sheet.querySelector('[data-date="today"]').classList.toggle('active', dateInput.value === today());
    sheet.querySelector('[data-date="yesterday"]').classList.toggle('active', dateInput.value === yesterday());
  };
  sheet.querySelectorAll('[data-date]').forEach((b) => b.addEventListener('click', () => {
    dateInput.value = b.dataset.date === 'today' ? today() : yesterday();
    dateTouched = true;
    syncDateChips();
  }));
  dateInput.addEventListener('change', () => { dateTouched = true; syncDateChips(); });

  const syncHint = () => {
    const isSavings = q.account(accountSel.value)?.type === 'poupanca';
    sheet.querySelector('#tx-hint').classList.toggle('hidden', !(current === 'receita' && isSavings));
  };
  accountSel.addEventListener('click', () => openPicker({
    title: current === 'transferencia' ? 'Conta de origem' : 'Selecionar conta',
    options: accounts.map(optionForAccount), selected: accountSel.value, trigger: accountSel,
    onSelect(id) {
      renderAccount(accountSel, id);
      if (toSel.value === id) renderAccount(toSel, accounts.find(a => a.id !== id)?.id);
      syncHint();
    },
  }));
  toSel.addEventListener('click', () => openPicker({
    title: 'Conta de destino', options: accounts.filter(a => a.id !== accountSel.value).map(optionForAccount),
    selected: toSel.value, trigger: toSel, onSelect: id => renderAccount(toSel, id),
  }));

  // A frequência considera todo o histórico; a categoria respeita o tipo do lançamento.
  const catSel = sheet.querySelector('#tx-cat');
  const categories = () => D().categories.filter(c => c.kind === current).sort(byUsage(categoryUsage));
  const optionForCategory = c => ({ id: c.id, label: c.name, color: c.color, icon: icons.tag });
  const renderCats = () => {
    const cats = categories();
    const category = cats.find(c => c.id === selectedCats.get(current)) || cats[0];
    selectedCat = category?.id || null;
    selectedCats.set(current, selectedCat);
    renderChoice(catSel, category && optionForCategory(category), 'Nenhuma categoria (crie em Mais → Categorias)');
    catSel.disabled = !cats.length;
  };
  catSel.addEventListener('click', () => openPicker({
    title: current === 'receita' ? 'Categoria da receita' : 'Categoria da despesa',
    options: categories().map(optionForCategory), selected: selectedCat, trigger: catSel,
    onSelect(id) { selectedCats.set(current, id); renderCats(); },
  }));

  const setType = (t) => {
    if (t === 'transferencia' && accounts.length < 2) {
      toast('Crie pelo menos duas contas para transferir.', { error: true });
      if (current !== 'transferencia') return;
      t = 'despesa';
    }
    current = t;
    sheet.dataset.tone = t;
    sheet.querySelector('#tx-value-label').textContent = `Valor ${t === 'receita' ? 'da receita' : t === 'despesa' ? 'da despesa' : 'da transferência'}`;
    sheet.querySelector('#tx-head').className = `sheet-head ${t}`;
    sheet.querySelectorAll('[data-type]').forEach((b) => b.classList.toggle('active', b.dataset.type === t));
    const isTransfer = t === 'transferencia';
    sheet.querySelector('#tx-to-field').classList.toggle('hidden', !isTransfer);
    sheet.querySelector('#tx-cat-field').classList.toggle('hidden', isTransfer);
    sheet.querySelector('#tx-account-label').textContent = isTransfer ? 'Da conta' : 'Conta';
    if (!dateTouched) dateInput.value = defaultDate(t);
    syncDateChips();
    syncHint();
    if (!isTransfer) renderCats();
  };
  sheet.querySelectorAll('[data-type]').forEach((b) => b.addEventListener('click', () => setType(b.dataset.type)));
  setType(current);
  if (!tx) sheet.querySelector('#tx-amount').focus();

  const form = sheet.querySelector('#tx-form');
  onSubmit(form, errorEl, async () => {
    const cents = amount.cents;
    const accountId = accountSel.value;
    const toAccountId = sheet.querySelector('#tx-to').value;
    const date = dateInput.value;
    const isTransfer = current === 'transferencia';
    if (cents <= 0) fail('Informe um valor maior que zero.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) fail('Informe uma data válida.');
    if (isTransfer && (!toAccountId || toAccountId === accountId)) fail('Escolha contas de origem e destino diferentes.');
    const hasCats = D().categories.some((c) => c.kind === current);
    if (!isTransfer && hasCats && !selectedCat) fail('Escolha uma categoria.');

    const row = {
      id: tx?.id || uid(),
      type: current,
      amount: cents,
      date,
      description: sheet.querySelector('#tx-desc').value,
      account_id: accountId,
      to_account_id: isTransfer ? toAccountId : null,
      category_id: isTransfer ? null : selectedCat,
    };
    try {
      await S.personal.commit((d) => ops.saveTransaction(d, row, !tx));
    } catch (e) {
      if (e instanceof PasswordChangedError) { handleSessionError(e); return; }
      throw e;
    }
    state.syncedAt = Date.now();
    closeSheet();
    toast(tx ? 'Lançamento atualizado.' : `${TYPE_LABEL[current]} salva!`);
    if (!tx) state.month = date.slice(0, 7);
    scheduleInvestSync();
    route();
  });

  sheet.querySelector('#tx-delete')?.addEventListener('click', async () => {
    const ok = await confirmSheet({
      title: 'Excluir lançamento?', message: 'Essa ação não pode ser desfeita.', confirmText: 'Excluir', danger: true,
    });
    if (!ok) return;
    try {
      await save((d) => ops.deleteTransaction(d, tx.id));
      toast('Lançamento excluído.');
    } catch (e) { handleSessionError(e); }
  });
}

// =====================================================================
// Investimentos (compartilhado com o casal — só totais mensais)
// =====================================================================
const firstName = (n) => String(n).split(' ')[0];

function latestBalance(p, cur) {
  const keys = Object.keys(p.months).filter((ym) => ym <= cur).sort();
  const m = p.months[keys[keys.length - 1]];
  return m ? m.inicial + m.aporte - m.retirada + m.rendimento : 0;
}

function viewInvest() {
  if (!S.couple) return viewCoupleLocked();
  const cur = currentMonth();
  const year = cur.slice(0, 4);
  const vy = String(state.investYear || year); // ano escolhido para ver
  const eoy = `${vy}-12`;
  const ahead = shiftMonth(cur, 12);
  const horizon = ahead > eoy ? ahead : eoy;

  // Usa os meus números mais recentes (mesmo antes de publicar).
  const couple = structuredClone(S.couple.data);
  const computed = inv.computeMyMonths(D(), cur);
  inv.coupleOps.publishMine(couple, S.profile, D().name, computed);
  const storedAt = S.couple.data.people?.[S.profile]?.updated_at;
  if (storedAt) couple.people[S.profile].updated_at = storedAt;
  const { people, rows, plan } = inv.buildSeries(couple, cur, horizon, vy);
  if (state.investPersonFilter !== 'todos' && !people.some((p) => p.id === state.investPersonFilter)) {
    state.investPersonFilter = 'todos';
  }
  const selectedPersonIndex = people.findIndex((p) => p.id === state.investPersonFilter);
  const showTotal = state.investPersonFilter === 'todos';
  const firstYear = rows.length ? Number(rows[0].ym.slice(0, 4)) : Number(year);
  const yearRows = rows.filter((r) => r.ym.startsWith(vy));

  const total = people.reduce((s, p) => s + latestBalance(p, cur), 0);
  const eoyRow = rows.find((r) => r.ym === eoy);
  const eoyLabel = vy < year ? 'Executado' : eoyRow?.status === 'atual' ? 'Realizado até agora' : 'Projeção';
  const hasSavings = D().accounts.some((a) => a.type === 'poupanca');
  const settingsBtn = `<button class="icon-btn" type="button" id="plan-settings" aria-label="Configurar plano">${icons.gear}</button>`;

  // Mesmo card para todos (quem estiver olhando vê exatamente o mesmo e pode editar a meta de qualquer um).
  const openCalculation = (kind) => {
    const isMeta = kind === 'meta';
    const title = isMeta ? `Demonstrativo da Meta — ${vy}` : `Demonstrativo de ${eoyLabel} — ${vy}`;
    const detailRows = yearRows.filter((r) => !isMeta || r.planned != null);
    const table = detailRows.length ? `
      <div class="calc-table-wrap">
        <table class="calc-table">
          <thead><tr>${(isMeta
            ? ['Mês', 'Saldo planejado anterior', 'Juros da meta', 'Aporte da meta', 'Meta calculada']
            : ['Mês', 'Saldo inicial', 'Aportes', 'Retiradas', 'Rendimentos', 'Saldo final'])
            .map((heading) => `<th>${heading}</th>`).join('')}</tr></thead>
          <tbody>${detailRows.map((r) => isMeta
            ? `<tr>
                <td>${esc(monthLabel(r.ym))}</td>
                <td>${money(Math.round(r.plannedBreakdown.initial))}</td>
                <td>${money(Math.round(r.plannedBreakdown.interest))}</td>
                <td>${money(Math.round(r.plannedBreakdown.contribution))}</td>
                <td class="total">${money(r.planned)}</td>
              </tr>`
            : `<tr>
                <td>${esc(monthLabel(r.ym))}<div class="small muted">${r.status === 'projecao' ? 'Projeção' : r.status === 'atual' ? 'Realizado até agora' : 'Executado'}</div></td>
                <td>${money(r.inicial)}</td>
                <td>${money(r.aporte)}</td>
                <td>${money(r.retirada)}</td>
                <td>${money(r.rendimento)}</td>
                <td class="total ${r.status === 'projecao' ? 'proj' : ''}">${money(r.final)}</td>
              </tr>`).join('')}</tbody>
        </table>
      </div>` : `<div class="muted calc-empty">Não há valores para demonstrar neste ano.</div>`;
    const explanation = isMeta
      ? 'A cada mês, o saldo planejado anterior é atualizado pelos juros definidos para cada pessoa e soma-se a meta de aporte. Os juros são calculados individualmente; os valores exibidos são arredondados para centavos.'
      : 'Saldo final = saldo inicial + aportes − retiradas + rendimentos. Meses futuros são estimados com as médias dos últimos 12 meses fechados.';
    const sheet = openSheet(`
      <div class="sheet-handle"></div>
      <div class="calc-heading">
        <h2 id="calc-title">${esc(title)}</h2>
        <button type="button" class="icon-btn" id="calc-close" aria-label="Fechar demonstrativo">×</button>
      </div>
      <p class="note">${explanation}</p>
      ${table}`);
    sheet.setAttribute('aria-labelledby', 'calc-title');
    sheet.querySelector('#calc-close').addEventListener('click', closeSheet);
  };

  const personCard = (p) => {
    const meta = inv.yearMonths(vy).reduce((sum, ym) => sum + inv.metaFor(p, ym), 0);
    const saved = Object.entries(p.months).filter(([ym]) => ym.startsWith(`${vy}-`) && ym <= cur)
      .reduce((sum, [, m]) => sum + m.aporte - m.retirada, 0);
    return `
      <button class="card person-card" type="button" data-person="${esc(p.id)}">
        <div class="top">
          <span class="icon-circle sm">${icons.users}</span>
          <span class="main">${esc(p.name)}</span>
          <span class="person-total"><span class="label">Total investido atual</span><span class="value">${money(latestBalance(p, cur))}</span></span>
        </div>
        <div class="stats">
          <div><div class="label">Meta do ano</div><div class="value">${money(meta)}</div></div>
          <div><div class="label">Guardado no ano</div><div class="value ${saved < 0 ? 'neg' : ''}">${money(saved)}</div></div>
          <div><div class="label">Guardado médio<br>(últ. 12 meses)</div><div class="value ${p.avg.guardado < 0 ? 'neg' : ''}">${money(p.avg.guardado)}</div></div>
          <div><div class="label">Juros médio<br>(últ. 12 meses)</div><div class="value">${pct(p.avg.juros)} <span class="muted small">a.m.</span></div></div>
        </div>
      </button>`;
  };
  // Meses calculados automaticamente (pelas contas poupança do app) não podem ser editados à mão.
  const autoMonths = (id) => (id === S.profile ? computed
    : Object.fromEntries(Object.entries(couple.people[id]?.months || {}).filter(([, m]) => !m.manual)));

  const cellVal = (c, k, isProj) => {
    if (!c) return '<td class="muted">—</td>';
    const v = k === 'juros' ? pct(c.juros) : money(c[k]);
    const proj = c.projected;
    return `<td class="${proj && isProj ? 'proj' : ''}">${v}</td>`;
  };

  const monthHtml = (r) => {
    const isProj = r.status === 'projecao';
    const tag = r.status === 'executado' ? '<span class="tag exec">Executado</span>'
      : r.status === 'atual' ? '<span class="tag atual">Mês atual</span>' : '<span class="tag proj">Projeção</span>';
    const d = r.planned != null ? r.final - r.planned : null;
    const lines = [['Inicial', 'inicial'], ['Aporte', 'aporte'], ['Retirada', 'retirada'], ['Rendimento', 'rendimento'], ['Juros', 'juros'], ['Final', 'final']];
    const totalCell = (k) => {
      if (k === 'juros') return `<td>${pct(r.inicial ? r.rendimento / r.inicial : 0)}</td>`;
      return `<td class="${isProj ? 'proj' : ''}">${money(r[k])}</td>`;
    };
    const manualOf = people.filter((p, i) =>
      (showTotal || i === selectedPersonIndex) && r.cells[i]?.manual);
    const header = showTotal ? 'Total' : firstName(people[selectedPersonIndex].name);
    const metaCell = (c, meta) => {
      if (!c || !meta) return '<td class="muted">—</td>';
      if (r.status !== 'executado') return `<td>${money(meta)}</td>`;
      const ok = c.aporte - c.retirada >= meta;
      return `<td class="${ok ? 'pos' : 'neg'}">${ok ? '✓' : '✗'} ${money(meta)}</td>`;
    };
    const tableMetaCell = showTotal
      ? r.status !== 'executado'
        ? `<td>${money(r.meta)}</td>`
        : `<td class="${r.aporte - r.retirada >= r.meta ? 'pos' : 'neg'}">${r.aporte - r.retirada >= r.meta ? '✓' : '✗'} ${money(r.meta)}</td>`
      : metaCell(r.cells[selectedPersonIndex], r.metas[selectedPersonIndex]);
    return `
      <details class="month">
        <summary>
          <span class="main"><div class="title">${esc(monthShort(r.ym))}</div>${tag}</span>
          <span class="amount">
            <div class="${isProj ? 'proj' : ''}">${money(r.final)}</div>
            ${r.planned != null ? `<div class="small muted">Plan. ${money(r.planned)}</div>
              <div class="small ${d >= 0 ? 'pos' : 'neg'}">${d >= 0 ? '+' : ''}${money(d)}</div>` : ''}
          </span>
        </summary>
        <div class="month-body">
          <table class="mt">
            <tr><th></th><th>${esc(header)}</th></tr>
            ${lines.map(([label, k]) => `<tr class="${k === 'final' ? 'total' : ''}"><td>${label}</td>${showTotal ? totalCell(k) : cellVal(r.cells[selectedPersonIndex], k, isProj)}</tr>`).join('')}
            <tr><td>Meta aporte</td>${tableMetaCell}</tr>
            <tr><td>Meta juros</td>${showTotal ? '<td class="muted">—</td>' : `<td>${pct(r.rates[selectedPersonIndex])}</td>`}</tr>
          </table>
          ${manualOf.map((p) => `<div class="month-actions">
            <button type="button" class="btn" data-edit-month="${r.ym}" data-who="${esc(p.id)}">Editar histórico de ${esc(firstName(p.name))}</button>
            <button type="button" class="btn btn-danger" data-del-month="${r.ym}" data-who="${esc(p.id)}">Excluir</button></div>`).join('')}
        </div>
      </details>`;
  };

  const localExample = isLocalMode() && people.length < 2
    ? '<button type="button" class="btn btn-block section" id="add-example">Adicionar pessoa de exemplo (teste)</button>' : '';

  return {
    html: `
      ${header('Investimentos', { action: settingsBtn, extra: `
        <div class="balance-label">Total investido</div>
        <div class="balance-big">${money(total)}</div>` })}
      <div class="content">
        <div class="month-switch year-switch invest-year">
          <button type="button" data-iyear="-1" aria-label="Ano anterior" ${Number(vy) <= firstYear ? 'disabled' : ''}>${icons.left}</button>
          <span>${esc(vy)}${vy === year ? ' (atual)' : ''}</span>
          <button type="button" data-iyear="1" aria-label="Próximo ano" ${Number(vy) >= Number(year) + 30 ? 'disabled' : ''}>${icons.right}</button>
        </div>
        <section class="section">
          <div class="section-title">Fim de ${esc(vy)}</div>
          <div class="year-cards">
            <button type="button" class="card calc-card" data-invest-calc="meta" aria-label="Ver demonstrativo de cálculo da Meta">
              <div class="label">Meta</div>
              <div class="value">${eoyRow?.planned != null ? money(eoyRow.planned) : '—'}</div>
            </button>
            <button type="button" class="card calc-card" data-invest-calc="realizado" aria-label="Ver demonstrativo de cálculo de ${esc(eoyLabel)}">
              <div class="label">${esc(eoyLabel)}</div>
              <div class="value ${eoyRow?.status === 'projecao' ? 'proj' : ''}">${eoyRow ? money(eoyRow.final) : '—'}</div>
            </button>
          </div>
        </section>

        <section class="section">
          <div class="section-title">Por pessoa</div>
          ${people.map(personCard).join('')}
          ${localExample}
        </section>

        ${!hasSavings ? `<div class="info">Você ainda não tem conta <b>poupança</b>. Crie uma em Mais → Contas para o app calcular seus aportes automaticamente.</div>` : ''}

        <section class="section">
          <div class="section-title">Mês a mês em ${esc(vy)} <button type="button" id="add-history">+ Histórico</button></div>
          <div class="field invest-filter">
            <select id="invest-person-filter" aria-label="Filtrar por pessoa">
              <option value="todos" ${showTotal ? 'selected' : ''}>Todos</option>
              ${people.map((p) => `<option value="${esc(p.id)}" ${p.id === state.investPersonFilter ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
            </select>
          </div>
          <div class="card flush">
            ${yearRows.length ? yearRows.map(monthHtml).join('')
              : emptyState(icons.chart, rows.length ? `Sem dados em ${vy}.` : 'Sem dados ainda. Crie uma conta poupança ou adicione o histórico.')}
          </div>
        </section>

      </div>`,
    bind(root) {
      root.querySelector('#plan-settings').addEventListener('click', () => openPlanSettings(plan));      root.querySelectorAll('[data-person]').forEach((b) => b.addEventListener('click', () =>
        openMetaForm(people.find((p) => p.id === b.dataset.person), Number(vy))));
      root.querySelectorAll('[data-invest-calc]').forEach((b) => b.addEventListener('click', () =>
        openCalculation(b.dataset.investCalc)));
      root.querySelectorAll('[data-iyear]').forEach((b) => b.addEventListener('click', () => {
        state.investYear = Number(vy) + Number(b.dataset.iyear);
        route();
      }));
      root.querySelector('#invest-person-filter').addEventListener('change', (ev) => {
        state.investPersonFilter = ev.currentTarget.value;
        route();
      });
      root.querySelector('#add-history').addEventListener('click', () => openHistoryForm({ people, autoMonths }));
      root.querySelectorAll('[data-edit-month]').forEach((b) => b.addEventListener('click', () =>
        openHistoryForm({ people, autoMonths, ym: b.dataset.editMonth, who: b.dataset.who })));
      root.querySelectorAll('[data-del-month]').forEach((b) => b.addEventListener('click', async () => {
        const p = people.find((x) => x.id === b.dataset.who);
        const ok = await confirmSheet({ title: `Excluir ${monthShort(b.dataset.delMonth)}?`, message: `Remove este mês do histórico de ${p?.name ?? ''}.`, confirmText: 'Excluir', danger: true });
        if (ok) await coupleSave((c) => inv.coupleOps.deleteManualMonth(c, b.dataset.who, b.dataset.delMonth)).catch(showError);
      }));
      root.querySelector('#add-example')?.addEventListener('click', () =>
        coupleSave((c) => { c.people.exemplo = inv.samplePerson(cur); }).catch(showError));
    },
  };
}

async function coupleSave(mutate) {
  try {
    await S.couple.commit(mutate);
    closeSheet();
  } catch (e) {
    if (e instanceof PasswordChangedError) return handleSessionError(e);
    throw e;
  } finally {
    route();
  }
}

function viewCoupleLocked() {
  return {
    html: `
      ${header('Investimentos')}
      <div class="content">
        <form class="card section" id="unlock-couple" novalidate>
          <h2>Senha do casal</h2>
          <p class="note">A senha do casal foi alterada (ou ainda não foi informada neste perfil). Digite a senha atual para ver os investimentos.</p>
          ${pwField('cpw', 'Senha do casal', 'off')}
          <div class="form-error" id="uc-error"></div>
          <button class="btn btn-primary btn-block" type="submit">Desbloquear</button>
        </form>
      </div>`,
    bind(root) {
      const form = root.querySelector('#unlock-couple');
      onSubmit(form, root.querySelector('#uc-error'), async () => {
        const res = await github.getFile(S.token, S.ref, COUPLE_FILE);
        if (res.notFound) fail('O arquivo do casal não foi encontrado no repositório.');
        const env = parseEnvelope(res.text);
        const raw = await deriveRawKey(val(form, '#cpw'), env.kdf.salt, env.kdf.iter);
        await decryptEnvelope(env, await importRawKey(raw));
        await S.personal.commit((d) => { d.couple = { key: raw, salt: env.kdf.salt, iter: env.kdf.iter }; });
        await openCouple();
        scheduleInvestSync(100);
        route();
      });
    },
  };
}

// Cabeçalho "‹ 2026 ›" dos formulários de metas mês a mês.
function yearSwitch(year) {
  return `
    <div class="month-switch year-switch">
      <button type="button" data-year="-1" aria-label="Ano anterior">${icons.left}</button>
      <span>${year}</span>
      <button type="button" data-year="1" aria-label="Próximo ano">${icons.right}</button>
    </div>`;
}
const monthName = (ym) => monthShort(ym).split(' ')[0];
const ratePct = (r) => (r * 100).toLocaleString('pt-BR', { maximumFractionDigits: 4 });

// Metas de uma pessoa, mês a mês: à esquerda quanto vai guardar (R$), à direita a meta de juros (%).
function openMetaForm(person, year) {
  if (!person) return;
  const months = inv.yearMonths(year);
  const stored = S.couple.data.people[person.id] || person;
  const plan = S.couple.data.plan;
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>Metas de ${esc(person.name)}</h2>
    <p class="note">Para cada mês: quanto ${esc(firstName(person.name))} pretende guardar (aportes − retiradas) e a meta de juros do mês.</p>
    ${yearSwitch(year)}
    <form id="meta-form" novalidate>
      <div class="meta-grid">
        <span></span><span class="label">Guardar (R$)</span><span class="label">Juros (% a.m.)</span>
        <span class="label">Todos</span>
        <input class="input" id="meta-all" inputmode="numeric" autocomplete="off" value="0,00" aria-label="Mesmo valor para todos os meses">
        <input class="input" id="rate-all" inputmode="decimal" autocomplete="off" value="" placeholder="ex.: 0,65" aria-label="Mesma taxa para todos os meses">
        <span></span>
        <button type="button" class="btn btn-sm" id="meta-fill">Aplicar R$</button>
        <button type="button" class="btn btn-sm" id="rate-fill">Aplicar %</button>
        ${months.map((ym) => `
          <label class="month-name" for="m-${ym}">${esc(monthName(ym))}</label>
          <input class="input" id="m-${ym}" inputmode="numeric" autocomplete="off" value="0,00" aria-label="Guardar em ${esc(monthName(ym))}">
          <input class="input" id="r-${ym}" inputmode="decimal" autocomplete="off" value="${esc(ratePct(inv.rateFor(stored, plan, ym)))}" aria-label="Juros em ${esc(monthName(ym))}">`).join('')}
      </div>
      <div class="form-error" id="meta-error"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Salvar ${year}</button></div>
    </form>`);
  const inputs = Object.fromEntries(months.map((ym) => {
    const f = bindMoneyInput(sheet.querySelector(`#m-${ym}`));
    f.cents = inv.metaFor(stored, ym);
    return [ym, f];
  }));
  const all = bindMoneyInput(sheet.querySelector('#meta-all'));
  sheet.querySelectorAll('[inputmode="decimal"]').forEach(input =>
    bindNumericKeypad(input, { unit: '%', decimals: 4, allowNegative: true }));
  sheet.querySelector('#meta-fill').addEventListener('click', () => { for (const f of Object.values(inputs)) f.cents = all.cents; });
  sheet.querySelector('#rate-fill').addEventListener('click', () => {
    const v = val(sheet, '#rate-all');
    if (v.trim()) months.forEach((ym) => { sheet.querySelector(`#r-${ym}`).value = v; });
  });
  sheet.querySelectorAll('[data-year]').forEach((b) => b.addEventListener('click', () => openMetaForm(person, year + Number(b.dataset.year))));
  onSubmit(sheet.querySelector('#meta-form'), sheet.querySelector('#meta-error'), async () => {
    const rates = {};
    for (const ym of months) {
      const r = parsePercent(val(sheet, `#r-${ym}`));
      if (!Number.isFinite(r)) fail(`Informe os juros de ${monthName(ym)}, ex.: 0,65`);
      rates[ym] = r;
    }
    const metas = Object.fromEntries(months.map((ym) => [ym, inputs[ym].cents]));
    await coupleSave((c) => inv.coupleOps.setMetas(c, person.id, metas, rates));
  });
}

// Início do plano (coluna "Planejado").
function openPlanSettings(plan) {
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>Início do plano</h2>
    <p class="note">A partir de quando e de qual valor a coluna "Planejado" começa a contar. As metas de cada mês (R$ e juros) são definidas tocando no card de cada pessoa.</p>
    <form id="plan-form" novalidate>
      <div class="grid-2">
        <div class="field"><label for="start-month">Início do plano</label>
          <input class="input" id="start-month" type="month" value="${esc(plan.start_month || '')}"></div>
        <div class="field"><label for="start-value">Valor no início (R$)</label>
          <input class="input" id="start-value" inputmode="numeric" autocomplete="off" value="0,00"></div>
      </div>
      <div class="note">Deixe o valor em 0,00 para usar o valor inicial real daquele mês.</div>
      <div class="form-error" id="plan-error"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Salvar</button></div>
    </form>`);
  const startValue = bindMoneyInput(sheet.querySelector('#start-value'));
  startValue.cents = S.couple.data.plan?.start_value || 0;
  onSubmit(sheet.querySelector('#plan-form'), sheet.querySelector('#plan-error'), async () => {
    const startMonth = val(sheet, '#start-month') || null;
    await coupleSave((c) => inv.coupleOps.setPlan(c, { start_month: startMonth, start_value: startValue.cents || null }));
  });
}

function openHistoryForm({ people, autoMonths, ym = null, who = null }) {
  const whoId = who || S.profile;
  const existing = ym ? S.couple.data.people[whoId]?.months?.[ym] : null;
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>${existing ? 'Editar' : 'Adicionar'} mês ao histórico</h2>
    <p class="note">Para os meses anteriores ao app (ex.: da planilha). Os meses com conta poupança no app são calculados sozinhos.</p>
    <form id="hist-form" novalidate>
      <div class="field"><label for="h-who">Pessoa</label>
        <select id="h-who" ${existing ? 'disabled' : ''}>
          ${people.map((p) => `<option value="${esc(p.id)}" ${p.id === whoId ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
        </select></div>
      <div class="field"><label for="h-month">Mês</label>
        <input class="input" id="h-month" type="month" value="${esc(ym || shiftMonth(currentMonth(), -1))}" ${existing ? 'disabled' : ''}></div>
      <div class="grid-2">
        <div class="field"><label for="h-inicial">Valor inicial</label><input class="input" id="h-inicial" inputmode="numeric" value="0,00"></div>
        <div class="field"><label for="h-aporte">Aporte</label><input class="input" id="h-aporte" inputmode="numeric" value="0,00"></div>
        <div class="field"><label for="h-retirada">Retirada</label><input class="input" id="h-retirada" inputmode="numeric" value="0,00"></div>
        <div class="field"><label for="h-rend">Rendimento (R$)</label><input class="input" id="h-rend" inputmode="text" value="0,00"></div>
      </div>
      <div class="note" id="h-calc"></div>
      <div class="form-error" id="h-error"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Salvar</button></div>
    </form>`);
  const f = {
    inicial: bindMoneyInput(sheet.querySelector('#h-inicial')),
    aporte: bindMoneyInput(sheet.querySelector('#h-aporte')),
    retirada: bindMoneyInput(sheet.querySelector('#h-retirada')),
    rendimento: bindMoneyInput(sheet.querySelector('#h-rend'), { allowNegative: true }),
  };
  if (existing) for (const k of Object.keys(f)) f[k].cents = existing[k];
  const calc = () => {
    const m = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.cents]));
    const final = m.inicial + m.aporte - m.retirada + m.rendimento;
    sheet.querySelector('#h-calc').textContent = `Juros: ${pct(m.inicial ? m.rendimento / m.inicial : 0)} · Valor final: ${money(final)}`;
  };
  sheet.querySelectorAll('input').forEach((i) => i.addEventListener('input', calc));
  calc();
  onSubmit(sheet.querySelector('#hist-form'), sheet.querySelector('#h-error'), async () => {
    const month = ym || val(sheet, '#h-month');
    const person = existing ? whoId : val(sheet, '#h-who');
    const m = Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.cents]));
    await coupleSave((c) => inv.coupleOps.setManualMonth(c, person, month, m, autoMonths(person), currentMonth()));
    toast('Histórico salvo.');
  });
}

// =====================================================================
// Orçamento
// =====================================================================
function viewBudget() {
  const ym = state.month;
  const txs = q.transactionsOfMonth(ym);
  const budgets = q.budgets(ym);
  const spent = spentByCategory(txs);

  const rows = budgets
    .map((b) => {
      const used = spent.get(b.category_id) || 0;
      return { ...b, cat: q.category(b.category_id), used, pct: Math.round((used / b.amount) * 100) };
    })
    .sort((a, b) => b.pct - a.pct);
  const totalLimit = rows.reduce((s, r) => s + r.amount, 0);
  const totalUsed = rows.reduce((s, r) => s + r.used, 0);
  const totalPct = totalLimit ? Math.round((totalUsed / totalLimit) * 100) : 0;
  const remaining = totalLimit - totalUsed;

  const budgeted = new Set(budgets.map((b) => b.category_id));
  const unbudgeted = [...spent]
    .filter(([id]) => id !== 'none' && !budgeted.has(id) && q.category(id))
    .map(([id, used]) => ({ cat: q.category(id), used }))
    .sort((a, b) => b.used - a.used);

  const itemHtml = (r) => `
    <button class="budget-item" type="button" data-budget="${esc(r.id)}">
      <div class="row">
        <span class="icon-circle sm" data-color="${esc(r.cat?.color || '#94a3b8')}">${icons.tag}</span>
        <span class="main">${esc(r.cat?.name || '—')}</span>
        <span class="small ${r.pct > 100 ? 'neg' : 'muted'}">${r.pct}%</span>
      </div>
      <div class="progress" data-pct="${r.pct}"><div></div></div>
      <div class="meta"><span>${money(r.used)} de ${money(r.amount)}</span>
        <span class="${r.amount - r.used < 0 ? 'neg' : ''}">${r.amount - r.used < 0 ? `Excedeu ${money(r.used - r.amount)}` : `Resta ${money(r.amount - r.used)}`}</span></div>
    </button>`;

  const prev = shiftMonth(ym, -1);
  return {
    html: `
      ${header('Orçamento', { back: '#/inicio', month: true })}
      <div class="content">
        ${rows.length ? `
        <div class="card section">
          <div class="summary">
            <div><div class="label">Orçado</div><div class="value">${money(totalLimit)}</div></div>
            <div><div class="label">Gasto</div><div class="value ${totalUsed > totalLimit ? 'neg' : ''}">${money(totalUsed)}</div></div>
          </div>
          <div class="progress" data-pct="${totalPct}"><div></div></div>
          <div class="meta-row small muted">${remaining >= 0 ? `Disponível: <b class="pos">${money(remaining)}</b>` : `Acima do orçamento: <b class="neg">${money(-remaining)}</b>`}</div>
        </div>
        <section class="section">
          <div class="section-title">Por categoria <button type="button" id="add-budget">+ Adicionar</button></div>
          <div class="card flush">${rows.map(itemHtml).join('')}</div>
        </section>` : `
        <div class="card section">
          ${emptyState(icons.target, `Nenhum orçamento definido para ${monthLabel(ym)}.`,
            `<div class="btn-row"><button type="button" class="btn" id="copy-budget">Copiar de ${esc(monthLabel(prev).split(' ')[0])}</button>
             <button type="button" class="btn btn-primary" id="add-budget">Criar</button></div>`)}
        </div>`}
        ${unbudgeted.length ? `
        <section class="section">
          <div class="section-title">Gastos sem orçamento</div>
          <div class="card flush">
            ${unbudgeted.map((u) => `
              <button class="list-item" type="button" data-unbudgeted="${esc(u.cat.id)}">
                <span class="icon-circle sm" data-color="${esc(u.cat.color)}">${icons.tag}</span>
                <span class="main"><div class="title">${esc(u.cat.name)}</div><div class="subtitle">Toque para definir um limite</div></span>
                <span class="amount neg">${money(u.used)}</span>
              </button>`).join('')}
          </div>
        </section>` : ''}
      </div>`,
    bind(root) {
      root.querySelector('#add-budget')?.addEventListener('click', () => openBudgetForm({ budgets }));
      root.querySelectorAll('[data-budget]').forEach((el) => el.addEventListener('click', () => {
        openBudgetForm({ budgets, budget: budgets.find((b) => b.id === el.dataset.budget) });
      }));
      root.querySelectorAll('[data-unbudgeted]').forEach((el) => el.addEventListener('click', () => {
        openBudgetForm({ budgets, categoryId: el.dataset.unbudgeted });
      }));
      const copyBtn = root.querySelector('#copy-budget');
      copyBtn?.addEventListener('click', () => busy(copyBtn, async () => {
        if (!q.budgets(prev).length) { toast(`${monthLabel(prev)} não tem orçamento.`, { error: true }); return; }
        try {
          await save((d) => ops.copyBudgets(d, prev, ym));
          toast('Orçamento copiado!');
        } catch (e) { handleSessionError(e); }
      }));
    },
  };
}

function openBudgetForm({ budgets, budget = null, categoryId = null }) {
  const expenseCats = D().categories.filter((c) => c.kind === 'despesa').sort((a, b) => a.name.localeCompare(b.name));
  const used = new Set(budgets.map((b) => b.category_id));
  const options = budget
    ? expenseCats.filter((c) => c.id === budget.category_id)
    : expenseCats.filter((c) => !used.has(c.id));
  if (!options.length) {
    toast(expenseCats.length ? 'Todas as categorias já têm orçamento.' : 'Crie categorias de despesa primeiro.');
    return;
  }
  const selected = budget?.category_id || categoryId || options[0].id;
  const month = state.month;

  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>${budget ? 'Editar orçamento' : 'Novo orçamento'}</h2>
    <p class="muted small">${esc(monthLabel(month))}</p>
    <form id="budget-form" novalidate>
      <div class="field">
        <label for="b-cat">Categoria</label>
        <select id="b-cat" ${budget ? 'disabled' : ''}>
          ${options.map((c) => `<option value="${esc(c.id)}" ${c.id === selected ? 'selected' : ''}>${esc(c.name)}</option>`).join('')}
        </select>
      </div>
      <div class="field">
        <label for="b-amount">Limite do mês (R$)</label>
        <input class="input" id="b-amount" inputmode="numeric" autocomplete="off" value="0,00">
      </div>
      <div class="form-error" id="b-error"></div>
      <div class="btn-row">
        ${budget ? '<button type="button" class="btn btn-danger" id="b-delete">Remover</button>' : ''}
        ${!budget && options.length > 1 ? '<button type="submit" class="btn" id="b-next" data-next="1">Salvar e próximo</button>' : ''}
        <button type="submit" class="btn btn-primary">Salvar</button>
      </div>
    </form>`);

  const amountInput = sheet.querySelector('#b-amount');
  const categoryInput = sheet.querySelector('#b-cat');
  const syncKeypadContext = () => {
    amountInput.dataset.keypadContext = categoryInput.selectedOptions[0]?.textContent || 'Categoria';
    amountInput.dataset.keypadCaption = `Orçamento · ${monthLabel(month)}`;
  };
  syncKeypadContext();
  categoryInput.addEventListener('change', syncKeypadContext);
  const amount = bindMoneyInput(amountInput);
  if (budget) amount.cents = budget.amount;
  else amountInput.focus();
  onSubmit(sheet.querySelector('#budget-form'), sheet.querySelector('#b-error'), async (submitter) => {
    const cents = amount.cents;
    if (cents <= 0) fail('Informe um valor maior que zero.');
    const catId = budget?.category_id || val(sheet, '#b-cat');
    await save((d) => ops.setBudget(d, month, catId, cents));
    if (submitter?.dataset.next) {
      // Abre direto a próxima categoria (na ordem da lista) que ainda não tem orçamento.
      const rest = options.filter((c) => c.id !== catId);
      const next = rest.find((c) => c.name.localeCompare(options.find((o) => o.id === catId).name) > 0) || rest[0];
      toast('Orçamento salvo.');
      openBudgetForm({ budgets: q.budgets(month), categoryId: next.id });
      return;
    }
    closeSheet();
    toast('Orçamento salvo.');
  });
  sheet.querySelector('#b-delete')?.addEventListener('click', async () => {
    const ok = await confirmSheet({
      title: 'Remover orçamento?', message: 'O limite desta categoria será removido deste mês.', confirmText: 'Remover', danger: true,
    });
    if (!ok) return;
    try { await save((d) => ops.deleteBudget(d, budget.id)); toast('Orçamento removido.'); } catch (e) { handleSessionError(e); }
  });
}

// =====================================================================
// Mais
// =====================================================================
function viewMore() {
  const testMode = isLocalMode();
  const repoUrl = testMode ? '' : `https://github.com/${encodeURIComponent(S.ref.owner)}/${encodeURIComponent(S.ref.repo)}`;
  return {
    html: `
      ${header('Mais')}
      <div class="content">
        <section class="section">
          <div class="card flush">
            <button class="list-item" type="button" id="rename"><span class="icon-circle">${icons.users}</span>
              <span class="main"><div class="title">${esc(D().name)}</div><div class="subtitle">Seu nome · toque para alterar</div></span><span class="chev">${icons.right}</span></button>
            <a class="list-item" href="#/orcamento"><span class="icon-circle">${icons.target}</span>
              <span class="main"><div class="title">Orçamento</div><div class="subtitle">Limites por categoria</div></span><span class="chev">${icons.right}</span></a>
            <a class="list-item" href="#/contas"><span class="icon-circle">${icons.bank}</span>
              <span class="main"><div class="title">Contas</div><div class="subtitle">Corrente e poupança</div></span><span class="chev">${icons.right}</span></a>
            <a class="list-item" href="#/categorias"><span class="icon-circle">${icons.tag}</span>
              <span class="main"><div class="title">Categorias</div><div class="subtitle">Receitas e despesas</div></span><span class="chev">${icons.right}</span></a>
          </div>
        </section>

        ${testMode ? `
        <section class="section">
          <div class="section-title">Modo de teste</div>
          <div class="card flush">
            <div class="list-item"><span class="main"><div class="subtitle wrap">Os dados estão só neste navegador, sem GitHub e sem criptografia.
              Para usar de verdade, saia do modo de teste e conecte o repositório privado.</div></span></div>
            <button class="list-item" type="button" id="exit-test"><span class="icon-circle red">${icons.logout}</span>
              <span class="main"><div class="title neg">Sair do modo de teste</div><div class="subtitle">Apaga os dados de teste</div></span></button>
          </div>
        </section>` : `
        <section class="section">
          <div class="section-title">Dados e segurança</div>
          <div class="card flush">
            <a class="list-item" href="${esc(repoUrl)}" target="_blank" rel="noopener noreferrer"><span class="icon-circle">${icons.cloud}</span>
              <span class="main"><div class="title">${esc(S.ref.owner)}/${esc(S.ref.repo)}</div><div class="subtitle">Repositório privado · dados criptografados</div></span></a>
            <button class="list-item" type="button" id="sync"><span class="icon-circle">${icons.refresh}</span>
              <span class="main"><div class="title">Sincronizar agora</div></span></button>
            <button class="list-item" type="button" id="change-pw"><span class="icon-circle">${icons.key}</span>
              <span class="main"><div class="title">Trocar minha senha</div><div class="subtitle">Protege só os seus lançamentos</div></span></button>
            <button class="list-item" type="button" id="change-cpw"><span class="icon-circle">${icons.key}</span>
              <span class="main"><div class="title">Trocar senha do casal</div><div class="subtitle">Protege a seção Investimentos</div></span></button>
            <button class="list-item" type="button" id="lock"><span class="icon-circle">${icons.lock}</span>
              <span class="main"><div class="title">Bloquear agora</div><div class="subtitle">Pede a senha na próxima vez</div></span></button>
            <button class="list-item" type="button" id="disconnect"><span class="icon-circle red">${icons.logout}</span>
              <span class="main"><div class="title neg">Desconectar este aparelho</div><div class="subtitle">Apaga token e chave deste celular</div></span></button>
          </div>
        </section>

        <section class="section">
          <div class="section-title">Conectar o celular da sua esposa</div>
          <div class="card">
            <ol class="steps">
              <li>No GitHub, gere um <b>novo token</b> só para o celular dela (mesmas permissões).</li>
              <li>No celular dela, abra este site e informe <b>${esc(S.ref.owner)}/${esc(S.ref.repo)}</b> e o token.</li>
              <li>Ela digita a <b>senha do casal</b>, escolhe <b>Sou uma pessoa nova</b> e cria a <b>senha pessoal</b> dela.</li>
            </ol>
            <p class="note">Cada um só vê os próprios lançamentos. Na seção Investimentos, vocês veem apenas os totais mensais um do outro.</p>
          </div>
        </section>`}
      </div>`,
    bind(root) {
      root.querySelector('#rename').addEventListener('click', openRename);
      if (testMode) {
        root.querySelector('#exit-test').addEventListener('click', async () => {
          const ok = await confirmSheet({
            title: 'Sair do modo de teste?', message: 'Todos os dados de teste deste navegador serão apagados.',
            confirmText: 'Apagar e sair', danger: true,
          });
          if (ok) await disconnect();
        });
        return;
      }
      const syncBtn = root.querySelector('#sync');
      syncBtn.addEventListener('click', () => busy(syncBtn, () => sync({ silent: false })));
      root.querySelector('#change-pw').addEventListener('click', openChangePassword);
      root.querySelector('#change-cpw').addEventListener('click', openChangeCouplePassword);
      root.querySelector('#lock').addEventListener('click', async () => {
        const device = await local.get('device');
        await local.set('device', { ...device, remember: false });
        await local.del('key');
        renderUnlock({ ...device, remember: false });
      });
      root.querySelector('#disconnect').addEventListener('click', async () => {
        const ok = await confirmSheet({
          title: 'Desconectar este aparelho?',
          message: 'O token e a chave serão apagados deste celular. Seus dados continuam no GitHub. Revogue o token no GitHub se o aparelho não for mais seu.',
          confirmText: 'Desconectar', danger: true,
        });
        if (ok) await disconnect();
      });
    },
  };
}

function openRename() {
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>Seu nome</h2>
    <form id="name-form" novalidate>
      <div class="field"><input class="input" id="name" maxlength="40" value="${esc(D().name)}"></div>
      <div class="form-error" id="name-error"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Salvar</button></div>
    </form>`);
  onSubmit(sheet.querySelector('#name-form'), sheet.querySelector('#name-error'), async () => {
    const name = val(sheet, '#name');
    await save((d) => ops.rename(d, name));
    closeSheet();
  });
}

function openChangePassword() {
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>Trocar minha senha</h2>
    <p class="note">Recriptografa os seus lançamentos. Em outros aparelhos seus, a nova senha será pedida.</p>
    <form id="cpw-form" novalidate>
      ${pwField('npw1', 'Nova senha pessoal', 'new-password')}
      ${pwField('npw2', 'Repita a nova senha', 'new-password')}
      <div class="form-error" id="cpw-error"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Trocar senha</button></div>
    </form>`);
  onSubmit(sheet.querySelector('#cpw-form'), sheet.querySelector('#cpw-error'), async () => {
    const pw = val(sheet, '#npw1');
    checkNewPassword(pw, val(sheet, '#npw2'), 'A nova senha');
    const c = D().couple;
    if (c?.key && (await deriveRawKey(pw, c.salt, c.iter)) === c.key) fail('A senha pessoal precisa ser diferente da senha do casal.');
    const device = await local.get('device');
    const salt = newSalt();
    const key = await deriveKey(pw, salt, ITERATIONS);
    await S.personal.changeKey(key, salt, ITERATIONS);
    await saveDevice({ ...device, salt, iter: ITERATIONS }, S.token, key, device?.remember !== false);
    closeSheet();
    toast('Senha alterada!');
  });
}

function openChangeCouplePassword() {
  if (!S.couple) { toast('Desbloqueie a seção Investimentos primeiro.', { error: true }); return; }
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>Trocar senha do casal</h2>
    <p class="note">Depois de trocar, sua esposa precisará digitar a nova senha do casal na seção Investimentos.</p>
    <form id="ccpw-form" novalidate>
      ${pwField('npw1', 'Nova senha do casal', 'off')}
      ${pwField('npw2', 'Repita a nova senha', 'off')}
      <div class="form-error" id="ccpw-error"></div>
      <div class="btn-row"><button type="submit" class="btn btn-primary">Trocar senha do casal</button></div>
    </form>`);
  onSubmit(sheet.querySelector('#ccpw-form'), sheet.querySelector('#ccpw-error'), async () => {
    const pw = val(sheet, '#npw1');
    checkNewPassword(pw, val(sheet, '#npw2'), 'A nova senha do casal');
    // Garante que não é igual à sua senha pessoal.
    const device = await local.get('device');
    try {
      const same = await deriveKey(pw, device.salt, device.iter || ITERATIONS);
      await openText(same, device.token);
      fail('A senha do casal precisa ser diferente da sua senha pessoal.');
    } catch (e) {
      if (e instanceof AppError) throw e;
    }
    const salt = newSalt();
    const raw = await deriveRawKey(pw, salt, ITERATIONS);
    await S.couple.changeKey(await importRawKey(raw), salt, ITERATIONS);
    await S.personal.commit((d) => { d.couple = { key: raw, salt, iter: ITERATIONS }; });
    closeSheet();
    toast('Senha do casal alterada!');
  });
}

// =====================================================================
// Contas
// =====================================================================
function viewAccounts() {
  const accounts = q.accounts();
  const total = totalOf(accounts);
  return {
    html: `
      ${header('Contas', { back: '#/mais', extra: `<div class="balance-label">Saldo em contas</div><div class="balance-big">${money(total)}</div>` })}
      <div class="content">
        <section class="section">
          <div class="card flush">
            ${accounts.length ? accounts.map((a) => accountItem(a, { button: true })).join('') : emptyState(icons.bank, 'Nenhuma conta ainda.')}
          </div>
        </section>
        <div class="info">Contas <b>poupança</b> alimentam a seção Investimentos: transferências para elas contam como aporte.</div>
        <button type="button" class="btn btn-primary btn-block section" id="new-account">${icons.plus} Nova conta</button>
      </div>`,
    bind(root) {
      root.querySelector('#new-account').addEventListener('click', () => openAccountForm());
      root.querySelectorAll('[data-account]').forEach((el) => el.addEventListener('click', () => {
        openAccountForm(q.account(el.dataset.account));
      }));
    },
  };
}

function colorPicker(selected) {
  return `<div class="color-row">${COLORS.map((c) =>
    `<button type="button" class="color-swatch ${c === selected ? 'active' : ''}" data-color="${c}" data-pick="${c}" aria-label="Cor ${c}"></button>`).join('')}</div>`;
}
function bindColorPicker(sheet, onPick) {
  sheet.querySelectorAll('[data-pick]').forEach((b) => b.addEventListener('click', () => {
    sheet.querySelectorAll('[data-pick]').forEach((x) => x.classList.toggle('active', x === b));
    onPick(b.dataset.pick);
  }));
}

function openAccountForm(account = null) {
  let type = account?.type || 'corrente';
  let color = account?.color || COLORS[2];
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>${account ? 'Editar conta' : 'Nova conta'}</h2>
    <form id="acc-form" novalidate>
      <div class="field"><label for="acc-name">Nome</label>
        <input class="input" id="acc-name" maxlength="40" placeholder="Ex.: Nubank, Itaú…" value="${esc(account?.name || '')}"></div>
      <div class="field"><span class="label">Tipo</span>
        <div class="segmented">
          <button type="button" data-acctype="corrente">Corrente</button>
          <button type="button" data-acctype="poupanca">Poupança</button>
        </div></div>
      <div class="field"><label for="acc-initial">Saldo inicial (R$)</label>
        <input class="input" id="acc-initial" inputmode="text" autocomplete="off" value="0,00">
        <div class="note">Use + / − no teclado para saldo negativo. Para poupança, use o saldo do dia 1º deste mês.</div></div>
      <div class="field"><span class="label">Cor</span>${colorPicker(color)}</div>
      <label class="check toggle field">
        <input type="checkbox" id="acc-total" ${account?.include_in_total === false ? '' : 'checked'}>
        <span>Somar no "Saldo em contas"<br><span class="muted small">Desmarque para contas que não quer ver no saldo da tela inicial.</span></span>
      </label>
      <div class="form-error" id="acc-error"></div>
      <div class="btn-row">
        ${account ? '<button type="button" class="btn btn-danger" id="acc-delete">Excluir</button>' : ''}
        <button type="submit" class="btn btn-primary">Salvar</button>
      </div>
    </form>`);

  const initial = bindMoneyInput(sheet.querySelector('#acc-initial'), { allowNegative: true });
  if (account) initial.cents = account.initial_balance;
  const syncType = () => sheet.querySelectorAll('[data-acctype]').forEach((b) => b.classList.toggle('active', b.dataset.acctype === type));
  sheet.querySelectorAll('[data-acctype]').forEach((b) => b.addEventListener('click', () => { type = b.dataset.acctype; syncType(); }));
  syncType();
  bindColorPicker(sheet, (c) => { color = c; });

  onSubmit(sheet.querySelector('#acc-form'), sheet.querySelector('#acc-error'), async () => {
    const row = {
      id: account?.id || uid(),
      name: val(sheet, '#acc-name'),
      type,
      color,
      initial_balance: initial.cents,
      include_in_total: sheet.querySelector('#acc-total').checked,
    };
    await save((d) => ops.saveAccount(d, row, !account));
    closeSheet();
    toast(account ? 'Conta atualizada.' : 'Conta criada!');
  });

  sheet.querySelector('#acc-delete')?.addEventListener('click', async () => {
    const count = D().transactions.filter((t) => t.account_id === account.id || t.to_account_id === account.id).length;
    const ok = await confirmSheet({
      title: `Excluir "${account.name}"?`,
      message: count
        ? `Os ${count} lançamento(s) desta conta (incluindo transferências) também serão excluídos. Essa ação não pode ser desfeita.`
        : 'Essa ação não pode ser desfeita.',
      confirmText: 'Excluir conta',
      danger: true,
    });
    if (!ok) return;
    try {
      await save((d) => ops.deleteAccount(d, account.id));
      toast('Conta excluída.');
    } catch (e) { handleSessionError(e); }
  });
}

// =====================================================================
// Categorias
// =====================================================================
function viewCategories() {
  const kind = state.catTab;
  const cats = D().categories.filter((c) => c.kind === kind).sort((a, b) => a.name.localeCompare(b.name));
  return {
    html: `
      ${header('Categorias', { back: '#/mais', extra: `
        <div class="segmented section">
          <button type="button" data-kind="despesa" class="${kind === 'despesa' ? 'active' : ''}">Despesas</button>
          <button type="button" data-kind="receita" class="${kind === 'receita' ? 'active' : ''}">Receitas</button>
        </div>` })}
      <div class="content">
        <section class="section">
          <div class="card flush">
            ${cats.length ? cats.map((c) => `
              <button class="list-item" type="button" data-category="${esc(c.id)}">
                <span class="icon-circle sm" data-color="${esc(c.color)}">${icons.tag}</span>
                <span class="main"><div class="title">${esc(c.name)}</div>
                  ${c.system === RENDIMENTO ? '<div class="subtitle">Usada na seção Investimentos</div>' : ''}</span>
                <span class="chev">${icons.right}</span>
              </button>`).join('') : emptyState(icons.tag, 'Nenhuma categoria.')}
          </div>
        </section>
        <button type="button" class="btn btn-primary btn-block section" id="new-category">${icons.plus} Nova categoria</button>
      </div>`,
    bind(root) {
      root.querySelectorAll('[data-kind]').forEach((b) => b.addEventListener('click', () => { state.catTab = b.dataset.kind; route(); }));
      root.querySelector('#new-category').addEventListener('click', () => openCategoryForm(null, kind));
      root.querySelectorAll('[data-category]').forEach((el) => el.addEventListener('click', () => {
        openCategoryForm(q.category(el.dataset.category), kind);
      }));
    },
  };
}

function openCategoryForm(category, kind) {
  let color = category?.color || COLORS[0];
  const sheet = openSheet(`
    <div class="sheet-handle"></div>
    <h2>${category ? 'Editar categoria' : `Nova categoria de ${kind}`}</h2>
    <form id="cat-form" novalidate>
      <div class="field"><label for="cat-name">Nome</label>
        <input class="input" id="cat-name" maxlength="40" value="${esc(category?.name || '')}"></div>
      <div class="field"><span class="label">Cor</span>${colorPicker(color)}</div>
      ${category?.system ? '<div class="note">Esta categoria marca os rendimentos da poupança na seção Investimentos e não pode ser excluída.</div>' : ''}
      <div class="form-error" id="cat-error"></div>
      <div class="btn-row">
        ${category && !category.system ? '<button type="button" class="btn btn-danger" id="cat-delete">Excluir</button>' : ''}
        <button type="submit" class="btn btn-primary">Salvar</button>
      </div>
    </form>`);
  bindColorPicker(sheet, (c) => { color = c; });
  onSubmit(sheet.querySelector('#cat-form'), sheet.querySelector('#cat-error'), async () => {
    const row = { id: category?.id || uid(), name: val(sheet, '#cat-name'), kind, color };
    await save((d) => ops.saveCategory(d, row, !category));
    closeSheet();
    toast(category ? 'Categoria atualizada.' : 'Categoria criada!');
  });
  sheet.querySelector('#cat-delete')?.addEventListener('click', async () => {
    const ok = await confirmSheet({
      title: `Excluir "${category.name}"?`,
      message: 'Os lançamentos desta categoria ficarão "Sem categoria" e os orçamentos dela serão removidos.',
      confirmText: 'Excluir',
      danger: true,
    });
    if (!ok) return;
    try { await save((d) => ops.deleteCategory(d, category.id)); toast('Categoria excluída.'); } catch (e) { handleSessionError(e); }
  });
}
