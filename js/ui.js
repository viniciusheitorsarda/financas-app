import { esc, applyStyles } from './utils.js';

// ---------- Toast ----------
let toastTimer;
export function toast(message, { error = false } = {}) {
  const el = document.getElementById('toast');
  el.textContent = message;
  el.classList.toggle('error', error);
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2600);
}

// ---------- Bottom sheet ----------
let current = null;

export function openSheet(html, { onClose } = {}) {
  closeSheet();
  const root = document.getElementById('sheet-root');
  const backdrop = document.createElement('div');
  backdrop.className = 'sheet-backdrop';
  const sheet = document.createElement('div');
  sheet.className = 'sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.innerHTML = html;
  applyStyles(sheet);
  root.append(backdrop, sheet);
  backdrop.addEventListener('click', () => closeSheet());
  current = { backdrop, sheet, onClose };
  document.body.style.overflow = 'hidden';
  return sheet;
}

export function closeSheet() {
  if (!current) return;
  const { backdrop, sheet, onClose } = current;
  current = null;
  backdrop.remove();
  sheet.remove();
  document.body.style.overflow = '';
  onClose?.();
}

window.addEventListener('hashchange', () => closeSheet());

export function confirmSheet({ title, message, confirmText = 'Confirmar', danger = false }) {
  return new Promise((resolve) => {
    let answered = false;
    const sheet = openSheet(`
      <div class="sheet-handle"></div>
      <h2>${esc(title)}</h2>
      <p class="muted">${esc(message)}</p>
      <div class="btn-row">
        <button class="btn" data-act="no">Cancelar</button>
        <button class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-act="yes">${esc(confirmText)}</button>
      </div>`, { onClose: () => { if (!answered) resolve(false); } });
    sheet.querySelector('[data-act="no"]').onclick = () => { answered = true; closeSheet(); resolve(false); };
    sheet.querySelector('[data-act="yes"]').onclick = () => { answered = true; closeSheet(); resolve(true); };
  });
}

// Desabilita um botão enquanto uma ação assíncrona roda.
export async function busy(button, fn) {
  if (button.disabled) return;
  const label = button.innerHTML;
  button.disabled = true;
  button.textContent = 'Aguarde…';
  try {
    return await fn();
  } finally {
    button.disabled = false;
    button.innerHTML = label;
  }
}
