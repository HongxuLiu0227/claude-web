// 复用 cdp-perm 的本机与远程临时站点。目录和 mock 进程都留在这次用例的临时目录内。
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const find = selector => `document.querySelector(${JSON.stringify(selector)})`;
const button = label => `[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === '${label}')`;
const cwd = 'input[placeholder="/path/to/project"]';
const picker = find('[data-folder-picker]');
const browse = find('[data-browse-folder]');
const folder = name => find(`[data-folder-name="${name}"]`);
const group = '学习 资料';
const project = '远程 项目';

exports.createRoots = tmp => {
  const roots = ['项目列表', '其他目录'].map(name => path.join(fs.realpathSync(tmp), name));
  fs.mkdirSync(roots[1]);
  for (const name of [project, '作业', '这是一段用于检查窄屏布局的长目录名'.repeat(3), '.hidden']) {
    fs.mkdirSync(path.join(roots[0], group, name), { recursive: true });
  }
  fs.writeFileSync(path.join(roots[0], group, '笔记.txt'), '');
  return roots;
};

exports.checkLocal = async ({ picked, evaluate, click, waitFor }) => {
  // 只替换系统文件选择器的响应，避免在开发机和 CI 上打开真实系统窗口。
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = (url, options) => {
      if (url !== '/api/pick-folder') return original(url, options);
      window.fetch = original;
      return Promise.resolve(Response.json({ path: options?.method === 'POST' ? ${JSON.stringify(picked)} : null }));
    };
  })()`);
  await click(browse);
  await waitFor(`${find(cwd)}?.value === ${JSON.stringify(picked)} && !${picker}`, '本机选择结果回填');
  console.log('✅ 本机浏览仍使用系统选择器接口');
};

exports.checkRemote = async ({ roots, send, evaluate, click, typeIn, waitFor, frames }) => {
  const state = 'window.__cw.useStore.getState()';
  const dialog = find('[role=dialog]');
  const draft = '审批命令';
  const target = path.join(roots[0], group, project);
  const choose = button('选择当前目录');
  const ready = `${choose}?.disabled === false`;
  const open = async () => {
    await click(browse);
    await waitFor(`document.querySelectorAll('[data-folder-root]').length === 2`, '显示两个指定根目录');
    for (const root of roots) assert(await evaluate(`${picker}.textContent.includes(${JSON.stringify(root)})`), '显示完整根路径');
    await click(`[...document.querySelectorAll('[data-folder-root]')].find(b => b.textContent.includes(${JSON.stringify(roots[0])}))`);
    await waitFor(`!!${folder(group)}`, '根目录下的子目录');
    await click(folder(group));
    await waitFor(`!!${folder(project)} && !!${folder('作业')} && ${ready}`, '进入中文子目录');
  };

  // 从上一组用例返回欢迎页，先写草稿再新建对话。
  const previous = await evaluate("localStorage.removeItem('cw.current'); performance.timeOrigin");
  await send('Page.reload');
  await waitFor(() => evaluate(`performance.timeOrigin !== ${previous} && ${state}.boot?.remoteFolders
    && !${state}.chatId && !!document.querySelector('aside')`).catch(() => false), '远程欢迎页');
  await typeIn('main textarea', draft);
  await click(find('aside button[title="新建对话"]'));
  await waitFor(`!!${browse} && !${dialog}.getAnimations().some(a => a.playState === 'running')`, '新建对话弹窗');
  await typeIn(cwd, '/手动输入的目录');
  await open();
  assert.equal(await evaluate("document.querySelectorAll('[data-folder-name]').length"), 3, '仅显示可浏览的目录');
  await typeIn('input[aria-label="筛选当前目录"]', '远程');
  await waitFor(`!!${folder(project)} && !${folder('作业')}`, '按中文筛选当前目录');
  await click(find('button[aria-label="返回上一级"]'));
  await waitFor(`!!${folder(group)}`, '返回上一级后清除筛选');
  await click(button('取消'));
  await waitFor(`!${picker} && ${find(cwd)}?.value === '/手动输入的目录'`, '取消后手动路径不变');
  console.log('✅ 远程可切入中文目录、筛选和返回，取消保留手动路径');

  await open();
  await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  // 窄屏侧栏会先卸载，等 visualViewport 事件把弹窗移到新屏幕中线后再取触点。
  await waitFor(`!document.querySelector('aside') && matchMedia('(pointer: coarse)').matches
    && Math.abs(${dialog}.getBoundingClientRect().top + ${dialog}.offsetHeight / 2 - innerHeight / 2) < 1`, '目录选择器手机布局');
  const tap = async expr => {
    const point = await evaluate(`(() => {
      const el = ${expr};
      const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
      return r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight
        && el.contains(document.elementFromPoint(x, y)) && { x, y };
    })()`);
    assert(point, '375px 下按钮应完整可见、可点击 ' + expr);
    await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  assert(await evaluate(`${dialog}.scrollWidth <= ${dialog}.clientWidth + 1`), '长路径不应撑破手机弹窗');
  await tap(folder(project));
  await waitFor(`${find('[data-folder-path]')}?.textContent.includes(${JSON.stringify(target)}) && ${ready}`, '进入空目录');
  // 列出后目录被移走，选择时必须再次确认，且允许在原弹窗恢复。
  fs.renameSync(target, target + '-临时移走');
  await tap(choose);
  await waitFor(`!!${find('[data-folder-picker] [role=alert]')} && !${state}.chatId`, '路径失效后留在选择器');
  fs.renameSync(target + '-临时移走', target);
  await tap(button('重试'));
  await waitFor(`${find(cwd)}?.value === ${JSON.stringify(target)} && !${picker}`, '重试后回填已确认的路径');
  assert(!await evaluate(`${state}.chatId`), '回填时不能直接新建对话');
  await tap(button('开始'));
  await waitFor(`!!${state}.chatId && !${dialog} && ${state}.cwd === ${JSON.stringify(target)}`, '在选中目录新建对话');
  assert.equal(await evaluate(`${find('main textarea')}.value`), draft, '保留欢迎页草稿');
  assert.equal(await evaluate(`${state}.mode`), 'manual', '仍默认人工审批');
  const before = frames.length;
  await click(find('button[title="发送"]'));
  await waitFor(`!!${find('[data-approval-id]')}`, '实际请求人工审批');
  const init = frames.slice(before).find(m => m.k === 'ev' && m.d.type === 'system' && m.d.subtype === 'init');
  assert.equal(init?.d.cwd, target, 'mock CLI 应运行在实际选择的目录中');
  await click(find('button[title^="停止"]'));
  await waitFor(`${state}.status === 'idle' && !${find('[data-approval-id]')}`, '停止模拟会话');
  console.log('✅ 375px 触屏下目录失效可重试，选择只回填，开始后草稿和人工审批保留，进程工作目录正确');
};
