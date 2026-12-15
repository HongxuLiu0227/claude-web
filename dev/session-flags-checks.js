'use strict';

// 复用 cdp-send-guard 的隔离项目和真实服务，在安装后续用例的 fetch 打点之前刷新一次页面。
module.exports = async function sessionFlagsChecks({ evaluate, waitFor, check, click, send_, base, token }) {
  const state = 'window.__cw.useStore.getState()';
  const ids = (section = 'aside') =>
    `Array.from(document.querySelectorAll('${section} [data-session-id]'), el => el.dataset.sessionId).join(',')`;
  const pinned = ids('section[data-pinned]');
  const press = async (selector) => {
    const expr = `document.querySelector('${selector}')`;
    await waitFor(`(() => {
      const el = ${expr};
      if (!el || el.disabled) return false;
      const r = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
    })()`, '侧栏可点击 ' + selector);
    await click(expr);
  };
  const action = async (id, title) => {
    await press(`aside [data-session-id="${id}"] button[title="会话操作"]`);
    await press(`[role="menuitem"][title="${title}"]`);
    await waitFor("!document.querySelector('[role=menu]')", '关闭会话菜单');
  };
  const filter = async (title) => {
    const selector = `aside button[title="${title}"]`;
    await press(selector);
    await waitFor(`document.querySelector('${selector}').getAttribute('aria-pressed') === 'true'`, title);
  };
  const search = (text) => evaluate(`(() => {
    const input = document.querySelector('aside input[placeholder="搜索会话…"]');
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, ${JSON.stringify(text)});
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);

  await waitFor(`${state}.sessions.length === 2`, '两条初始会话');
  await evaluate("document.querySelector('textarea').focus()");
  await send_('Input.insertText', { text: '保留这份草稿' });
  await action('guard-a', '置顶会话');
  await waitFor(`${pinned} === 'guard-a'`, 'A 出现在置顶分组');
  check('置顶会话排在项目之前且不重复', await evaluate(`${ids()} === 'guard-a,guard-b'`));
  await action('guard-a', '收藏会话');
  await waitFor(`${state}.sessions.find(s => s.id === 'guard-a')?.favorite`, 'A 已收藏');
  await filter('只看收藏');
  check('置顶和收藏可以同时生效', await evaluate(`${ids()} === 'guard-a' && ${pinned} === 'guard-a'`));
  await search('guard-b');
  await waitFor(`${ids()} === ''`, '只看收藏时搜索未收藏的 B 无结果');
  await filter('全部会话');
  check('搜索与收藏筛选叠加，切回全部保留搜索条件', await evaluate(`${ids()} === 'guard-b'`));
  await search('');
  await waitFor(`${ids()} === 'guard-a,guard-b'`, '清空搜索恢复列表');
  check('菜单操作不打开会话或覆盖原稿', await evaluate(`!${state}.chatId && document.querySelector('textarea').value === '保留这份草稿'`));

  // 刷新时旧页面的执行环境会被销毁，等新页面加载完列表和全局 WebSocket。
  await send_('Page.reload');
  await waitFor(() => evaluate(`performance.getEntriesByType('navigation')[0]?.type === 'reload'
    && window.__cw?.useStore.getState().boot && ${state}.sessions.length === 2
    && window.__listSocket?.readyState === WebSocket.OPEN`).catch(() => false), '刷新后重新连上服务');
  await filter('只看收藏');
  check('刷新后仍保留原置顶与收藏', await evaluate(`${pinned} === 'guard-a' && ${ids()} === 'guard-a'`));
  await filter('全部会话');

  // 第二个客户端直接改 B，当前页面只能通过列表通知获知变化。
  const recordKey = await evaluate(`${state}.sessions.find(s => s.id === 'guard-b').recordKey`);
  const response = await fetch(base + '/api/session/flags', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + token },
    body: JSON.stringify({ id: 'guard-b', recordKey, pinned: true }),
  });
  if (!response.ok) throw new Error('另一个客户端置顶 B 失败：HTTP ' + response.status);
  await waitFor(`${pinned} === 'guard-b,guard-a'`, '同步其他客户端的置顶，最近置顶的 B 在前');
  await filter('只看收藏');
  check('跨端置顶自动同步，单独置顶不会自动收藏', await evaluate(`${ids()} === 'guard-a'`));
  await action('guard-a', '取消置顶');
  await waitFor(`${pinned} === ''`, '取消 A 置顶');
  check('取消置顶仍保留收藏', await evaluate(`${ids()} === 'guard-a'`));
  await action('guard-a', '取消收藏');
  await waitFor(`${ids()} === ''`, '取消收藏移出筛选结果');
  await filter('全部会话');
  await action('guard-b', '取消置顶');
  await waitFor(`${pinned} === '' && ${state}.sessions.every(s => !s.favorite && !s.pinnedAt)`, '清理临时标记');
  check('恢复全部列表，两个会话各出现一次', await evaluate(`${ids()}.split(',').sort().join(',') === 'guard-a,guard-b'`));
};
