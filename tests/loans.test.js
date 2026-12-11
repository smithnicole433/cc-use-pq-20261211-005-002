import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Store } from '../editions/store.js';
import { application } from '../server/http.js';
import { seed } from '../editions/demo.js';
import { manufacturing } from '../editions/demo.js';
import { actor, clock, rejects, setup } from './scenario.js';

// 直接从领域模块取纯函数，覆盖红线算术与台账汇总。
import { loanCap, parseValidUntil, isLoanActive, poolLoanSummary } from '../allocation/loans.js';
import { capacityCalendar } from '../allocation/budget.js';

function loan(actorStore, id, kind, pool, term, hours, extra = {}) {
  const issued = actorStore.execute(id, 'loan-issue', {
    type: kind, pool, term, hours, note: extra.note ?? '定向借用',
    validUntil: extra.validUntil ?? '2027-12-31'
  });
  if (extra.confirm !== false) {
    actorStore.execute(id, 'loan-confirm', { loanId: issued.loan.id, note: '' });
  }
  return issued.loan;
}

test('red-line cap is exactly half of initial protected hours by integer floor', () => {
  const expected = { math: 10, systems: 11, design: 6, basic: 7, advanced: 5, compute: 6 };
  for (const entry of capacityCalendar()) {
    assert.equal(loanCap(entry.protectedHours), expected[entry.id], entry.id + '/' + entry.term);
    const summary = poolLoanSummary([], entry, Date.parse('2026-12-11T00:00:00Z'));
    assert.equal(summary.cap, expected[entry.id]);
    assert.equal(summary.available, expected[entry.id]);
  }
  assert.equal(parseValidUntil('2027-12-31'), '2027-12-31T23:59:59.999Z');
  rejects(() => parseValidUntil('not-a-date'), 'VALID_UNTIL');
  rejects(() => parseValidUntil('2026-02-30'), 'VALID_UNTIL');
});

test('receipt only offsets its named beneficiary and only after confirmation', context => {
  const { store } = setup(context);
  const web = actor(store, 'BEN');
  web.create('PILOT-A', manufacturing(35));
  web.create('PILOT-B', manufacturing(35));

  assert.equal(store.review('PILOT-A').capacity.passed, false);
  const pending = loan(web, 'PILOT-A', 'lab', 'advanced', 4, 4, { confirm: false });
  assert.equal(pending.status, 'issued');
  assert.equal(store.review('PILOT-A').capacity.passed, false, '待确认回执不能冲抵试算');

  web.execute('PILOT-A', 'loan-confirm', { loanId: pending.id, note: '' });
  // 综合实验室缺口闭合，但数理教学部第 1 学期仍差 2h。
  assert.equal(store.review('PILOT-A').capacity.passed, false);
  loan(web, 'PILOT-A', 'teacher', 'math', 1, 2);
  const review = store.review('PILOT-A');
  assert.equal(review.capacity.passed, true);

  const advanced = store.allocation('PILOT-A').budgets
    .find(row => row.type === 'lab' && row.id === 'advanced' && row.term === 4);
  assert.equal(advanced.remaining, -4);
  assert.equal(advanced.loanHours, 4);
  assert.equal(advanced.remainingWithLoan, 0);
  assert.deepEqual(advanced.loanSources.map(source => source.loanId), ['LOAN-001']);

  // 未持有效回执的乙方案不能借用甲的额度。
  assert.equal(store.review('PILOT-B').capacity.passed, false);
  const bAdvanced = store.allocation('PILOT-B').budgets
    .find(row => row.id === 'advanced' && row.term === 4);
  assert.equal(bAdvanced.loanHours, 0);
});

test('parallel claimants compete for the finite reserve and red-line rejects overcommit', context => {
  const { store } = setup(context);
  const web = actor(store, 'CMP');
  web.create('CLAIM-A', manufacturing(35));
  web.create('CLAIM-B', manufacturing(35));
  const first = loan(web, 'CLAIM-A', 'lab', 'advanced', 4, 4); // 4/5
  const secondIssue = web.execute('CLAIM-B', 'loan-issue', {
    type: 'lab', pool: 'advanced', term: 4, hours: 2, note: '', validUntil: '2027-12-31'
  }).loan;

  rejects(() => web.execute('CLAIM-B', 'loan-confirm', { loanId: secondIssue.id, note: '' }),
    'LOAN_REDLINE', { cap: 5, used: 4, hours: 2, available: 1 });
  assert.equal(store.loanById(secondIssue.id).status, 'issued', '确认失败回滚，回执仍为待确认');
  rejects(() => web.execute('CLAIM-B', 'loan-issue', {
    type: 'lab', pool: 'advanced', term: 4, hours: 6, note: '', validUntil: '2027-12-31'
  }), 'LOAN_HOURS', { cap: 5 });

  const board = store.loanBoard();
  const pool = board.pools.find(item => item.type === 'lab' && item.id === 'advanced' && item.term === 4);
  assert.equal(pool.activeHours, 4);
  assert.equal(pool.pendingHours, 2);
  assert.equal(pool.available, 1);

  // 撤回甲的回执后空间重新开放，乙的待确认回执可以确认。
  web.execute('CLAIM-A', 'loan-withdraw', { loanId: first.id, note: '' });
  assert.equal(store.loanById(first.id).status, 'withdrawn');
  web.execute('CLAIM-B', 'loan-confirm', { loanId: secondIssue.id, note: '' });
  const after = store.loanBoard().pools.find(item =>
    item.type === 'lab' && item.id === 'advanced' && item.term === 4);
  assert.equal(after.activeHours, 2);
  assert.equal(after.available, 3);
});

test('withdraw and expiry free quota and recompute current supply while snapshots stay frozen', context => {
  const { store } = setup(context);
  const web = actor(store, 'RET');
  web.create('PUB-A', manufacturing(35));
  const lab = loan(web, 'PUB-A', 'lab', 'advanced', 4, 4);
  const math = loan(web, 'PUB-A', 'teacher', 'math', 1, 2);
  web.approve('PUB-A');
  assert.equal(store.history('PUB-A').length, 1);
  const frozen = store.edition('PUB-A', 1);

  let term4 = store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced');
  assert.equal(term4.committed, 24);
  assert.equal(term4.remaining, -4);
  assert.equal(term4.loaned, 4);
  assert.equal(term4.reserveAfterLoan, 6);
  assert.equal(term4.remainingWithLoan, 0);
  assert.deepEqual(term4.loanSources.map(source => [source.id, source.planId, source.hours]),
    [[lab.id, 'PUB-A', 4]]);
  const pool = store.publishedPool(4, 'lab', 'advanced');
  assert.deepEqual(pool.budget.loanSources.map(source => source.id), [lab.id]);
  assert.ok(pool.loans.some(item => item.id === lab.id && item.planId === 'PUB-A'));
  assert.ok(!pool.loans.some(item => item.id === math.id), '跨池回执不出现在本池明细中');

  // 回执到期归还：现行供给立刻按归还后的保留量重算并暴露存量缺口。
  web.execute('PUB-A', 'loan-expire', { loanId: lab.id, note: '' });
  term4 = store.publishedTerm(4, 'lab').budgets.find(row => row.id === 'advanced');
  assert.equal(term4.loaned, 0);
  assert.equal(term4.reserveAfterLoan, 10);
  assert.equal(term4.remainingWithLoan, -4);
  assert.equal(term4.loanSources.length, 0);

  // 旧版快照与跨版对比原样保留发版当刻的借用依据。
  assert.deepEqual(store.edition('PUB-A', 1), frozen);
  assert.deepEqual(frozen.audit.loanBasis.map(item => item.loanId).sort(), [lab.id, math.id].sort());

  // 撤回数学池回执同样即时重算。
  web.execute('PUB-A', 'loan-withdraw', { loanId: math.id, note: '' });
  const term1 = store.publishedTerm(1, 'teacher').budgets.find(row => row.id === 'math');
  assert.equal(term1.loaned, 0);
  assert.equal(term1.remainingWithLoan, -2);
  assert.deepEqual(store.edition('PUB-A', 1), frozen);
});

test('comparison carries frozen loan basis across editions without rewriting old accounts', context => {
  const { store } = setup(context);
  const web = actor(store, 'CMP2');
  web.create('VER-A', manufacturing(20));
  web.approve('VER-A');
  web.revise('VER-A', manufacturing(35));
  const lab = loan(web, 'VER-A', 'lab', 'advanced', 4, 4);
  loan(web, 'VER-A', 'teacher', 'math', 1, 2);
  web.approve('VER-A');
  const delta = store.difference('VER-A', 1, 2);
  assert.equal(delta.entrants.before, 20);
  assert.equal(delta.entrants.after, 35);
  assert.deepEqual(delta.loans.before, []);
  assert.deepEqual(delta.loans.after.map(item => item.loanId).sort(), ['LOAN-001', 'LOAN-002']);
  assert.ok(delta.resources.some(row => row.id === 'advanced' && row.term === 4 && row.after === 24));
  web.execute('VER-A', 'loan-expire', { loanId: lab.id, note: '' });
  const deltaAfter = store.difference('VER-A', 1, 2);
  assert.deepEqual(deltaAfter.loans.after, delta.loans.after, '到期后跨版对比仍保留发版当刻依据');
});

test('candidate scaling down releases unconsumed claims but not loans behind a live release', context => {
  const { store } = setup(context);
  const web = actor(store, 'DOWN');
  web.create('DOWN-A', manufacturing(35));
  const claim = loan(web, 'DOWN-A', 'lab', 'advanced', 4, 4);
  web.revise('DOWN-A', manufacturing(25));
  assert.equal(store.loanById(claim.id).status, 'withdrawn');
  assert.equal(store.loanById(claim.id).closeReason, 'scale-down-release');
  const pool = store.loanBoard().pools.find(item =>
    item.type === 'lab' && item.id === 'advanced' && item.term === 4);
  assert.equal(pool.activeHours, 0);
  assert.equal(pool.available, 5, '调低规模后未发版占用的空间重新开放');

  // 已被现行发版占用的回执不因后续草稿调低而自动释放。
  web.create('LIVE-A', manufacturing(35));
  const live = loan(web, 'LIVE-A', 'lab', 'advanced', 4, 4);
  loan(web, 'LIVE-A', 'teacher', 'math', 1, 2);
  web.approve('LIVE-A');
  web.revise('LIVE-A', manufacturing(25));
  assert.equal(store.loanById(live.id).status, 'confirmed');
});

test('any ledger change invalidates prior signatures and blocks publication until re-sign', context => {
  const { store } = setup(context);
  const web = actor(store, 'SIG');
  web.create('SIG-A', manufacturing(20));
  const receipt = loan(web, 'SIG-A', 'lab', 'advanced', 4, 1);
  const fingerprint = store.review('SIG-A').fingerprint;
  web.sign('SIG-A', 'degree', fingerprint);
  web.sign('SIG-A', 'capacity', fingerprint);
  assert.equal(store.review('SIG-A').signatures.every(item => item.valid), true);
  web.execute('SIG-A', 'loan-withdraw', { loanId: receipt.id, note: '' });
  const after = store.review('SIG-A');
  assert.notEqual(after.fingerprint, fingerprint);
  assert.equal(after.signatures.every(item => item.valid), false);
  rejects(() => web.publish('SIG-A'), 'SIGNATURE_REQUIRED');
});

test('receipts honor validity windows and replay the original command', context => {
  let now = new Date('2026-12-11T00:00:00Z');
  const store = new Store(':memory:', () => now);
  context.after(() => store.close());
  const web = actor(store, 'TIME');
  web.create('TIME-A', manufacturing(20));
  const issued = web.execute('TIME-A', 'loan-issue', {
    type: 'lab', pool: 'advanced', term: 4, hours: 1, note: '', validUntil: '2026-12-31'
  });
  web.execute('TIME-A', 'loan-confirm', { loanId: issued.loan.id, note: '' });
  assert.equal(store.loanBoard().loans[0].active, true);
  now = new Date('2027-01-02T00:00:00Z');
  const board = store.loanBoard();
  assert.equal(board.loans[0].active, false);
  const pool = board.pools.find(item => item.type === 'lab' && item.id === 'advanced' && item.term === 4);
  assert.equal(pool.activeHours, 0);
  assert.equal(isLoanActive(store.loanById(issued.loan.id), now.getTime()), false);

  const replay = store.execute({
    id: 'TIME-A', request: 'TIME-REPLAY-1', version: 1, action: 'loan-issue',
    data: { type: 'lab', pool: 'advanced', term: 4, hours: 1, note: '', validUntil: '2026-12-31' }
  });
  // 新请求号产生新回执；同一请求号重放返回原结果。
  assert.equal(replay.replayed, false);
  const original = store.execute({
    id: 'TIME-A', request: 'TIME-REPLAY-1', version: 1, action: 'loan-issue',
    data: { type: 'lab', pool: 'advanced', term: 4, hours: 1, note: '', validUntil: '2026-12-31' }
  });
  assert.equal(original.replayed, true);
  assert.equal(original.loan.id, replay.loan.id);
});

test('loan commands appear in the candidate activity trail and enforce state/target guards', context => {
  const { store } = setup(context);
  const web = actor(store, 'ACT');
  web.create('ACT-A', manufacturing(20));
  const issued = web.execute('ACT-A', 'loan-issue', {
    type: 'teacher', pool: 'design', term: 5, hours: 3, note: '', validUntil: '2027-06-30'
  });
  web.execute('ACT-A', 'loan-confirm', { loanId: issued.loan.id, note: '' });
  const activity = store.activity('ACT-A');
  assert.deepEqual(activity.events.map(event => event.action), ['loan-confirm', 'loan-issue', 'create']);
  assert.ok(activity.events.every(event => event.version >= 1));

  rejects(() => web.execute('ACT-A', 'loan-confirm', { loanId: issued.loan.id, note: '' }), 'LOAN_STATE');
  web.create('ACT-B', manufacturing(20));
  rejects(() => web.execute('ACT-B', 'loan-withdraw', { loanId: issued.loan.id, note: '' }), 'LOAN_TARGET');
  rejects(() => web.execute('ACT-A', 'loan-expire', { loanId: 'LOAN-999', note: '' }), 'NOT_FOUND');
});

test('directory payload stays bounded after adding the ledger domain', context => {
  const { store } = setup(context);
  seed(store, 47);
  const body = JSON.stringify(store.candidates({}));
  assert.ok(Buffer.byteLength(body) < 1900, ' /api/plans body was ' + Buffer.byteLength(body));
  const board = store.loanBoard();
  assert.equal(board.plans.length, 48);
  assert.equal(board.pools.length, 36);
});

async function httpService(context) {
  const dist = await mkdtemp(join(tmpdir(), 'curriculum-loans-'));
  const store = new Store(':memory:', clock);
  seed(store, 5);
  const server = application(store, dist);
  context.after(async () => {
    if (server.listening) {
      const closed = once(server, 'close');
      server.close();
      await closed;
    }
    store.close();
    await rm(dist, { recursive: true, force: true });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  return { store, origin };
}

test('HTTP exposes the loan board and accepts idempotent loan commands', async context => {
  const { origin } = await httpService(context);
  const boardResponse = await fetch(origin + '/api/loans');
  assert.equal(boardResponse.status, 200);
  const board = await boardResponse.json();
  assert.equal(board.pools.length, 36);
  assert.ok(Array.isArray(board.loans));
  assert.ok(board.plans.some(plan => plan.id === 'PILOT-01'));

  const post = value => fetch(origin + '/api/actions', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value)
  });
  const command = {
    id: 'PILOT-01', request: 'HTTP-LOAN-1', version: 2, action: 'loan-issue',
    data: { type: 'lab', pool: 'advanced', term: 4, hours: 4, note: 'HTTP 签发', validUntil: '2027-12-31' }
  };
  const created = await (await post(command)).json();
  assert.equal(created.replayed, false);
  assert.equal(created.loan.status, 'issued');
  assert.equal(created.loan.id, 'LOAN-001');
  const replay = await (await post(command)).json();
  assert.equal(replay.replayed, true);
  assert.equal(replay.loan.id, 'LOAN-001');

  const confirm = {
    id: 'PILOT-01', request: 'HTTP-LOAN-2', version: 2, action: 'loan-confirm',
    data: { loanId: 'LOAN-001', note: '' }
  };
  const confirmed = await (await post(confirm)).json();
  assert.equal(confirmed.loan.status, 'confirmed');
  const refreshed = await (await fetch(origin + '/api/loans')).json();
  const row = refreshed.pools.find(pool => pool.type === 'lab' && pool.id === 'advanced' && pool.term === 4);
  assert.equal(row.activeHours, 4);
  assert.equal(row.available, 1);
});
