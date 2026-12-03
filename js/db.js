// Dados do app. Cada arquivo do repositório privado é um "cofre" criptografado:
//   dados-<perfil>.json → lançamentos de UMA pessoa (senha pessoal; só ela lê)
//   casal.json          → seção Investimentos (senha do casal; os dois leem)
import { github, isConflict } from './github.js';
import { sealJSON, openJSON, b64, randomBytes } from './crypto.js';
import { AppError } from './utils.js';
import { local } from './store.js';

export const COUPLE_FILE = 'casal.json';
export const personalFile = (profile) => `dados-${profile}.json`;
export const isLocalhost = () => ['localhost', '127.0.0.1', '[::1]'].includes(location.hostname);

const APP_ID = 'financas-do-casal';
const COMMIT_MESSAGE = 'Atualização pelo app'; // genérica: não expõe nenhum dado

// Estado da sessão aberta.
export const S = {
  mode: null,        // 'github' | 'local'
  ref: null,         // { owner, repo }
  token: null,
  profile: null,     // id do perfil (ex.: "vinicius")
  personal: null,    // Vault com os dados pessoais
  couple: null,      // Vault com os dados do casal (null se bloqueado)
  coupleLocked: false,
};
export const D = () => S.personal.data;

export class PasswordChangedError extends AppError {
  constructor(vault, env) {
    super('A senha foi alterada em outro aparelho.');
    this.vault = vault;
    this.env = env;
  }
}

// ---------------------------------------------------------------------
// Formato do arquivo
// ---------------------------------------------------------------------
export function parseEnvelope(text) {
  let env;
  try { env = JSON.parse(text); } catch { env = null; }
  if (!env || env.app !== APP_ID || !env.kdf?.salt || !env.enc?.iv || !env.data) {
    throw new AppError('Um arquivo do repositório de dados não é deste app.');
  }
  return env;
}

export function decryptEnvelope(env, key) {
  return openJSON(key, { iv: env.enc.iv, data: env.data, gzip: env.enc.gzip });
}

async function buildEnvelope(obj, key, salt, iter) {
  const sealed = await sealJSON(key, obj);
  return JSON.stringify({
    app: APP_ID,
    v: 1,
    kdf: { alg: 'PBKDF2-SHA256', iter, salt },
    enc: { alg: 'AES-256-GCM', iv: sealed.iv, gzip: sealed.gzip },
    data: sealed.data,
  });
}

export const newSalt = () => b64(randomBytes(16));

// ---------------------------------------------------------------------
// Cofre: um arquivo criptografado, com sincronização e controle de conflito
//
// Salvamento em segundo plano: commit() aplica a alteração na memória na hora
// (a tela não espera o GitHub) e uma fila envia para o repositório por trás.
// Enquanto o envio não termina, uma cópia JÁ CRIPTOGRAFADA fica no aparelho
// ("caixa de saída"): se o app for fechado ou faltar internet, ela é enviada
// na próxima vez que o app abrir.
// ---------------------------------------------------------------------
const RETRY_MS = 15_000;
const isTransient = (e) => e?.name === 'TypeError'
  || /Failed to fetch|NetworkError|Load failed/i.test(String(e?.message || ''))
  || (e?.name === 'GitHubError' && (e.status === 0 || e.status === 429 || e.status >= 500 || (e.status === 403 && /rate limit/i.test(e.message))));

export class Vault {
  // Avisos para a tela (definidos pelo app.js):
  //   onStatus(vault)        → mudou o estado do envio (vault.saving / vault.offline)
  //   onError(vault, error)  → erro que precisa de ação (token expirado, senha trocada…)
  //   onLost(vault, count)   → alterações descartadas por conflito com outro aparelho
  static onStatus = () => {};
  static onError = () => {};
  static onLost = () => {};
  static all = new Set();

  // opts: { mode, path, token, ref, key, salt, iter, localKey }
  constructor(opts) {
    Object.assign(this, { mode: 'github', data: null, sha: null, etag: null }, opts);
    this.queue = Promise.resolve();
    this.pending = [];   // alterações ainda não enviadas (reaplicadas em caso de conflito)
    this.dirty = false;  // dados recuperados da caixa de saída, ainda não enviados
    this.offline = false;
    this.flushing = null;
    this.retryTimer = null;
    if (this.mode !== 'local') Vault.all.add(this);
  }

  get outboxKey() { return `outbox:${this.ref.owner}/${this.ref.repo}/${this.path}`; }
  get saving() { return this.pending.length > 0 || this.dirty; }

  async reload() {
    if (this.mode === 'local') {
      this.data = await local.get(this.localKey);
      if (!this.data) throw new AppError('Dados de teste não encontrados.');
      return;
    }
    const res = await github.getFile(this.token, this.ref, this.path);
    if (res.notFound) {
      const error = new AppError(`O arquivo ${this.path} não foi encontrado no repositório.`);
      error.githubError = res.error;
      throw error;
    }
    await this.accept(res);
    await this.restoreOutbox();
  }

  async accept(res) {
    const env = parseEnvelope(res.text);
    if (env.kdf.salt !== this.salt) throw new PasswordChangedError(this, env);
    this.data = await decryptEnvelope(env, this.key);
    this.sha = res.sha;
    this.etag = res.etag;
  }

  // Alterações que ficaram na caixa de saída (app fechado antes de terminar o envio).
  async restoreOutbox() {
    let box = null;
    try { box = await local.get(this.outboxKey); } catch { return; }
    if (!box) return;
    // Só reaproveita se o arquivo do GitHub ainda é a versão sobre a qual ela foi feita.
    // Se mudou, ou o envio chegou a terminar, ou outro aparelho salvou depois: vale o GitHub.
    if (box.base === this.sha) {
      try {
        const env = parseEnvelope(box.text);
        if (env.kdf.salt === this.salt) {
          this.data = await decryptEnvelope(env, this.key);
          this.dirty = true;
          this.scheduleFlush(0);
          return;
        }
      } catch { /* cópia ilegível: descarta */ }
    }
    await local.del(this.outboxKey).catch(() => {});
  }

  // Busca a versão mais recente. Retorna true se algo mudou.
  async pull() {
    if (this.mode === 'local') return false;
    if (this.saving || this.flushing) return false; // não sobrescreve o que ainda está sendo enviado
    const res = await github.getFile(this.token, this.ref, this.path, this.etag);
    if (res.notModified) return false;
    if (res.notFound) throw new AppError(`O arquivo ${this.path} sumiu do repositório.`);
    if (res.sha === this.sha) { this.etag = res.etag; return false; }
    if (this.saving || this.flushing) return false; // algo foi salvo durante a busca
    await this.accept(res);
    return true;
  }

  async create(data, message = 'Criação dos dados') {
    if (this.mode === 'local') {
      await local.set(this.localKey, data);
    } else {
      const text = await buildEnvelope(data, this.key, this.salt, this.iter);
      this.sha = await github.putFile(this.token, this.ref, this.path, text, null, message);
    }
    this.data = data;
  }

  // Aplica uma alteração. A validação roda na hora (os erros aparecem no formulário);
  // o envio ao GitHub continua em segundo plano. Se o outro aparelho salvou antes,
  // busca a versão nova e reaplica as alterações pendentes (sem perder nada).
  async commit(mutate) {
    const draft = structuredClone(this.data);
    mutate(draft);
    if (this.mode === 'local') {
      await local.set(this.localKey, draft);
      this.data = draft;
      return;
    }
    this.data = draft;
    this.pending.push(mutate);
    this.status();
    this.scheduleFlush(0);
  }

  // Espera tudo o que está pendente ser enviado (lança o erro, se houver).
  async flush() {
    if (this.mode === 'local') return;
    while (this.saving) {
      if (!this.flushing) {
        this.flushing = this.enqueue(() => this.flushNow()).finally(() => { this.flushing = null; });
      }
      await this.flushing;
    }
  }

  scheduleFlush(delay) {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.flush().then(() => {
        if (this.offline) { this.offline = false; this.status(); }
      }, (e) => {
        if (isTransient(e)) {
          this.offline = true;
          this.status();
          this.scheduleFlush(RETRY_MS);
        } else {
          Vault.onError(this, e);
        }
      });
    }, delay);
  }

  async flushNow() {
    let conflicts = 0;
    while (this.saving) {
      const count = this.pending.length;
      const text = await buildEnvelope(this.data, this.key, this.salt, this.iter);
      await local.set(this.outboxKey, { base: this.sha, text }).catch(() => {});
      try {
        this.sha = await github.putFile(this.token, this.ref, this.path, text, this.sha, COMMIT_MESSAGE);
      } catch (e) {
        if (!isConflict(e)) throw e;
        if (++conflicts > 4) throw new AppError('Não foi possível salvar agora. Tente novamente.');
        await this.rebase();
        continue;
      }
      this.etag = null;
      this.pending.splice(0, count);
      this.dirty = false;
      if (!this.saving) await local.del(this.outboxKey).catch(() => {});
    }
    this.status();
  }

  // Conflito: pega a versão do GitHub e reaplica por cima as alterações pendentes.
  async rebase() {
    const res = await github.getFile(this.token, this.ref, this.path);
    if (res.notFound) throw new AppError(`O arquivo ${this.path} sumiu do repositório.`);
    let lost = this.dirty ? 1 : 0; // a cópia recuperada não tem como ser reaplicada
    await this.accept(res);
    const kept = [];
    for (const mutate of this.pending) {
      const draft = structuredClone(this.data);
      try { mutate(draft); this.data = draft; kept.push(mutate); } catch { lost++; }
    }
    this.pending = kept;
    this.dirty = false;
    if (lost) Vault.onLost(this, lost);
  }

  status() { Vault.onStatus(this); }

  // Recriptografa o arquivo com uma nova chave (troca de senha).
  async changeKey(key, salt, iter) {
    if (this.mode !== 'local') await this.flush();
    return this.enqueue(async () => {
      if (this.mode !== 'local') {
        await this.flushNow();
        await this.pull();
        const text = await buildEnvelope(this.data, key, salt, iter);
        this.sha = await github.putFile(this.token, this.ref, this.path, text, this.sha, COMMIT_MESSAGE);
        this.etag = null;
      }
      Object.assign(this, { key, salt, iter });
    });
  }

  enqueue(run) {
    const p = this.queue.then(run, run);
    this.queue = p.catch(() => {});
    return p;
  }

  // Há algo ainda não enviado em algum cofre?
  static anySaving() {
    for (const v of Vault.all) if (v.saving) return true;
    return false;
  }

  // Tenta enviar agora o que estiver pendente (ex.: a internet voltou).
  static flushAll() {
    for (const v of Vault.all) if (v.saving && !v.flushing) v.scheduleFlush(0);
  }
}

// ---------------------------------------------------------------------
// Dados pessoais
// ---------------------------------------------------------------------
export const RENDIMENTO = 'rendimento';

// Categorias criadas para cada perfil novo (dá para editar/excluir depois no app).
const DEFAULT_CATEGORIES = [
  // Despesas
  ['Almoço', 'despesa', '#fb923c'], ['Aluguel de casa', 'despesa', '#7c5cff'],
  ['Assorte', 'despesa', '#a29bfe'], ['Barbeiro', 'despesa', '#94a3b8'],
  ['Bebidas', 'despesa', '#fbbf24'], ['Combustível', 'despesa', '#ef4444'],
  ['Telefone', 'despesa', '#22d3ee'], ['Água', 'despesa', '#3b82f6'],
  ['Cosméticos', 'despesa', '#f472b6'], ['Eletrônicos', 'despesa', '#3b82f6'],
  ['Emprestado', 'despesa', '#94a3b8'], ['FIES', 'despesa', '#a29bfe'],
  ['Gás', 'despesa', '#fb923c'], ['Ingressos', 'despesa', '#ec4899'],
  ['Internet', 'despesa', '#22d3ee'], ['IPVA', 'despesa', '#ef4444'],
  ['Lanches', 'despesa', '#fbbf24'], ['Lavação', 'despesa', '#22d3ee'],
  ['Livros', 'despesa', '#84cc16'], ['Luz', 'despesa', '#fbbf24'],
  ['Mecânica', 'despesa', '#94a3b8'], ['Mercado', 'despesa', '#34d399'],
  ['Multa', 'despesa', '#ef4444'], ['Médico', 'despesa', '#ec4899'],
  ['Netflix', 'despesa', '#ef4444'], ['Objetos', 'despesa', '#a29bfe'],
  ['Outros', 'despesa', '#94a3b8'], ['Presentes', 'despesa', '#f472b6'],
  ['Seguro', 'despesa', '#3b82f6'], ['Spotify', 'despesa', '#34d399'],
  ['Vestimentas', 'despesa', '#ec4899'], ['Viagem', 'despesa', '#22d3ee'],
  ['YouTube', 'despesa', '#ef4444'],
  // Receitas ("Rendimentos" é criada à parte, como categoria especial)
  ['Freelancer', 'receita', '#22d3ee'], ['Restituição', 'receita', '#84cc16'],
  ['Salário', 'receita', '#34d399'],
];

export function emptyData(name) {
  return {
    schema: 2,
    name: cleanText(name, 40) || 'Você',
    accounts: [],
    categories: [
      ...DEFAULT_CATEGORIES.map(([n, kind, color]) => ({ id: uid(), name: n, kind, color })),
      { id: uid(), name: 'Rendimentos', kind: 'receita', color: '#0984e3', system: RENDIMENTO },
    ],
    transactions: [],
    budgets: [],
  };
}

// Garante a categoria especial "Rendimentos" (usada na seção Investimentos).
export function needsMigration(d) {
  return !d.categories.some((c) => c.system === RENDIMENTO);
}
export function migrate(d) {
  if (!needsMigration(d)) return;
  const existing = d.categories.find((c) => c.kind === 'receita' && /^(rendimentos?|investimentos?)$/i.test(c.name));
  if (existing) { existing.system = RENDIMENTO; existing.name = 'Rendimentos'; return; }
  d.categories.push({ id: uid(), name: 'Rendimentos', kind: 'receita', color: '#0984e3', system: RENDIMENTO });
}

export function slugify(name, taken = []) {
  const base = String(name).normalize('NFD').replace(/[̀-ͯ]/g, '')
    .toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 20) || 'pessoa';
  let slug = base;
  for (let i = 2; taken.includes(slug); i++) slug = `${base}-${i}`;
  return slug;
}

// ---------------------------------------------------------------------
// Validação
// ---------------------------------------------------------------------
export const uid = () => crypto.randomUUID();
export const fail = (msg) => { throw new AppError(msg); };

export function cleanText(v, max) {
  return String(v ?? '').replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
}
export function checkCents(v, { allowNegative = false, allowZero = false } = {}) {
  if (!Number.isSafeInteger(v) || Math.abs(v) >= 1e14) fail('Valor inválido.');
  if (!allowNegative && v < 0) fail('Valor inválido.');
  if (!allowZero && v === 0) fail('Informe um valor maior que zero.');
  return v;
}
const checkColor = (c) => (/^#[0-9a-f]{6}$/i.test(c) ? c : fail('Cor inválida.'));
const checkDate = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(Date.parse(d)) ? d : fail('Data inválida.'));
export const checkMonth = (m) => (/^\d{4}-(0[1-9]|1[0-2])$/.test(m) ? m : fail('Mês inválido.'));

function upsert(list, item, isNew, goneMsg) {
  const i = list.findIndex((x) => x.id === item.id);
  if (i >= 0) list[i] = { ...list[i], ...item };
  else if (isNew) list.push(item);
  else fail(goneMsg);
}

export const ops = {
  rename(d, name) {
    d.name = cleanText(name, 40) || fail('Informe um nome.');
  },

  saveAccount(d, a, isNew) {
    const item = {
      id: a.id,
      name: cleanText(a.name, 40) || fail('Informe o nome da conta.'),
      type: ['corrente', 'poupanca'].includes(a.type) ? a.type : fail('Tipo de conta inválido.'),
      initial_balance: checkCents(a.initial_balance, { allowNegative: true, allowZero: true }),
      color: checkColor(a.color),
      include_in_total: a.include_in_total !== false,
    };
    if (isNew) item.created_at = new Date().toISOString();
    upsert(d.accounts, item, isNew, 'Esta conta foi excluída em outro aparelho.');
  },
  deleteAccount(d, id) {
    d.accounts = d.accounts.filter((a) => a.id !== id);
    d.transactions = d.transactions.filter((t) => t.account_id !== id && t.to_account_id !== id);
  },

  saveCategory(d, c, isNew) {
    const name = cleanText(c.name, 40) || fail('Informe o nome.');
    const existing = d.categories.find((x) => x.id === c.id);
    const kind = existing?.kind || c.kind;
    if (!['despesa', 'receita'].includes(kind)) fail('Tipo inválido.');
    if (d.categories.some((x) => x.id !== c.id && x.kind === kind && x.name.toLowerCase() === name.toLowerCase())) {
      fail('Já existe uma categoria com esse nome.');
    }
    upsert(d.categories, { id: c.id, name, kind, color: checkColor(c.color) }, isNew,
      'Esta categoria foi excluída em outro aparelho.');
  },
  deleteCategory(d, id) {
    if (d.categories.find((c) => c.id === id)?.system) fail('Esta categoria é usada pela seção Investimentos e não pode ser excluída.');
    d.categories = d.categories.filter((c) => c.id !== id);
    d.budgets = d.budgets.filter((b) => b.category_id !== id);
    for (const t of d.transactions) if (t.category_id === id) t.category_id = null;
  },

  saveTransaction(d, t, isNew) {
    const type = ['despesa', 'receita', 'transferencia'].includes(t.type) ? t.type : fail('Tipo inválido.');
    if (!d.accounts.some((a) => a.id === t.account_id)) fail('A conta escolhida não existe mais.');
    const item = {
      id: t.id,
      type,
      amount: checkCents(t.amount),
      date: checkDate(t.date),
      description: cleanText(t.description, 120) || null,
      account_id: t.account_id,
      to_account_id: null,
      category_id: null,
    };
    if (type === 'transferencia') {
      if (!d.accounts.some((a) => a.id === t.to_account_id)) fail('A conta de destino não existe mais.');
      if (t.to_account_id === t.account_id) fail('Escolha contas diferentes.');
      item.to_account_id = t.to_account_id;
    } else if (t.category_id) {
      if (!d.categories.some((c) => c.id === t.category_id && c.kind === type)) fail('A categoria escolhida não existe mais.');
      item.category_id = t.category_id;
    }
    if (isNew) item.created_at = new Date().toISOString();
    upsert(d.transactions, item, isNew, 'Este lançamento foi excluído em outro aparelho.');
  },
  deleteTransaction(d, id) {
    d.transactions = d.transactions.filter((t) => t.id !== id);
  },

  setBudget(d, month, categoryId, cents) {
    checkMonth(month);
    checkCents(cents);
    if (!d.categories.some((c) => c.id === categoryId && c.kind === 'despesa')) fail('Categoria inválida.');
    const b = d.budgets.find((x) => x.month === month && x.category_id === categoryId);
    if (b) b.amount = cents;
    else d.budgets.push({ id: uid(), month, category_id: categoryId, amount: cents });
  },
  deleteBudget(d, id) {
    d.budgets = d.budgets.filter((b) => b.id !== id);
  },
  copyBudgets(d, from, to) {
    checkMonth(from);
    checkMonth(to);
    for (const b of d.budgets.filter((x) => x.month === from)) {
      if (!d.budgets.some((x) => x.month === to && x.category_id === b.category_id)) {
        d.budgets.push({ id: uid(), month: to, category_id: b.category_id, amount: b.amount });
      }
    }
  },
};

// ---------------------------------------------------------------------
// Consultas (dados pessoais)
// ---------------------------------------------------------------------
export const q = {
  account: (id) => D().accounts.find((a) => a.id === id),
  category: (id) => D().categories.find((c) => c.id === id),

  accounts() {
    const data = D();
    const bal = new Map(data.accounts.map((a) => [a.id, a.initial_balance]));
    for (const t of data.transactions) {
      if (!bal.has(t.account_id)) continue;
      if (t.type === 'receita') bal.set(t.account_id, bal.get(t.account_id) + t.amount);
      else bal.set(t.account_id, bal.get(t.account_id) - t.amount);
      if (t.type === 'transferencia' && bal.has(t.to_account_id)) {
        bal.set(t.to_account_id, bal.get(t.to_account_id) + t.amount);
      }
    }
    return [...data.accounts]
      .sort((a, b) => String(a.created_at).localeCompare(String(b.created_at)))
      .map((a) => ({ ...a, balance: bal.get(a.id) }));
  },

  transactionsOfMonth(ym) {
    return D().transactions
      .filter((t) => t.date.startsWith(`${ym}-`))
      .sort((a, b) => b.date.localeCompare(a.date) || String(b.created_at).localeCompare(String(a.created_at)));
  },

  budgets: (ym) => D().budgets.filter((b) => b.month === ym),
};
