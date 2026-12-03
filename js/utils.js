import { bindNumericKeypad } from './keypad.js';

// Escapa texto para uso seguro dentro de HTML (evita XSS).
const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
}

export function safeColor(c) {
  return /^#[0-9a-f]{6}$/i.test(String(c)) ? c : '#888888';
}

// Aplica cores e percentuais definidos via data-atributos (CSP bloqueia style inline).
export function applyStyles(root) {
  root.querySelectorAll('[data-color]').forEach((el) => {
    el.style.setProperty('--c', safeColor(el.dataset.color));
  });
  root.querySelectorAll('[data-pct]').forEach((el) => {
    const n = Math.max(0, Math.min(100, Number(el.dataset.pct) || 0));
    el.style.setProperty('--pct', `${n}%`);
  });
}

// ---------- Dinheiro ----------
const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });
const num = new Intl.NumberFormat('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

// Todos os valores do app são guardados em CENTAVOS (inteiros).
export const money = (cents) => brl.format((Number(cents) || 0) / 100);
export const formatCents = (cents) => num.format((Number(cents) || 0) / 100);

// Mantém os valores em centavos e usa o teclado do app para editar.
export function bindMoneyInput(input, { allowNegative = false } = {}) {
  let negative = false;
  const read = () => {
    const digits = input.value.replace(/\D/g, '').slice(0, 13);
    return parseInt(digits || '0', 10);
  };
  const render = (cents) => {
    input.value = (negative && cents ? '-' : '') + formatCents(cents);
  };
  input.addEventListener('input', () => {
    if (allowNegative) negative = input.value.includes('-');
    render(read());
  });
  bindNumericKeypad(input, { allowNegative });
  return {
    get cents() { return (negative ? -1 : 1) * read(); },
    set cents(v) { negative = allowNegative && v < 0; render(Math.abs(Math.round(v))); },
  };
}

// ---------- Datas (sempre em horário local) ----------
export function isoDate(d) {
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}
export const today = () => isoDate(new Date());
export function yesterday() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return isoDate(d);
}
export const currentMonth = () => today().slice(0, 7);

export function monthRange(ym) {
  const [y, m] = ym.split('-').map(Number);
  return { start: `${ym}-01`, end: isoDate(new Date(y, m, 0)) };
}
export function shiftMonth(ym, delta) {
  const [y, m] = ym.split('-').map(Number);
  const d = new Date(y, m - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}
export function monthLabel(ym) {
  const [y, m] = ym.split('-').map(Number);
  const s = new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'long', year: 'numeric' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}
export function monthShort(ym) {
  const [y, m] = ym.split('-').map(Number);
  const s = new Date(y, m - 1, 1).toLocaleDateString('pt-BR', { month: 'short' }).replace('.', '');
  return `${s.charAt(0).toUpperCase()}${s.slice(1)} ${y}`;
}

// Porcentagem: 0.0125 → "1,25%"
export const pct = (v) => `${((Number(v) || 0) * 100).toLocaleString('pt-BR', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}%`;

// "0,65" → 0.0065 (aceita vírgula ou ponto). NaN se inválido.
export function parsePercent(str) {
  const n = Number(String(str).trim().replace('%', '').replace(',', '.'));
  return Number.isFinite(n) ? n / 100 : NaN;
}

export function dayLabel(iso) {
  if (iso === today()) return 'Hoje';
  if (iso === yesterday()) return 'Ontem';
  const [y, m, d] = iso.split('-').map(Number);
  const s = new Date(y, m - 1, d).toLocaleDateString('pt-BR', { weekday: 'long', day: '2-digit', month: 'short' });
  return s.charAt(0).toUpperCase() + s.slice(1);
}
export function shortDate(iso) {
  const [, m, d] = iso.split('-');
  return `${d}/${m}`;
}

// ---------- Erros ----------
export function friendlyError(err) {
  const msg = String(err?.message || err || '');
  if (err?.name === 'GitHubError') {
    if (err.status === 0) return 'Não foi possível conectar ao GitHub. Verifique a conexão e tente novamente.';
    if (err.status === 401) return 'Token inválido ou expirado. Em "Mais", use "Desconectar este aparelho" e conecte com um token novo.';
    if (err.status === 403 && /rate limit/i.test(msg)) return 'Limite de uso da API do GitHub atingido. Aguarde alguns minutos.';
    if (err.status === 403) return 'O GitHub recusou esta operação. Verifique o acesso do token ao repositório e a permissão Contents; outras restrições também podem bloquear o acesso.';
    if (err.status === 429) return 'Limite de uso da API do GitHub atingido. Aguarde e tente novamente.';
    if (err.status === 404) return 'Repositório não encontrado, ou o token não tem acesso a ele.';
    if (err.status >= 500) return 'O GitHub está instável no momento. Tente de novo em instantes.';
    return 'Erro ao falar com o GitHub. Tente novamente.';
  }
  if (err instanceof AppError || err?.name === 'WrongPasswordError') return msg;
  if (/Failed to fetch|NetworkError|Load failed/i.test(msg)) return 'Sem conexão com a internet.';
  console.error(err);
  return 'Algo deu errado. Tente novamente.';
}

// Erro com mensagem já pronta para mostrar ao usuário.
export class AppError extends Error {
  constructor(message) { super(message); this.name = 'AppError'; }
}
