// Teclado sobreposto: campos somente leitura não abrem o teclado nativo do iOS.
let active = null;
let restoringFocus = false;

export function closeKeypad({ restoreFocus = false } = {}) {
  if (!active) return;
  const { root, input, onKey, inertElements, overflow } = active;
  active = null;
  document.removeEventListener('keydown', onKey, true);
  root.remove();
  inertElements.forEach(([el, wasInert]) => { el.inert = wasInert; });
  document.body.style.overflow = overflow;
  input.setAttribute('aria-expanded', 'false');
  if (restoreFocus && input.isConnected) {
    restoringFocus = true;
    input.focus({ preventScroll: true });
    restoringFocus = false;
  }
}

export function bindNumericKeypad(input, { unit = 'R$', decimals = 2, allowNegative = false } = {}) {
  const currency = unit === 'R$';
  input.readOnly = true;
  input.inputMode = 'none';
  input.setAttribute('aria-haspopup', 'dialog');
  input.setAttribute('aria-expanded', 'false');
  const open = () => {
    if (restoringFocus || active?.input === input || input.disabled) return;
    closeKeypad();
    const initial = Number(input.value.replace(/\./g, '').replace(',', '.')) || 0;
    let entry = String(initial), replace = true, stored = null, operator = null;
    const root = document.createElement('div');
    root.className = 'keypad-root';
    const sheet = input.closest('.sheet');
    root.dataset.tone = sheet?.dataset.tone || 'default';
    const label = input.getAttribute('aria-label') || input.labels?.[0]?.textContent || 'Valor';
    root.innerHTML = `
      <div class="keypad-backdrop"></div>
      <section class="keypad" role="dialog" aria-modal="true" aria-labelledby="keypad-title">
        <div class="keypad-context hidden" id="keypad-context">
          <div class="keypad-context-caption"></div>
          <div class="keypad-context-name"></div>
        </div>
        <div class="keypad-display">
          <div><div id="keypad-title" class="label"></div><span class="keypad-unit"></span></div>
          <div class="keypad-numbers"><div class="keypad-expression"></div><output aria-live="polite"></output></div>
          <button type="button" data-key="backspace" aria-label="Apagar último dígito">⌫</button>
        </div>
        <div class="keypad-tools"><button type="button" data-key="clear">Limpar</button>
          ${allowNegative ? '<button type="button" data-key="sign" aria-label="Trocar sinal">+ / −</button>' : ''}</div>
        <div class="keypad-grid">
          ${[['7','7'],['8','8'],['9','9'],['+','+'],['4','4'],['5','5'],['6','6'],['-','−'],['1','1'],['2','2'],['3','3'],['*','×'],[currency ? '00' : ',', currency ? '00' : ','],['0','0'],['=','='],['/','÷']].map(([key, text]) =>
            `<button type="button" data-key="${key}" aria-label="${({'+':'Somar','-':'Subtrair','*':'Multiplicar','/':'Dividir','=':'Calcular',',':'Vírgula decimal'})[key] || text}">${text}</button>`).join('')}
        </div>
        <div class="keypad-error" role="alert"></div>
        <div class="keypad-actions"><button type="button" class="btn" data-key="cancel">Cancelar</button><button type="button" class="btn" data-key="done">Pronto</button></div>
      </section>`;
    root.querySelector('#keypad-title').textContent = label;
    if (input.dataset.keypadContext) {
      root.querySelector('.keypad-context').classList.remove('hidden');
      root.querySelector('.keypad-context-name').textContent = input.dataset.keypadContext;
      root.querySelector('.keypad-context-caption').textContent = input.dataset.keypadCaption || '';
      root.querySelector('.keypad').setAttribute('aria-describedby', 'keypad-context');
    }
    root.querySelector('.keypad-unit').textContent = currency ? '' : unit;
    const display = root.querySelector('output');
    const error = root.querySelector('.keypad-error');
    const format = (value) => Number(value).toLocaleString('pt-BR', currency
      ? { style: 'currency', currency: 'BRL' } : { maximumFractionDigits: 8 });
    const render = () => {
      const [integer, fraction] = entry.split('.');
      display.textContent = currency ? format(entry)
        : `${integer === '-0' ? '-0' : format(integer)}${fraction !== undefined ? ',' + fraction : ''}`;
      root.querySelector('.keypad-expression').textContent = operator ? `${format(stored)} ${({ '*': '×', '/': '÷', '-': '−' })[operator] || operator}` : '';
    };
    const calculate = () => {
      if (!operator) return true;
      const n = Number(entry);
      if (operator === '/' && n === 0) { error.textContent = 'Não é possível dividir por zero.'; return false; }
      const result = operator === '+' ? stored + n : operator === '-' ? stored - n : operator === '*' ? stored * n : stored / n;
      if (!Number.isFinite(result) || Math.abs(result) > 99999999999.99) { error.textContent = 'O valor é muito alto.'; return false; }
      entry = String(Number(result.toFixed(currency ? 2 : 8)));
      stored = operator = null;
      replace = true;
      return true;
    };
    const press = (key) => {
      error.textContent = '';
      if (key === 'cancel') { closeKeypad({ restoreFocus: true }); return; }
      if (/^\d$/.test(key) || (currency && key === '00')) {
        if (replace) { entry = '0'; replace = false; }
        if (currency) {
          // 1 → R$ 0,01; 12 → R$ 0,12; 123 → R$ 1,23.
          const cents = Math.round(Math.abs(Number(entry)) * 100) * (key === '00' ? 100 : 10) + Number(key);
          if (cents <= 9999999999999) entry = (entry.startsWith('-') ? '-' : '') + (cents / 100).toFixed(2);
        } else {
          const next = entry === '0' ? key : entry === '-0' ? '-' + key : entry + key;
          if ((next.split('.')[1]?.length || 0) <= decimals && Math.abs(Number(next)) <= 99999999999.99) entry = next;
        }
      } else if (key === ',' && !currency) {
        if (replace) entry = '0';
        replace = false;
        if (!entry.includes('.')) entry += '.';
      } else if (key === 'backspace') {
        entry = currency
          ? (entry.startsWith('-') ? '-' : '') + (Math.trunc(Math.round(Math.abs(Number(entry)) * 100) / 10) / 100).toFixed(2)
          : entry.slice(0, -1);
        if (!entry || entry === '-') entry = '0';
        replace = false;
      } else if (key === 'clear') {
        entry = '0'; stored = operator = null; replace = true;
      } else if (key === 'sign' && allowNegative) {
        entry = entry.startsWith('-') ? entry.slice(1) : '-' + entry;
        replace = false;
      } else if (['+', '-', '*', '/'].includes(key)) {
        if (operator && !replace && !calculate()) return;
        stored = Number(entry); operator = key; replace = true;
      } else if (key === '=' || key === 'done') {
        if (operator && replace) { error.textContent = 'Complete a operação.'; return; }
        if (!calculate()) return;
        if (key === 'done') {
          const value = Number(entry);
          if (!allowNegative && value < 0) { error.textContent = 'Informe um valor positivo.'; render(); return; }
          input.value = value.toLocaleString('pt-BR', { minimumFractionDigits: decimals === 2 ? 2 : 0, maximumFractionDigits: decimals });
          input.dispatchEvent(new Event('input', { bubbles: true }));
          input.dispatchEvent(new Event('change', { bubbles: true }));
          closeKeypad({ restoreFocus: true });
          return;
        }
      }
      render();
    };
    const onKey = (event) => {
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      const key = ({ Enter: 'done', Escape: 'cancel', Backspace: 'backspace', Delete: 'clear', '.': ',' })[event.key] || event.key;
      if (/^[0-9,+*/=\-]$/.test(key) || ['done','cancel','backspace','clear'].includes(key)) {
        event.preventDefault(); event.stopPropagation(); press(key);
      } else if (event.key === 'Tab') {
        const buttons = [...root.querySelectorAll('button')];
        const i = buttons.indexOf(document.activeElement);
        event.preventDefault();
        buttons[(i + (event.shiftKey ? -1 : 1) + buttons.length) % buttons.length].focus();
      }
    };
    const inertElements = ['app', 'sheet-root'].map(id => document.getElementById(id)).filter(Boolean).map(el => [el, el.inert]);
    const overflow = document.body.style.overflow;
    active = { root, input, onKey, inertElements, overflow };
    document.body.append(root);
    input.setAttribute('aria-expanded', 'true');
    inertElements.forEach(([el]) => { el.inert = true; });
    document.body.style.overflow = 'hidden';
    root.querySelector('.keypad-backdrop').addEventListener('click', () => closeKeypad({ restoreFocus: true }));
    root.querySelectorAll('[data-key]').forEach(button => button.addEventListener('click', () => press(button.dataset.key)));
    document.addEventListener('keydown', onKey, true);
    root.querySelector('[data-key="7"]').focus({ preventScroll: true });
    render();
  };
  input.addEventListener('focus', open);
  input.addEventListener('click', open);
}

window.addEventListener('hashchange', () => closeKeypad());
