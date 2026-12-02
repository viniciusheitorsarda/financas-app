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
  closePicker();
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

// Seleção sobre o formulário: mantém todos os campos e o ponto de rolagem.
let picker = null;
function closePicker({ restoreFocus = false } = {}) {
  if (!picker) return;
  const { root, trigger, inertElements, overflow, onKey, unfit } = picker;
  picker = null;
  unfit();
  document.removeEventListener('keydown', onKey, true);
  if (root.contains(document.activeElement)) document.activeElement.blur();
  root.remove();
  inertElements.forEach(([el, wasInert]) => { el.inert = wasInert; });
  document.body.style.overflow = overflow;
  trigger.setAttribute('aria-expanded', 'false');
  if (restoreFocus && trigger.isConnected) trigger.focus({ preventScroll: true });
}

export function openPicker({ title, options, selected, trigger, onSelect }) {
  closePicker();
  closeKeypad();
  const root = document.createElement('div');
  root.className = 'picker-root';
  root.innerHTML = `
    <div class="picker-backdrop"></div>
    <section class="sheet picker-sheet" role="dialog" aria-modal="true" aria-labelledby="picker-title">
      <div class="sheet-handle"></div>
      <div class="picker-heading"><h2 id="picker-title">${esc(title)}</h2><button type="button" class="icon-btn picker-close" aria-label="Fechar seleção">×</button></div>
      <input class="input picker-search" type="search" placeholder="Buscar" aria-label="Buscar na lista" autocomplete="off">
      <div class="picker-options"></div>
      <div class="picker-empty muted hidden" role="status">Nenhum resultado encontrado.</div>
    </section>`;
  const list = root.querySelector('.picker-options');
  const normalize = text => text.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLocaleLowerCase('pt-BR');
  const render = () => {
    const query = normalize(root.querySelector('.picker-search').value.trim());
    const filtered = options.filter(option => normalize(option.label).includes(query));
    list.innerHTML = filtered.map(option => `
      <button type="button" class="list-item picker-option" data-option="${esc(option.id)}" aria-pressed="${option.id === selected}">
        <span class="icon-circle" data-color="${esc(option.color)}">${option.icon}</span>
        <span class="main"><span class="title">${esc(option.label)}</span>${option.subtitle ? `<span class="subtitle">${esc(option.subtitle)}</span>` : ''}</span>
        <span class="picker-check" aria-hidden="true">${option.id === selected ? '✓' : ''}</span>
      </button>`).join('');
    applyStyles(list);
    root.querySelector('.picker-empty').classList.toggle('hidden', filtered.length > 0);
    list.querySelectorAll('[data-option]').forEach(button => button.addEventListener('click', () => {
      const id = button.dataset.option;
      closePicker({ restoreFocus: true });
      onSelect(id);
    }));
  };
  const onKey = event => {
    if (event.key === 'Escape') {
      event.preventDefault(); event.stopPropagation(); closePicker({ restoreFocus: true });
    } else if (event.key === 'Tab') {
      const elements = [...root.querySelectorAll('button, input')];
      const index = elements.indexOf(document.activeElement);
      event.preventDefault();
      elements[(index + (event.shiftKey ? -1 : 1) + elements.length) % elements.length].focus();
    }
  };
  const inertElements = ['app', 'sheet-root'].map(id => document.getElementById(id)).filter(Boolean).map(el => [el, el.inert]);
  const overflow = document.body.style.overflow;
  document.body.append(root);
  picker = { root, trigger, inertElements, overflow, onKey, unfit: fitAboveKeyboard(root.querySelector('.picker-sheet')) };
  inertElements.forEach(([el]) => { el.inert = true; });
  document.body.style.overflow = 'hidden';
  trigger.setAttribute('aria-expanded', 'true');
  root.querySelector('.picker-search').addEventListener('input', render);
  root.querySelector('.picker-backdrop').addEventListener('click', () => closePicker({ restoreFocus: true }));
  root.querySelector('.picker-close').addEventListener('click', () => closePicker({ restoreFocus: true }));
  document.addEventListener('keydown', onKey, true);
  render();
  (root.querySelector('[aria-pressed="true"]') || root.querySelector('.picker-close')).focus({ preventScroll: true });
}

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
