import { PlanError, number, select } from '../curriculum/input.js';
import { capacityCalendar } from './budget.js';

export const loanActions = ['loan-issue', 'loan-confirm', 'loan-withdraw', 'loan-expire'];
export const loanStatuses = ['issued', 'confirmed', 'withdrawn', 'expired'];

export const poolKinds = Object.freeze({
  teacher: ['math', 'systems', 'design'],
  lab: ['basic', 'advanced', 'compute']
});

const calendar = new Map(capacityCalendar().map(row => [loanKey(row.type, row.id, row.term), row]));

export function loanKey(type, pool, term) {
  return [type, pool, term].join('/');
}

export function poolCalendar(type, pool, term) {
  return calendar.get(loanKey(type, pool, term));
}

// 保底红线：外借后池内剩余保留时数不得少于初始保留时数的一半。
// 借用只按整数小时发生，因此单池单学期累计有效借用上限为 floor(protectedHours / 2)。
export function loanCap(protectedHours) {
  return Math.floor(protectedHours / 2);
}

// 有效期可传 YYYY-MM-DD（按当日 UTC 结束生效）或完整 ISO 时间。
export function parseValidUntil(value) {
  if (typeof value !== 'string' || !value.trim()) {
    throw new PlanError('VALID_UNTIL', '回执必须填写有效期', 422);
  }
  const text = value.trim();
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(text);
  if (dateOnly) {
    const [, year, month, day] = dateOnly.map(Number);
    const last = new Date(Date.UTC(year, month - 1, day + 1, 0, 0, 0, -1));
    const probe = new Date(Date.UTC(year, month - 1, day));
    if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== day) {
      throw new PlanError('VALID_UNTIL', '有效期日期无效', 422);
    }
    return last.toISOString();
  }
  const instant = Date.parse(text);
  if (!Number.isFinite(instant)) throw new PlanError('VALID_UNTIL', '有效期格式无效', 422);
  return new Date(instant).toISOString();
}

// 只有已确认且仍在有效期内的回执才是“有效借用”；待确认、撤回、到期（含越过有效期）均不占用。
export function isLoanActive(loan, now = Date.now()) {
  if (!loan || loan.status !== 'confirmed') return false;
  if (loan.validUntil) {
    const deadline = Date.parse(loan.validUntil);
    if (Number.isFinite(deadline) && deadline <= now) return false;
  }
  return true;
}

export function activeLoansAt(loans, key, now = Date.now()) {
  return loans.filter(loan => loanKey(loan.type, loan.pool, loan.term) === key && isLoanActive(loan, now));
}

// 单池单学期的台账余额视图。pending 为已签发待确认，不提前占用可借额度。
export function poolLoanSummary(loans, entry, now = Date.now()) {
  const key = loanKey(entry.type, entry.id, entry.term);
  const inPool = loans.filter(loan => loanKey(loan.type, loan.pool, loan.term) === key);
  const active = inPool.filter(loan => isLoanActive(loan, now));
  const pending = inPool.filter(loan => loan.status === 'issued');
  const activeHours = active.reduce((sum, loan) => sum + loan.hours, 0);
  const pendingHours = pending.reduce((sum, loan) => sum + loan.hours, 0);
  const cap = loanCap(entry.protectedHours);
  return {
    cap,
    activeHours,
    pendingHours,
    available: cap - activeHours,
    activeLoanIds: active.map(loan => loan.id)
  };
}

// 在事务内校验新的已确认借用不会击穿保底红线。ignoreId 用于状态迁移自身。
export function assertRedline(loans, entry, hours, now = Date.now(), ignoreId = null) {
  const cap = loanCap(entry.protectedHours);
  const used = activeLoansAt(loans, loanKey(entry.type, entry.id, entry.term), now)
    .filter(loan => loan.id !== ignoreId)
    .reduce((sum, loan) => sum + loan.hours, 0);
  if (used + hours > cap) {
    throw new PlanError('LOAN_REDLINE',
      '同池同期有效借用合计将超过保底可借上限 ' + cap + 'h（初始保留 ' + entry.protectedHours + 'h 的一半）',
      409, { cap, protectedHours: entry.protectedHours, used, hours, available: cap - used });
  }
  return { cap, used, available: cap - used - hours };
}

// 把受益于指定候选的有效回执叠加到资源审计上：
// 回执额度只冲抵该候选在对应池学期的容量缺口，绝不跨方案生效。
export function loanAdjustment(audit, loans, planId, now = Date.now()) {
  const basis = [];
  const budgets = audit.budgets.map(row => {
    const sources = loans.filter(loan => loan.planId === planId
      && loan.type === row.type && loan.pool === row.id && loan.term === row.term
      && isLoanActive(loan, now));
    if (!sources.length) {
      return { ...row, loanHours: 0, loanSources: [], remainingWithLoan: row.remaining };
    }
    const loanHours = sources.reduce((sum, loan) => sum + loan.hours, 0);
    for (const loan of sources) {
      basis.push({
        loanId: loan.id, planId, type: row.type, pool: row.id, term: row.term,
        hours: loan.hours, validUntil: loan.validUntil
      });
    }
    return {
      ...row,
      loanHours,
      loanSources: sources.map(loan => ({ loanId: loan.id, hours: loan.hours, validUntil: loan.validUntil })),
      remainingWithLoan: row.remaining + loanHours
    };
  });
  const overbooked = budgets
    .filter(row => row.remainingWithLoan < 0)
    .map(row => ({
      code: 'CAPACITY', type: row.type, pool: row.id, term: row.term,
      demand: row.hours, available: row.available + row.loanHours,
      excess: -row.remainingWithLoan, loanHours: row.loanHours
    }));
  return { audit: { ...audit, budgets, overbooked, passed: overbooked.length === 0 }, basis };
}

// 供给页用：当前生效发布快照中冻结过、且台账里仍有效的回执，才构成现行生效借用扣减。
export function consumedLoanSources(basis, loans, key, now = Date.now()) {
  const activeById = new Map(loans.filter(loan => isLoanActive(loan, now)).map(loan => [loan.id, loan]));
  return (basis ?? [])
    .filter(item => loanKey(item.type, item.pool, item.term) === key)
    .map(item => ({ basis: item, loan: activeById.get(item.loanId) }))
    .filter(match => match.loan && match.loan.planId === match.basis.planId);
}

export function validateIssueData(data) {
  const type = select(data.type, ['teacher', 'lab'], '资源类别');
  const pool = select(data.pool, poolKinds[type], '资源池');
  const term = number(data.term, '学期', 1, 6);
  const entry = poolCalendar(type, pool, term);
  if (!entry) throw new PlanError('POOL_NOT_FOUND', '资源池或学期不存在', 404);
  const hours = number(data.hours, '借用小时', 1, 240);
  if (hours > loanCap(entry.protectedHours)) {
    throw new PlanError('LOAN_HOURS',
      '单张回执只能按整数小时外借，且不得超过该池学期保底可借上限 ' + loanCap(entry.protectedHours) + 'h',
      422, { cap: loanCap(entry.protectedHours), protectedHours: entry.protectedHours });
  }
  const validUntil = parseValidUntil(data.validUntil);
  const note = typeof data.note === 'string' ? data.note.trim().slice(0, 160) : '';
  return { type, pool, term, hours, validUntil, note, entry };
}
