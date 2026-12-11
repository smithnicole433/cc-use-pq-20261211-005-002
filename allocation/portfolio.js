import { number, select } from '../curriculum/input.js';
import { departmentNames } from '../curriculum/catalog.js';
import { resourceAudit } from './budget.js';
import { consumedLoanSources, isLoanActive, loanCap, loanKey } from './loans.js';

const modes = ['all', 'teacher', 'lab'];

function loanContextView(ctx, row) {
  if (!ctx) return {};
  const now = ctx.now ?? Date.now();
  const key = loanKey(row.type, row.id, row.term);
  const inPool = ctx.loans.filter(loan => loanKey(loan.type, loan.pool, loan.term) === key);
  const active = inPool.filter(loan => isLoanActive(loan, now));
  const activeHours = active.reduce((sum, loan) => sum + loan.hours, 0);
  const pendingHours = inPool.filter(loan => loan.status === 'issued')
    .reduce((sum, loan) => sum + loan.hours, 0);
  const cap = loanCap(row.protectedHours);
  const consumed = consumedLoanSources(ctx.basis ?? [], ctx.loans, key, now);
  const loaned = consumed.reduce((sum, match) => sum + match.basis.hours, 0);
  return {
    loanCap: cap,
    loanUsed: activeHours,
    loanPending: pendingHours,
    loanAvailable: cap - activeHours,
    loaned,
    reserveAfterLoan: row.protectedHours - loaned,
    remainingWithLoan: row.remaining + loaned,
    loanSources: consumed.map(match => ({
      id: match.loan.id, planId: match.loan.planId, hours: match.basis.hours,
      status: match.loan.status, validUntil: match.loan.validUntil, note: match.loan.note
    }))
  };
}

function termDemand(audit, term, type, ctx) {
  return audit.budgets.filter(row => row.term === term
    && (type === 'all' || row.type === type)).map(row => ({
    id: row.id,
    title: row.title,
    type: row.type,
    limit: row.limit,
    available: row.available,
    reserved: row.protectedHours,
    protectedHours: row.protectedHours,
    committed: row.hours,
    remaining: row.remaining,
    programCount: new Set(row.uses.flatMap(use => use.members)).size,
    ...loanContextView(ctx, row)
  }));
}

function roster(programs, courses, term) {
  const departmentFor = new Map(courses.map(course => [course.id, course.department]));
  return programs.flatMap(program => {
    const scheduled = program.offerings.filter(offering => offering.term === term);
    if (!scheduled.length) return [];
    return [{
      id: program.id, title: program.title, edition: program.edition, entrants: program.entrants,
      departments: [...new Set(scheduled.map(item => departmentFor.get(item.course)))].map(id => departmentNames[id])
    }];
  });
}

export function portfolioTerm(programs, catalog, term = 1, type = 'all', ctx = null) {
  number(term, '供给学期', 1, 6);
  select(type, modes, '资源类别');
  const audit = resourceAudit(programs, catalog);
  const budgets = termDemand(audit, term, type, ctx);
  return {
    term,
    type,
    budgets,
    portfolio: roster(programs, catalog.inDependencyOrder(), term)
  };
}

function loanRow(loan, now) {
  return {
    id: loan.id, type: loan.type, pool: loan.pool, term: loan.term, planId: loan.planId,
    hours: loan.hours, status: loan.status, note: loan.note, validUntil: loan.validUntil,
    createdAt: loan.createdAt, confirmedAt: loan.confirmedAt, closedAt: loan.closedAt,
    active: isLoanActive(loan, now)
  };
}

export function portfolioPool(programs, catalog, term, type, id, ctx = null) {
  const summary = portfolioTerm(programs, catalog, term, type, ctx);
  const budget = summary.budgets.find(item => item.id === id);
  if (!budget) return undefined;
  const audit = resourceAudit(programs, catalog);
  const key = budget.type === 'teacher' ? 'department' : 'lab';
  const rows = audit.offerings.filter(group => group.term === term && group[key] === id).map(group => ({
    course: group.course, title: group.title, entries: group.entries, sections: group.sections,
    seats: group.seats, hours: key === 'lab' ? group.labHours : group.teachingHours
  }));
  const now = ctx?.now ?? Date.now();
  const loans = (ctx?.loans ?? [])
    .filter(loan => loan.type === budget.type && loan.pool === budget.id && loan.term === term)
    .map(loan => loanRow(loan, now));
  return { term, budget, offerings: rows, loans };
}
