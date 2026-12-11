import assert from 'node:assert/strict';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { application } from '../server/http.js';
import { Store } from '../editions/store.js';
import { seed } from '../editions/demo.js';
import { build } from './build.js';
import { browserProcess, handset, sample } from './device.js';

async function openTab(page, title) {
  await page.getByRole('button', { name: title, exact: true }).click();
  await page.getByRole('heading', { name: title, exact: true }).first().waitFor();
}

async function sign(page, section) {
  const label = section + '意见';
  await page.getByLabel(label).fill('已核对当前依据');
  await page.getByRole('button', { name: '签署' + section }).click();
  await page.getByText('已保存', { exact: true }).waitFor();
}

async function checkViewport(page, stage, profile) {
  const width = await page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth
  }));
  assert.ok(width.scrollWidth <= width.innerWidth,
    stage + ' 页面横向溢出：scrollWidth=' + width.scrollWidth + ' innerWidth=' + width.innerWidth);
  const cls = profile?.cls ?? 0;
  assert.ok(cls <= 0.05, stage + ' 累计布局偏移 ' + cls + ' 超过 0.05');
}

async function issueReceipt(page, spec) {
  const form = page.locator('form.loan-form');
  await form.getByLabel('资源类别').selectOption(spec.kind);
  await form.getByLabel('资源池（保底红线内可借）').selectOption(spec.pool);
  await form.getByLabel('发生学期').selectOption(String(spec.term));
  await form.getByLabel('目标候选方案（额度严格限定受益）').selectOption(spec.plan);
  await form.getByLabel('借用整数小时').fill(String(spec.hours));
  await form.getByLabel('有效期至').fill(spec.until);
  await form.getByRole('button', { name: '签发借用回执' }).click();
  await page.getByText('回执已签发，待资源归口确认', { exact: true }).waitFor();
}

function receiptCard(page, id) {
  return page.locator('.loan-card', { hasText: id }).first();
}

async function confirmReceipt(page, id) {
  await receiptCard(page, id).getByRole('button', { name: '确认', exact: true }).click();
  await receiptCard(page, id).getByText('已确认').first().waitFor();
}

async function expireReceipt(page, id) {
  await receiptCard(page, id).getByRole('button', { name: '标记到期', exact: true }).click();
  await receiptCard(page, id).getByText('已到期').first().waitFor();
}

async function openLedger(page) {
  await page.getByRole('button', { name: '借用台账', exact: true }).click();
  await page.getByRole('heading', { name: '定向借用回执台账', exact: true }).waitFor();
  await page.getByText(/各池可借余额/).waitFor();
}

async function loanScenario(browser, mode) {
  const store = new Store(':memory:', () => new Date('2026-12-11T00:00:00Z'));
  seed(store, 47);
  const server = application(store, resolve('dist'));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const { page, context } = await handset(browser, origin);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const profile = [];
  try {
    await page.goto(origin + '/' + mode + '/');
    await page.getByRole('button', { name: /^PILOT-01/ }).waitFor();
    const ready = await sample(page, 'directory-ready');
    profile.push(ready);
    assert.equal(ready.scripts.requests, 1);
    assert.equal(ready.data.requests, 1);
    assert.ok(ready.data.body < 1900);
    await checkViewport(page, 'directory-ready', ready);

    // 先把 PILOT-01 扩到 35 人，制造综合实验室 t4 -4 与数理教学部 t1 -2 两个临界缺口。
    await page.getByRole('button', { name: /^PILOT-01/ }).click();
    await page.getByRole('heading', { name: /PILOT-01 · 智能制造/ }).waitFor();
    await openTab(page, '培养安排');
    await page.getByText('基础覆盖 14 学分', { exact: false }).waitFor();
    await page.getByText('修改候选方案').click();
    await page.getByLabel('招生人数', { exact: true }).fill('35');
    await page.getByRole('button', { name: '保存候选' }).click();
    await page.getByText('当前候选 v3 · 35 人').waitFor();
    await openTab(page, '资源占用');
    await page.getByLabel('核对学期').selectOption('4');
    await page.getByText(/综合实验室 .*剩余 -4h/).waitFor();
    await page.getByLabel('核对学期').selectOption('1');
    await page.getByText(/数理教学部 .*剩余 -2h/).waitFor();

    // 资源归口老师打开手机端借用台账，为两个池分别签发定向回执。
    await openLedger(page);
    let stage = await sample(page, 'ledger-ready');
    profile.push(stage);
    assert.ok(stage.resources.some(item => item.path === '/api/loans'));
    await checkViewport(page, 'ledger-ready', stage);

    await issueReceipt(page, { kind: 'lab', pool: 'advanced', term: 4, plan: 'PILOT-01', hours: 4, until: '2027-12-31' });
    await page.getByLabel('核对学期').selectOption('4');
    await confirmReceipt(page, 'LOAN-001');

    await page.getByLabel('核对学期').selectOption('1');
    await issueReceipt(page, { kind: 'teacher', pool: 'math', term: 1, plan: 'PILOT-01', hours: 2, until: '2027-12-31' });
    await confirmReceipt(page, 'LOAN-002');

    await page.getByLabel('核对学期').selectOption('4');
    await page.getByText(/有效借用 4h · 待确认签发 0h · 当前可借余额 1h/).waitFor();
    stage = await sample(page, 'receipts-confirmed');
    profile.push(stage);
    await checkViewport(page, 'receipts-confirmed', stage);

    // 候选试算：两份回执各自只冲抵本方案在对应池学期的缺口。
    await page.getByRole('button', { name: /^PILOT-01/ }).click();
    await page.getByRole('heading', { name: /PILOT-01 · 智能制造/ }).waitFor();
    await openTab(page, '资源占用');
    await page.getByLabel('核对学期').selectOption('4');
    await page.getByText(/综合实验室 .*剩余 -4h/).click();
    await page.getByText('定向借用冲抵 4h（回执 LOAN-001 4h，仅限本方案）· 冲抵后剩余 0h').waitFor();
    await page.getByLabel('核对学期').selectOption('1');
    await page.getByText(/数理教学部 .*剩余 -2h/).click();
    await page.getByText('定向借用冲抵 2h（回执 LOAN-002 2h，仅限本方案）· 冲抵后剩余 0h').waitFor();
    stage = await sample(page, 'allocation-loan');
    profile.push(stage);
    await checkViewport(page, 'allocation-loan', stage);

    // 两项审阅在新的依据指纹下重新签署并发版。
    await openTab(page, '签署发布');
    await sign(page, '培养审阅');
    await openTab(page, '签署发布');
    await sign(page, '资源审阅');
    await openTab(page, '签署发布');
    await page.getByLabel('发布说明').fill('凭双池定向保留时数回执扩招至35人');
    await page.getByRole('button', { name: '发布版本' }).click();
    await page.getByText('已发布版本 2', { exact: true }).waitFor();
    stage = await sample(page, 'published-with-loans');
    profile.push(stage);
    await checkViewport(page, 'published', stage);

    // 历史核对：比较 1→2 与版本 2 详情都保留发版当刻的借用依据。
    await openTab(page, '发布历史');
    await page.getByRole('button', { name: '比较版本' }).click();
    await page.getByRole('heading', { name: '比较版本 1 → 2' }).waitFor();
    await page.getByText('招生 20 → 35 人', { exact: true }).waitFor();
    await page.getByText(/对照版：借用依据（发版当刻冻结）：LOAN-001/).waitFor();
    await page.getByRole('button', { name: '版本 2', exact: true }).click();
    await page.getByRole('heading', { name: /版本 2 · 智能制造试点/ }).waitFor();
    await page.getByText('招生 35 人', { exact: true }).waitFor();
    await page.getByText(/借用依据（发版当刻冻结）：LOAN-002/).waitFor();
    stage = await sample(page, 'history-loan-basis');
    profile.push(stage);
    await checkViewport(page, 'history', stage);

    // 生效供给如实呈现扣减、余量与回执来源；池明细可追到回执。
    await openTab(page, '生效供给');
    await page.getByLabel('资源类别').selectOption('lab');
    await page.getByLabel('学期').selectOption('4');
    await page.getByText('· 已用 24h · 保留 10h · 余量 -4h', { exact: false }).waitFor();
    await page.getByText(/生效借用扣减保留 4h（LOAN-001→PILOT-01）/).waitFor();
    await page.getByText(/LOAN-001 · 定向 PILOT-01 · 扣减保留 4h/).waitFor();
    await page.getByRole('button', { name: '综合实验室', exact: true }).click();
    await page.getByText(/智能制造实验 · 3 个班 · 24h · PILOT-01 35 人/).waitFor();
    await page.getByText(/生效借用回执来源/).waitFor();
    stage = await sample(page, 'supply-loan-attribution');
    profile.push(stage);
    await checkViewport(page, 'supply-loan', stage);

    await page.getByLabel('资源类别').selectOption('teacher');
    await page.getByLabel('学期').selectOption('1');
    await page.getByText('· 已用 26h · 保留 20h · 余量 -2h', { exact: false }).waitFor();
    await page.getByText(/生效借用扣减保留 2h（LOAN-002→PILOT-01）/).waitFor();

    // 回执到期归还：现行供给立刻按归还后的保留量重算并直接暴露存量缺口。
    await openLedger(page);
    await page.getByLabel('核对学期').selectOption('4');
    await expireReceipt(page, 'LOAN-001');
    stage = await sample(page, 'ledger-expired');
    profile.push(stage);
    await checkViewport(page, 'ledger-expired', stage);

    await openTab(page, '生效供给');
    await page.getByLabel('资源类别').selectOption('lab');
    await page.getByLabel('学期').selectOption('4');
    await page.getByText('存量缺口：常规容量已超额 4h，且当前无有效回执冲抵', { exact: false }).waitFor();
    stage = await sample(page, 'supply-after-return');
    profile.push(stage);
    await checkViewport(page, 'supply-returned', stage);

    // 旧版快照与历史依据不因到期改写：重新选中方案以恢复历史页签。
    await page.getByRole('button', { name: /^PILOT-01/ }).click();
    await page.getByRole('heading', { name: /PILOT-01 · 智能制造/ }).waitFor();
    await openTab(page, '发布历史');
    await page.getByRole('button', { name: '版本 2', exact: true }).click();
    await page.getByText(/借用依据（发版当刻冻结）：LOAN-001/).waitFor();
    stage = await sample(page, 'history-frozen-after-expiry');
    profile.push(stage);
    await checkViewport(page, 'history-frozen', stage);

    assert.deepEqual(errors, []);
    return {
      profile,
      board: store.loanBoard(),
      history: store.history('PILOT-01'),
      difference: store.difference('PILOT-01', 1, 2),
      frozen: store.edition('PILOT-01', 2)
    };
  } finally {
    await context.close();
    const closed = once(server, 'close');
    server.close();
    await closed;
    store.close();
  }
}

await build();
const browser = await browserProcess();
try {
  const modes = process.env.LOANS_MODE ? [process.env.LOANS_MODE] : ['split', 'single'];
  const results = {};
  for (const mode of modes) results[mode] = await loanScenario(browser, mode);
  const split = results.split ?? results[modes[0]];
  const single = results.single ?? results[modes[modes.length - 1]];
  if (modes.includes('split')) {
    assert.ok(split.profile[0].scripts.body <= 9500,
      'split 进门脚本解码 ' + split.profile[0].scripts.body + ' 超过 9500');
  }
  if (modes.length === 2) {
    assert.ok(split.profile[0].scripts.body * 1.45 < single.profile[0].scripts.body,
      'single 脚本体量未超过 split 的 1.45 倍');
    assert.ok(split.profile[0].data.body < 1900, '/api/plans 报文 ' + split.profile[0].data.body + ' 超过 1900');
    assert.deepEqual(split.board.loans, single.board.loans, '两侧台账冻结数据不一致');
    assert.deepEqual(split.board.pools, single.board.pools, '两侧池余额不一致');
    assert.deepEqual(split.history, single.history, '两侧发布历史不一致');
    assert.deepEqual(split.difference, single.difference, '两侧跨版对比不一致');
    assert.deepEqual(split.frozen, single.frozen, '两侧发版冻结快照不一致');
  }
  const maxCls = Math.max(...Object.values(results).flatMap(result => result.profile.map(item => item.cls)));
  console.log(JSON.stringify({
    chromium: browser.version(),
    loanOutcomesParity: modes.length === 2,
    modes,
    maxCls,
    entryBytes: { split: results.split?.profile[0].scripts.body, single: results.single?.profile[0].scripts.body,
      plans: split.profile[0].data.body },
    stages: Object.fromEntries(Object.entries(results).map(([mode, result]) => [mode,
      result.profile.map(item => ({ stage: item.stage, scripts: item.scripts.body, cls: item.cls }))])),
    loans: split.board.loans.map(loan => [loan.id, loan.status, loan.planId, loan.hours])
  }, null, 2));
} finally {
  await browser.close();
}
