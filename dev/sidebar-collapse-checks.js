// cdp-render-guard 共用的会话列表，两个项目显示同一个末级文件夹名。
'use strict';
const assert = require('node:assert/strict');

const cwd = '/work/示例';
const other = '/archive/示例';
exports.sessions = [
  { id: 'current', cwd, title: '保留笔记', favorite: true },
  { id: 'waiting', cwd, title: '等待决定', pendingApproval: true },
  { id: 'pinned', cwd, title: '置顶笔记', pinnedAt: Date.now() },
  { id: 'other', cwd: other, title: '另一项目', activeStatus: 'running' },
].map(s => ({ ...s, recordKey: s.id, mtime: Date.now(), msgs: 1 }));

exports.check = async ({ cdp, evaluate, waitFor }) => {
  const find = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const project = find(`button[data-project-toggle="${cwd}"]`);
  const second = find(`button[data-project-toggle="${other}"]`);
  const click = el => evaluate(`${el}.click()`);
  const wait = (expr, label) => waitFor(() => evaluate(expr), label);
  const rows = () => evaluate("[...document.querySelectorAll('aside [data-session-id]')].map(el => el.dataset.sessionId)");
  const collapsed = `${project}?.getAttribute('aria-expanded') === 'false'`;
  const expanded = `${project}?.getAttribute('aria-expanded') === 'true'`;
  const draft = `window.__cw.useStore.getState().chatId === 's:current'
    && document.querySelector('main textarea').value === '保留草稿'`;
  const setup = () => evaluate(`window.__cw.useStore.setState({
    sessions: ${JSON.stringify(exports.sessions)}, chatId: 's:current', sessionId: 'current',
    cwd: ${JSON.stringify(cwd)}, drafts: { 's:current': '保留草稿' }
  })`);
  await setup();
  await wait(`${expanded} && ${draft}`, '项目默认展开');
  assert(await evaluate(`${project}.innerText.includes('work / 示例') && ${second}.innerText.includes('archive / 示例')`),
    '同名项目在按钮上显示上一级目录');
  assert.deepEqual(await rows(), ['pinned', 'current', 'waiting', 'other']);
  assert(!await evaluate("!!document.querySelector('[data-pinned] [data-project-toggle]')"));
  await click(project);
  await wait(collapsed, '折叠当前项目');
  assert.deepEqual(await rows(), ['pinned', 'other'], '只收起这一完整路径的会话，保留置顶和同名项目');
  assert(await evaluate(`${project}.innerText.includes('待审批') && ${draft}`));
  await click(second);
  await wait(`${second}?.getAttribute('aria-expanded') === 'false'`, '独立折叠另一项目');
  assert(await evaluate(`!!${second}.querySelector('.run-dot') || /生成中|运行中/.test(${second}.innerText)`));
  await evaluate(`${second}.focus()`);
  const enter = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...enter });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...enter });
  await wait(`${second}?.getAttribute('aria-expanded') === 'true' && ${collapsed}`, '键盘只展开聚焦项目');
  console.log('✅ 同名项目独立折叠，置顶、待审批、运行提示和当前草稿保留，键盘可展开');

  await evaluate(`${find('aside input[aria-label="搜索会话"]')}.focus()`);
  await cdp('Input.insertText', { text: '保留笔记' });
  await wait("!!document.querySelector('aside [data-session-id=current]')", '搜索显示已折叠项目中的匹配项');
  assert.deepEqual(await rows(), ['current']);
  await click(find('button[aria-label="清空搜索"]'));
  await wait(collapsed, '清空搜索还原折叠');
  await click(find('button[title="只看收藏"]'));
  await wait("!!document.querySelector('aside [data-session-id=current]')", '收藏显示已折叠项目中的匹配项');
  assert.deepEqual(await rows(), ['current']);
  await click(project);
  await wait(collapsed, '收藏页也可以折叠');
  await click(project);
  await wait(expanded, '收藏页展开不改全部列表的偏好');
  await click(find('button[title="全部会话"]'));
  await wait(collapsed, '切回全部还原折叠');
  assert.deepEqual(await rows(), ['pinned', 'other']);
  assert(await evaluate(draft));
  console.log('✅ 搜索和收藏临时展示匹配会话，退出筛选还原折叠');

  const previous = await evaluate("localStorage.removeItem('cw.current'); performance.timeOrigin");
  await cdp('Page.reload');
  await waitFor(() => evaluate(`performance.timeOrigin !== ${previous} && ${collapsed}
    && ${second}?.getAttribute('aria-expanded') === 'true'`).catch(() => false), '刷新后按完整路径还原折叠');

  // 下方的项目也足够长，折叠后浏览器不会因为到达列表末尾而自动回到上方。
  await click(project);
  await evaluate(`window.__cw.useStore.setState(({ sessions }) => ({
    sessions: sessions.concat(...[sessions[0], sessions[3]].map(s => Array.from({ length: 40 }, (_, i) => ({
      ...s, id: s.id + '-' + i, recordKey: s.id + '-' + i
    }))))
  }))`);
  const middle = find('aside [data-session-id="current-16"]');
  await wait(`!!${middle}`, '长会话列表已展开');
  await evaluate(`${middle}.scrollIntoView({ block: 'start' })`);
  const hit = `(() => {
    const el = ${project}, r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    return el.contains(document.elementFromPoint(x, y)) && { x, y };
  })()`;
  await wait(`${project}.closest('section').getBoundingClientRect().top < 0 && ${hit}`, '滚动到组中部，标题吸顶');
  const mouse = await evaluate(hit);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp('Input.dispatchMouseEvent', { type, ...mouse, button: 'left', clickCount: 1 });
  }
  await wait(`${collapsed} && ${hit}`, '收起长列表后项目标题仍可见可点');
  await setup();
  await wait(`${collapsed} && ${draft}`, '会话列表更新不改变折叠');
  console.log('✅ 刷新后保留项目折叠，点击吸顶标题收起长列表后仍可见');

  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  await wait("!document.querySelector('aside')", '切换到手机布局');
  const open = async () => {
    await click(find('button[title="会话列表"]'));
    await wait(`!!${project} && !document.querySelector('aside').getAnimations().some(a => a.playState === 'running')`, '打开手机侧栏');
  };
  const close = async () => {
    await click(find('aside button[title="关闭"]'));
    await wait("!document.querySelector('aside')", '关闭手机侧栏');
  };
  await open();
  assert(await evaluate(collapsed));
  await close();
  await open();
  assert.deepEqual(await rows(), ['pinned', 'other']);
  const point = await evaluate(hit);
  assert(point, '手机项目按钮可以触摸');
  await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
  await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await wait(expanded, '触摸展开后保留手机抽屉');
  assert.deepEqual(await rows(), ['pinned', 'current', 'waiting', 'other']);
  await close();
  assert(await evaluate(draft));
  console.log('✅ 切换到手机布局和重开抽屉均保留折叠，触摸展开不会切换会话或清空草稿');
};
