import { button, chooser, el, labeled, listing } from '../elements.js';

const STATUS_TEXT = { issued: '待确认', confirmed: '已确认', withdrawn: '已撤回', expired: '已到期' };

function loanSourceLine(source) {
  return source.id + ' · 定向 ' + source.planId + ' · 扣减保留 ' + source.hours + 'h'
    + ' · ' + STATUS_TEXT[source.status] + ' · 有效期至 ' + source.validUntil.slice(0, 10);
}

export async function render(context) {
  const pane = el('section', undefined, 'pane');
  const header = el('h2', '生效供给');
  const term = chooser('term', [1, 2, 3, 4, 5, 6].map(item => [item, '第 ' + item + ' 学期']), 1);
  const type = chooser('type', [['all', '全部资源'], ['teacher', '教学'], ['lab', '实验']], 'all');
  const notice = el('p', '', 'muted');
  notice.setAttribute('role', 'status');
  const budgets = el('ul', undefined, 'records');
  const programs = el('div');
  const details = el('div', undefined, 'details');
  let version = 0;
  let selection = 0;

  async function pool(row) {
    const turn = version;
    const chosen = ++selection;
    details.replaceChildren(el('p', '正在加载资源来源', 'muted'));
    const query = new URLSearchParams({ term: term.value, type: row.type, id: row.id });
    try {
      const data = await context.get('/api/portfolio/pool?' + query);
      if (turn !== version || chosen !== selection || !context.active()) return;
      const body = [el('h3', data.budget.title)];
      const loanSources = data.budget.loanSources ?? [];
      body.push(el('p', '初始保留 ' + data.budget.reserved + 'h · 保底红线可借上限 '
        + data.budget.loanCap + 'h · 同池同期有效借用 ' + data.budget.loanUsed + 'h'
        + ' · 可借余额 ' + data.budget.loanAvailable + 'h', 'muted'));
      if (loanSources.length) {
        body.push(el('h4', '生效借用回执来源'));
        body.push(listing(loanSources.map(loanSourceLine)));
      }
      const poolLoans = data.loans ?? [];
      if (poolLoans.length) {
        body.push(el('h4', '该池本期全部回执'));
        body.push(listing(poolLoans.map(loan => loan.id + ' · ' + loan.planId + ' · ' + loan.hours
          + 'h · ' + STATUS_TEXT[loan.status] + (loan.active ? '' : '（已失效）'))));
      }
      body.push(data.offerings.length
        ? listing(data.offerings.map(group => group.title + ' · ' + group.sections
          + ' 个班 · ' + group.hours + 'h · ' + group.entries.map(item => item.program + ' ' + item.entrants + ' 人').join('、')))
        : el('p', '此资源暂无已生效的开课占用', 'muted'));
      details.replaceChildren(...body);
    } catch (error) {
      if (turn === version && chosen === selection && context.active()) {
        details.replaceChildren(el('p', error.message, 'problem'));
      }
    }
  }

  async function read() {
    const turn = ++version;
    notice.textContent = '正在读取供给';
    details.replaceChildren();
    budgets.replaceChildren();
    programs.replaceChildren();
    try {
      const query = new URLSearchParams({ term: term.value, type: type.value });
      const data = await context.get('/api/portfolio?' + query);
      if (turn !== version || !context.active()) return;
      for (const row of data.budgets) {
        const item = el('li');
        const summary = ' · 已用 ' + row.committed + 'h · 保留 ' + row.reserved + 'h · 余量 ' + row.remaining + 'h';
        const span = el('span', summary, row.remaining < 0 ? 'problem' : undefined);
        const line = el('div');
        line.append(button(row.title, () => pool(row)), span);
        item.append(line);
        if (row.loaned > 0) {
          item.append(el('p', '生效借用扣减保留 ' + row.loaned + 'h（'
            + row.loanSources.map(source => source.id + '→' + source.planId).join('、')
            + '）· 扣减后保留余量 ' + row.reserveAfterLoan + 'h · 借用冲抵后余量 '
            + row.remainingWithLoan + 'h', 'loan-note'));
        }
        if (row.remaining < 0 && row.loaned === 0) {
          item.append(el('p', '存量缺口：常规容量已超额 ' + (-row.remaining)
            + 'h，且当前无有效回执冲抵，请在台账处理借用或调整规模。', 'problem'));
        } else if (row.remaining < 0 && row.remainingWithLoan >= 0) {
          item.append(el('p', '缺口 ' + (-row.remaining) + 'h 已由有效定向回执冲抵；回执到期或撤回后将重新暴露。', 'muted'));
        }
        if ((row.loanSources ?? []).length) {
          item.append(listing(row.loanSources.map(loanSourceLine)));
        }
        budgets.append(item);
      }
      programs.append(el('h3', '本学期生效方案'),
        data.portfolio.length ? listing(data.portfolio.map(plan => plan.id + ' · 版本 ' + plan.edition
          + ' · ' + plan.entrants + ' 人 · ' + plan.departments.join('、')))
          : el('p', '本学期暂无生效方案', 'muted'));
      notice.textContent = '第 ' + data.term + ' 学期';
    } catch (error) {
      if (turn === version && context.active()) notice.textContent = error.message;
    }
  }

  term.addEventListener('change', read);
  type.addEventListener('change', read);
  const controls = el('div', undefined, 'actions');
  controls.append(labeled('学期', term), labeled('资源类别', type), button('刷新供给', read));
  pane.append(header, controls, notice, budgets, details, programs);
  await read();
  return pane;
}
