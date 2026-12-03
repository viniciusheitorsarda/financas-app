// Seção Investimentos — mesmas fórmulas da planilha:
//   Juros (%)      = rendimento do mês ÷ valor inicial do mês
//   Valor final    = inicial + aporte − retirada + rendimento  (= inicial do mês seguinte)
//   Projeção       = inicial × (1 + juros médio) + aporte médio − retirada média,
//                    com as médias dos últimos 12 meses fechados, a partir do próximo mês
//   Planejado      = soma, por pessoa, de: planejado anterior × (1 + meta de juros do mês) + meta de aporte do mês
// Cada pessoa define, mês a mês, a meta de aporte (R$) e a meta de juros (%). Um mês sem
// valor próprio usa o último mês definido antes dele.
// Valores em centavos.
import { RENDIMENTO, checkMonth, checkCents, cleanText, fail } from './db.js';
import { shiftMonth } from './utils.js';

export const DEFAULT_RATE = 0.0065; // 0,65% a.m.

export function emptyCouple(profile, name) {
  return {
    schema: 1,
    plan: { rate: DEFAULT_RATE, start_month: null, start_value: null },
    people: { [profile]: { name, meta: 0, metas: {}, rates: {}, months: {} } },
  };
}

// Valor vigente num mês: o do próprio mês ou, se não houver, o do último mês definido antes.
function effective(map, ym, fallback) {
  let best = null;
  for (const k of Object.keys(map || {})) if (k <= ym && (best === null || k > best)) best = k;
  return best === null ? fallback : map[best];
}
export const metaFor = (person, ym) => effective(person?.metas, ym, person?.meta || 0);
// Meta de juros da pessoa; sem valor dela, usa a taxa antiga do casal (versões anteriores) ou 0,65%.
export const rateFor = (person, plan, ym) =>
  effective(person?.rates, ym, effective(plan?.rates, ym, plan?.rate ?? DEFAULT_RATE));

export const yearMonths = (year) => Array.from({ length: 12 }, (_, i) => `${year}-${String(i + 1).padStart(2, '0')}`);

// ---------------------------------------------------------------------
// Totais mensais de UMA pessoa, calculados das contas poupança dela
// ---------------------------------------------------------------------
export function computeMyMonths(data, currentYm) {
  const savings = data.accounts.filter((a) => a.type === 'poupanca');
  if (!savings.length) return {};
  const ids = new Set(savings.map((a) => a.id));
  const rendCats = new Set(data.categories.filter((c) => c.system === RENDIMENTO).map((c) => c.id));

  const flows = new Map();
  let first = null;
  const bucket = (ym) => {
    if (!flows.has(ym)) flows.set(ym, { aporte: 0, retirada: 0, rendimento: 0 });
    if (!first || ym < first) first = ym;
    return flows.get(ym);
  };
  for (const a of savings) bucket(String(a.created_at || '').slice(0, 7) || currentYm);

  for (const t of data.transactions) {
    const ym = t.date.slice(0, 7);
    const fromSavings = ids.has(t.account_id);
    const toSavings = t.type === 'transferencia' && ids.has(t.to_account_id);
    if (t.type === 'receita' && fromSavings) {
      const f = bucket(ym);
      if (rendCats.has(t.category_id)) f.rendimento += t.amount; else f.aporte += t.amount;
    } else if (t.type === 'despesa' && fromSavings) {
      bucket(ym).retirada += t.amount;
    } else if (t.type === 'transferencia') {
      if (fromSavings && !toSavings) bucket(ym).retirada += t.amount;
      else if (!fromSavings && toSavings) bucket(ym).aporte += t.amount;
    }
  }

  let balance = savings.reduce((s, a) => s + a.initial_balance, 0);
  const out = {};
  for (let ym = first; ym <= currentYm; ym = shiftMonth(ym, 1)) {
    const f = flows.get(ym) || { aporte: 0, retirada: 0, rendimento: 0 };
    out[ym] = { inicial: balance, ...f };
    balance += f.aporte - f.retirada + f.rendimento;
  }
  return out;
}

// Junta os meses calculados com o histórico digitado à mão (meses anteriores ao app).
export function mergeMonths(stored, computed) {
  const out = {};
  for (const [ym, m] of Object.entries(stored || {})) if (m.manual && !(ym in computed)) out[ym] = m;
  Object.assign(out, computed);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => a.localeCompare(b)));
}

// ---------------------------------------------------------------------
// Alterações no arquivo do casal
// ---------------------------------------------------------------------
export const coupleOps = {
  publishMine(c, profile, name, computed) {
    const p = c.people[profile] || fail('Este perfil não está mais ativo.');
    p.name = name;
    p.months = mergeMonths(p.months, computed);
    p.updated_at = new Date().toISOString();
  },
  addPerson(c, profile, name) {
    if (c.people[profile]) fail('Esse perfil já existe.');
    c.people[profile] = { name: cleanText(name, 40), meta: 0, months: {} };
  },
  removePerson(c, profile) {
    if (!c.people[profile]) fail('Esse perfil não existe mais.');
    if (Object.keys(c.people).length <= 1) fail('É necessário manter pelo menos um perfil.');
    delete c.people[profile];
  },
  // Metas de uma pessoa, mês a mês: metas = { 'AAAA-MM': centavos }, rates = { 'AAAA-MM': taxa }.
  setMetas(c, profile, metas, rates) {
    const p = c.people[profile] || fail('Perfil não encontrado.');
    p.metas = { ...(p.metas || {}) };
    p.rates = { ...(p.rates || {}) };
    for (const [ym, cents] of Object.entries(metas)) {
      checkMonth(ym);
      p.metas[ym] = checkCents(cents, { allowZero: true });
    }
    for (const [ym, r] of Object.entries(rates)) {
      checkMonth(ym);
      if (!Number.isFinite(r) || r < -0.5 || r > 0.5) fail('Meta de juros inválida.');
      p.rates[ym] = r;
    }
  },
  setPlan(c, { start_month, start_value }) {
    if (start_month) checkMonth(start_month);
    if (start_value != null) checkCents(start_value, { allowZero: true });
    c.plan = { ...(c.plan || {}), start_month: start_month || null, start_value: start_value ?? null };
  },
  setManualMonth(c, profile, ym, m, computedMonths, currentYm) {
    checkMonth(ym);
    if (ym > currentYm) fail('Não é possível lançar meses futuros.');
    if (ym in computedMonths) fail('Esse mês já é calculado automaticamente pelas contas poupança no app.');
    const month = {
      inicial: checkCents(m.inicial, { allowZero: true }),
      aporte: checkCents(m.aporte, { allowZero: true }),
      retirada: checkCents(m.retirada, { allowZero: true }),
      rendimento: checkCents(m.rendimento, { allowZero: true, allowNegative: true }),
      manual: true,
    };
    const p = c.people[profile] || fail('Perfil não encontrado.');
    p.months = { ...p.months, [ym]: month };
    p.months = Object.fromEntries(Object.entries(p.months).sort(([a], [b]) => a.localeCompare(b)));
  },
  deleteManualMonth(c, profile, ym) {
    const p = c.people[profile];
    if (p?.months?.[ym]?.manual) delete p.months[ym];
  },
};

// ---------------------------------------------------------------------
// Série mês a mês (executado + projeção) e plano
// ---------------------------------------------------------------------
const mean = (xs) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);

// viewYear só seleciona o ano exibido; a janela das médias termina antes de currentYm.
export function buildSeries(couple, currentYm, horizonYm, viewYear = currentYm.slice(0, 4)) {
  const averageStart = shiftMonth(currentYm, -12);
  const people = Object.entries(couple.people || {})
    .map(([id, p]) => ({
      id, name: p.name, meta: p.meta || 0, metas: p.metas || {}, rates: p.rates || {}, months: p.months || {}, updated_at: p.updated_at,
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const p of people) {
    const keys = Object.keys(p.months).sort();
    p.first = keys[0] || null;
    // Usa apenas registros dentro dos últimos 12 meses fechados. Lacunas no
    // histórico não são tratadas como zero nem preenchidas com meses mais antigos.
    const base = keys.filter((ym) => ym >= averageStart && ym < currentYm);
    const done = base.map((ym) => p.months[ym]);
    p.avg = {
      aporte: Math.round(mean(done.map((m) => m.aporte))),
      guardado: Math.round(mean(done.map((m) => m.aporte - m.retirada))),
      juros: mean(done.filter((m) => m.inicial > 0).map((m) => m.rendimento / m.inicial)),
    };
    // Arredonda a média líquida uma única vez; os fluxos devem somar esse valor.
    p.avg.retirada = p.avg.aporte - p.avg.guardado;
    p.executedCount = done.length;
  }

  const plan = couple.plan || { rate: DEFAULT_RATE };
  const metaTotalAt = (ym) => people.reduce((s, p) => s + metaFor(p, ym), 0);
  const months = yearMonths(viewYear);
  const yearPlan = {
    metaSum: months.reduce((s, ym) => s + metaTotalAt(ym), 0),
    rateAvg: mean(people.flatMap((p) => months.map((ym) => rateFor(p, plan, ym)))),
  };
  const metaTotal = metaTotalAt(currentYm);
  const firsts = people.map((p) => p.first).filter(Boolean);
  if (plan.start_month) firsts.push(plan.start_month);
  if (!firsts.length) return { people, rows: [], plan, metaTotal, yearPlan };
  const start = firsts.sort()[0];

  const prevFinal = {};
  const rows = [];
  for (let ym = start; ym <= horizonYm; ym = shiftMonth(ym, 1)) {
    const row = { ym, status: ym < currentYm ? 'executado' : ym === currentYm ? 'atual' : 'projecao', cells: [] };
    for (const p of people) {
      if (!p.first || ym < p.first) { row.cells.push(null); continue; }
      const m = p.months[ym];
      let cell;
      if (ym <= currentYm) {
        cell = m
          ? { inicial: m.inicial, aporte: m.aporte, retirada: m.retirada, rendimento: m.rendimento, projected: false, manual: !!m.manual }
          : { inicial: prevFinal[p.id] ?? 0, aporte: 0, retirada: 0, rendimento: 0, projected: false, missing: true };
      } else {
        const inicial = prevFinal[p.id] ?? m?.inicial ?? 0;
        cell = {
          inicial,
          aporte: p.avg.aporte,
          retirada: p.avg.retirada,
          rendimento: Math.round(inicial * p.avg.juros),
          projected: true,
        };
      }
      cell.final = cell.inicial + cell.aporte - cell.retirada + cell.rendimento;
      cell.juros = cell.inicial > 0 ? cell.rendimento / cell.inicial : 0;
      prevFinal[p.id] = cell.final;
      row.cells.push(cell);
    }
    const sum = (k) => row.cells.reduce((s, c) => s + (c ? c[k] : 0), 0);
    Object.assign(row, {
      inicial: sum('inicial'), aporte: sum('aporte'), retirada: sum('retirada'),
      rendimento: sum('rendimento'), final: sum('final'),
    });
    rows.push(row);
  }

  // Planejado: começa no mês/valor configurados (ou no primeiro mês com dados).
  const planStart = plan.start_month && plan.start_month >= start ? plan.start_month : start;
  // Cada pessoa tem o próprio planejado (com a própria meta de juros); o total é a soma.
  const startRow = rows.find((r) => r.ym === planStart);
  const startOf = people.map((p, i) => startRow?.cells[i]?.inicial ?? 0);
  if (plan.start_value != null) { // valor inicial informado no plano: divide na proporção de cada um
    const sum = startOf.reduce((s, v) => s + v, 0);
    for (let i = 0; i < startOf.length; i++) {
      startOf[i] = sum > 0 ? plan.start_value * (startOf[i] / sum) : plan.start_value / people.length;
    }
  }
  const planned = [...startOf];
  const currentRow = rows.find((r) => r.ym === currentYm);
  const hasCurrentBalances = currentRow?.cells.some(Boolean);
  let anchoredToActual = false;
  for (const r of rows) {
    if (r.ym < planStart) continue;
    if (!anchoredToActual && r.ym > currentYm && hasCurrentBalances) {
      people.forEach((p, i) => { planned[i] = currentRow.cells[i]?.final ?? 0; });
      anchoredToActual = true;
    }
    const plannedInitial = planned.reduce((s, value) => s + value, 0);
    let plannedInterest = 0;
    let plannedContribution = 0;
    people.forEach((p, i) => { // precisão total, como na planilha
      const rate = rateFor(p, plan, r.ym);
      const contribution = metaFor(p, r.ym);
      plannedInterest += planned[i] * rate;
      plannedContribution += contribution;
      planned[i] = planned[i] * (1 + rate) + contribution;
    });
    const plannedFinal = planned.reduce((s, v) => s + v, 0);
    r.planned = Math.round(plannedFinal);
    r.plannedBreakdown = {
      initial: plannedInitial,
      interest: plannedInterest,
      contribution: plannedContribution,
      final: plannedFinal,
    };
  }
  for (const r of rows) {
    r.meta = metaTotalAt(r.ym);
    r.metas = people.map((p) => metaFor(p, r.ym));
    r.rates = people.map((p) => rateFor(p, plan, r.ym));
  }

  return { people, rows, plan: { ...plan, start_month: planStart }, metaTotal, yearPlan };
}

// Dados de exemplo para o modo de teste (simula a segunda pessoa).
export function samplePerson(currentYm) {
  const months = {};
  let bal = 8281830;
  for (let i = 4; i >= 1; i--) {
    const ym = shiftMonth(currentYm, -i);
    const aporte = [250000, 590000, 250000, 339689][4 - i];
    const rendimento = Math.round(bal * 0.0074);
    months[ym] = { inicial: bal, aporte, retirada: 0, rendimento, manual: true };
    bal += aporte + rendimento;
  }
  months[currentYm] = { inicial: bal, aporte: 0, retirada: 0, rendimento: 0, manual: true };
  return { name: 'Pessoa exemplo', meta: 100000, metas: {}, rates: {}, months, updated_at: new Date().toISOString() };
}
