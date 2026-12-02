import { esc, applyStyles } from './utils.js';
import { closeKeypad } from './keypad.js';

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
  current = { backdrop, sheet, onClose, unfit: fitAboveKeyboard(sheet) };
  enableSwipeToClose(sheet, backdrop);
  document.body.style.overflow = 'hidden';
  return sheet;
}

// Teclado aberto (principalmente no iPhone): o teclado não encolhe a página, ele
// cobre a parte de baixo e o Safari empurra a tela para cima. Aqui a janela é
// reposicionada para caber exatamente na área visível acima do teclado (e rola
// por dentro), em vez de a página inteira ser empurrada.
function fitAboveKeyboard(sheet) {
  const vv = window.visualViewport;
  if (!vv) return () => {};
  let frame = 0;
  const apply = () => {
    cancelAnimationFrame(frame);
    frame = requestAnimationFrame(() => {
      const layoutH = document.documentElement.clientHeight;
      const keyboard = layoutH - vv.height;
      if (keyboard < 100) {
        sheet.classList.remove('kb');
        sheet.style.maxHeight = sheet.style.top = sheet.style.bottom = '';
        return;
      }
      sheet.classList.add('kb');
      sheet.style.maxHeight = `${Math.floor(vv.height - 6)}px`;
      sheet.style.bottom = 'auto';
      sheet.style.top = `${Math.round(vv.offsetTop + vv.height - sheet.offsetHeight)}px`;
      // Mantém o campo em foco visível dentro da janela.
      const el = document.activeElement;
      if (el && sheet.contains(el) && el.getBoundingClientRect) {
        const r = el.getBoundingClientRect();
        const sr = sheet.getBoundingClientRect();
        const footer = sheet.querySelector('.btn-row')?.offsetHeight || 0;
        if (r.bottom > sr.bottom - footer || r.top < sr.top) {
          el.scrollIntoView({ block: 'center' });
        }
      }
    });
  };
  vv.addEventListener('resize', apply);
  vv.addEventListener('scroll', apply);
  apply();
  return () => {
    cancelAnimationFrame(frame);
    vv.removeEventListener('resize', apply);
    vv.removeEventListener('scroll', apply);
  };
}

// Arrastar o dedo para baixo fecha a janela (quando ela está rolada até o topo).
function enableSwipeToClose(sheet, backdrop) {
  let startX = 0, startY = 0, dy = 0, t0 = 0, tracking = false, dragging = false;
  const reset = (animate) => {
    sheet.style.transition = animate ? 'transform .2s ease' : '';
    backdrop.style.transition = animate ? 'opacity .2s ease' : '';
    sheet.style.transform = '';
    backdrop.style.opacity = '';
  };
  sheet.addEventListener('touchstart', (e) => {
    tracking = e.touches.length === 1 && sheet.scrollTop <= 0;
    dragging = false;
    dy = 0;
    if (!tracking) return;
    startX = e.touches[0].clientX;
    startY = e.touches[0].clientY;
    t0 = Date.now();
  }, { passive: true });
  sheet.addEventListener('touchmove', (e) => {
    if (!tracking) return;
    const x = e.touches[0].clientX - startX;
    dy = e.touches[0].clientY - startY;
    if (!dragging) {
      // Só vira "arrastar" se o movimento for para baixo e mais vertical que horizontal.
      if (Math.abs(dy) < 8 && Math.abs(x) < 8) return;
      if (dy <= 0 || Math.abs(x) > dy || sheet.scrollTop > 0) { tracking = false; return; }
      dragging = true;
      sheet.style.transition = 'none';
      backdrop.style.transition = 'none';
      if (document.activeElement && sheet.contains(document.activeElement)) document.activeElement.blur();
    }
    e.preventDefault();
    const d = Math.max(0, dy);
    sheet.style.transform = `translateY(${d}px)`;
    backdrop.style.opacity = String(Math.max(0, 1 - d / Math.max(sheet.offsetHeight, 1)));
  }, { passive: false });
  const end = () => {
    if (!dragging) { tracking = false; return; }
    tracking = dragging = false;
    const fast = dy > 50 && Date.now() - t0 < 300;
    if (dy > Math.min(120, sheet.offsetHeight * 0.25) || fast) {
      sheet.style.transition = 'transform .18s ease';
      backdrop.style.transition = 'opacity .18s ease';
      sheet.style.transform = 'translateY(100%)';
      backdrop.style.opacity = '0';
      setTimeout(() => { if (current?.sheet === sheet) closeSheet(); }, 170);
    } else {
      reset(true);
    }
  };
  sheet.addEventListener('touchend', end);
  sheet.addEventListener('touchcancel', end);
}

export function closeSheet() {
  closeKeypad();
  if (!current) return;
  const { backdrop, sheet, onClose } = current;
  current.unfit();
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
