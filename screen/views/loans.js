import { el, button, chooser, labeled, input, get } from '../elements.js';

const STATUS_TEXT = { issued: '待确认', confirmed: '已确认', withdrawn: '已撤回', expired: '已到期' };
const KIND_TEXT = { teacher: '教学部', lab: '实验室' };
const TERMS = [1, 2, 3, 4, 5, 6].map(term => [term, '第 ' + term + ' 学期']);

function requestCode() {
  return 'WEB-' + crypto.randomUUID().replaceAll('-', '').slice(0, 20).toUpperCase();
}

function todayPlusYear() {
  return new Date(Date.now() + 365 * 24 * 3600 * 1000).toISOString().slice(0, 10);
}

function pill(text, className) {
  return el('span', text, 'loan-status ' + className);
}

export async function render(context) {
  const pane = el('section', undefined, 'pane loans-pane');
  const notice = el('p', '正在读取借用台账', 'muted');
  notice.setAttribute('role', 'status');

  const termFilter = chooser('loan-filter-term', TERMS, 4);
  const typeFilter = chooser('loan-filter-type', [['all', '全部资源'], ['teacher', '教学部'], ['lab', '实验室']], 'all');
  const filterBar = el('div', undefined, 'loan-filters');
  filterBar.append(labeled('核对学期', termFilter), labeled('资源类别', typeFilter));

  const balances = el('div', undefined, 'loan-balances');
  const list = el('ul', undefined, 'records loan-list');

  const issueType = chooser('issue-type', [['lab', '实验室资源池'], ['teacher', '教学部资源池']], 'lab');
  const issuePool = chooser('issue-pool', []);
  const issueTerm = chooser('issue-term', TERMS, 4);
  const issuePlan = chooser('issue-plan', []);
  const issueHours = input('issue-hours', 'number', '4');
  issueHours.min = '1';
  issueHours.max = '240';
  const issueUntil = input('issue-until', 'date', todayPlusYear());
  const issueNote = input('issue-note', 'text');
  issueNote.required = false;
  issueNote.maxLength = 160;
  issueNote.placeholder = '可选：缺口与用途说明';
  const issueSubmit = button('签发借用回执');
  issueSubmit.type = 'submit';
  const issueStatus = el('output');
  const issueForm = el('form', undefined, 'loan-form');
  issueForm.append(
    labeled('资源类别', issueType),
    labeled('资源池（保底红线内可借）', issuePool),
    labeled('发生学期', issueTerm),
    labeled('目标候选方案（额度严格限定受益）', issuePlan),
    labeled('借用整数小时', issueHours),
    labeled('有效期至', issueUntil),
    labeled('备注', issueNote),
    issueSubmit, issueStatus
  );

  pane.append(
    el('h2', '定向借用回执台账'),
    el('p', '资源归口部门在池内初始保留时数的一半红线内，向指定候选方案定向签发整数小时借用回执；'
      + '只有已确认且在有效期内的回执，才能冲抵该方案在同池同期的容量缺口。', 'muted'),
    filterBar, notice,
    el('h3', '各池可借余额'), balances,
    el('h3', '签发定向回执'), issueForm,
    el('h3', '回执台账与到期归还'), list
  );

  let board;
  let turn = 0;

  function poolOptions() {
    const kind = issueType.value;
    const previous = issuePool.value;
    issuePool.replaceChildren();
    const seen = new Set();
    for (const pool of board.pools.filter(item => item.type === kind)) {
      if (seen.has(pool.id)) continue;
      seen.add(pool.id);
      const option = el('option', pool.title + ' · 保留 ' + pool.protectedHours + 'h · 红线上限 '
        + pool.cap + 'h · 可借 ' + pool.available + 'h');
      option.value = pool.id;
      issuePool.append(option);
    }
    if (previous && [...issuePool.options].some(option => option.value === previous)) {
      issuePool.value = previous;
    }
  }

  function planOptions() {
    const previous = issuePlan.value;
    issuePlan.replaceChildren();
    for (const plan of board.plans) {
      const option = el('option', plan.id + ' · ' + plan.title + ' · 候选 v' + plan.version
        + (plan.edition ? ' · 已发布 ' + plan.edition + ' 版' : ' · 未发布'));
      option.value = plan.id;
      issuePlan.append(option);
    }
    if (previous && [...issuePlan.options].some(option => option.value === previous)) {
      issuePlan.value = previous;
    }
  }

  function renderBalances() {
    const term = Number(termFilter.value);
    const rows = board.pools.filter(pool => pool.term === term
      && (typeFilter.value === 'all' || pool.type === typeFilter.value));
    balances.replaceChildren(...rows.map(pool => {
      const card = el('div', undefined, 'loan-balance-card');
      const head = el('div', undefined, 'loan-head');
      head.append(el('strong', pool.title), pill(KIND_TEXT[pool.type] + ' · 第 ' + pool.term + ' 学期', 'muted-pill'));
      const fill = button('以此池签发', () => {
        issueType.value = pool.type;
        poolOptions();
        issuePool.value = pool.id;
        issueTerm.value = String(pool.term);
        issueHours.max = String(pool.cap);
        issueHours.value = String(Math.max(1, Math.min(Number(issueHours.value) || 1, pool.available > 0 ? pool.available : pool.cap)));
        issueForm.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
      card.append(head,
        el('p', '初始保留 ' + pool.protectedHours + 'h；保底红线为其一半，单期累计最多外借 ' + pool.cap + ' 整数小时。', 'muted'),
        el('p', '有效借用 ' + pool.activeHours + 'h · 待确认签发 ' + pool.pendingHours
          + 'h · 当前可借余额 ' + pool.available + 'h', pool.available === 0 ? 'problem' : undefined),
        fill);
      return card;
    }));
  }

  function poolTitle(loan) {
    const pool = board.pools.find(item => item.type === loan.type && item.id === loan.pool && item.term === loan.term);
    return pool ? pool.title : loan.pool;
  }

  function renderList() {
    const term = Number(termFilter.value);
    const rows = board.loans.filter(loan => loan.term === term
      && (typeFilter.value === 'all' || loan.type === typeFilter.value));
    list.replaceChildren();
    if (!rows.length) {
      list.append(el('li', el('p', '该学期与类别下暂无借用回执，可在上方签发。', 'muted')));
      return;
    }
    for (const loan of rows) {
      const card = el('li', undefined, 'loan-card');
      const head = el('div', undefined, 'loan-head');
      head.append(el('strong', loan.id), pill(STATUS_TEXT[loan.status] + (loan.active ? '' : '（已失效）'),
        'status-' + loan.status + (loan.active ? '' : ' is-inactive')));
      const target = board.plans.find(plan => plan.id === loan.planId);
      card.append(head,
        el('p', KIND_TEXT[loan.type] + '资源池「' + poolTitle(loan) + '」· 第 ' + loan.term + ' 学期'),
        el('p', '定向受益：' + loan.planId + (target ? ' · ' + target.title : ''), 'loan-target'),
        el('p', '借用 ' + loan.hours + ' 整数小时 · 有效期至 ' + loan.validUntil.slice(0, 10)),
        loan.note ? el('p', '备注：' + loan.note, 'muted') : null,
        el('p', '签发 ' + loan.createdAt
          + (loan.confirmedAt ? ' · 确认 ' + loan.confirmedAt : '')
          + (loan.closedAt ? ' · 关闭 ' + loan.closedAt + (loan.closeReason === 'scale-down-release' ? '（候选调低自动释放）' : '') : ''),
          'muted'));
      const actions = el('div', undefined, 'actions loan-actions');
      const output = el('output');
      if (loan.status === 'issued') {
        actions.append(rowAction('确认', loan, 'loan-confirm', output));
      }
      if (loan.status === 'issued' || loan.status === 'confirmed') {
        actions.append(rowAction('撤回', loan, 'loan-withdraw', output));
      }
      if (loan.status === 'confirmed') {
        actions.append(rowAction('标记到期', loan, 'loan-expire', output));
      }
      card.append(actions, output);
      list.append(card);
    }
  }

  async function refresh() {
    const current = ++turn;
    notice.textContent = '正在读取借用台账';
    try {
      board = await get('/api/loans');
      if (current !== turn || !context.active()) return;
      poolOptions();
      planOptions();
      issueHours.max = String(issuePool.selectedOptions[0]?.value
        ? board.pools.find(pool => pool.type === issueType.value && pool.id === issuePool.value)?.cap ?? 240
        : 240);
      renderBalances();
      renderList();
      notice.textContent = board.redline + '；当前共 ' + board.loans.length + ' 张回执。';
    } catch (error) {
      if (current === turn && context.active()) notice.textContent = error.message;
    }
  }

  function rowAction(labelText, loan, action, output) {
    const control = button(labelText, async () => {
      control.disabled = true;
      output.className = '';
      output.textContent = '正在提交';
      try {
        const plan = board.plans.find(item => item.id === loan.planId);
        await get('/api/actions', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            id: loan.planId,
            request: requestCode(),
            version: plan?.version ?? 0,
            action,
            data: { loanId: loan.id, note: '' }
          })
        });
        output.textContent = '已处理';
        await refresh();
      } catch (error) {
        output.className = 'problem';
        output.textContent = error.message;
        control.disabled = false;
      }
    });
    return control;
  }

  issueType.addEventListener('change', () => { poolOptions(); });
  termFilter.addEventListener('change', () => { renderBalances(); renderList(); });
  typeFilter.addEventListener('change', () => { renderBalances(); renderList(); });

  issueForm.addEventListener('submit', async event => {
    event.preventDefault();
    issueSubmit.disabled = true;
    issueStatus.className = '';
    issueStatus.textContent = '正在签发';
    try {
      const planId = issuePlan.value;
      const plan = board.plans.find(item => item.id === planId);
      const pool = board.pools.find(item => item.type === issueType.value && item.id === issuePool.value && item.term === Number(issueTerm.value));
      await get('/api/actions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          id: planId,
          request: requestCode(),
          version: plan?.version ?? 0,
          action: 'loan-issue',
          data: {
            type: issueType.value,
            pool: issuePool.value,
            term: Number(issueTerm.value),
            hours: Number(issueHours.value),
            note: issueNote.value,
            validUntil: issueUntil.value
          }
        })
      });
      issueStatus.textContent = '回执已签发，待资源归口确认';
      issueNote.value = '';
      if (pool) issueHours.value = String(Math.min(Number(issueHours.value), pool.cap));
      await refresh();
    } catch (error) {
      issueStatus.className = 'problem';
      issueStatus.textContent = error.message;
    } finally {
      issueSubmit.disabled = false;
    }
  });

  await refresh();
  return pane;
}
