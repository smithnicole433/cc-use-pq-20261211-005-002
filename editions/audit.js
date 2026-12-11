import { createHash } from 'node:crypto';
import { degreeAudit } from '../curriculum/program.js';
import { capacityChanges, resourceAudit } from '../allocation/budget.js';
import { loanAdjustment } from '../allocation/loans.js';

export function inputFingerprint(plan, portfolio, loans = []) {
  return createHash('sha256').update(JSON.stringify({
    plan: [plan.id, plan.version],
    portfolio: portfolio.map(record => [record.id, record.edition]),
    loans: loans.map(loan => [
      loan.id, loan.status, loan.hours, loan.validUntil, loan.planId,
      loan.type, loan.pool, loan.term, loan.confirmedAt ?? null, loan.closedAt ?? null
    ])
  })).digest('hex');
}

export function auditCandidate(plan, portfolio, catalog, loans = [], now = Date.now()) {
  const unchanged = portfolio.filter(other => other.id !== plan.id);
  const degree = degreeAudit(plan, catalog);
  const baseline = resourceAudit(portfolio, catalog);
  const base = resourceAudit([...unchanged, plan], catalog);
  const loan = loanAdjustment(base, loans, plan.id, now);
  return {
    fingerprint: inputFingerprint(plan, portfolio, loans),
    degree,
    capacity: loan.audit,
    baseCapacity: base,
    loanBasis: loan.basis,
    changes: capacityChanges(baseline, base),
    comparableEditions: portfolio.map(item => ({ program: item.id, edition: item.edition, entrants: item.entrants }))
  };
}

export function relevantSignatures(signatures, fingerprint) {
  return ['degree', 'capacity'].map(key => {
    const signature = signatures[key];
    return {
      key,
      recorded: signature ?? null,
      valid: Boolean(signature && signature.fingerprint === fingerprint)
    };
  });
}
