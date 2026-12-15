'use strict';

const fs = require('node:fs');
const path = require('node:path');

module.exports = async function exportBrowserChecks({ evaluate, waitFor, check, send_, appendHistory, project, tmp }) {
  const state = 'window.__cw.useStore.getState()';
  const find = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const menu = find('aside [data-session-id="export-note"] button[title="会话操作"]');
  const action = title => find(`[role="menuitem"][title="${title}"]`);
  const preview = find('[role="dialog"] textarea[aria-label="Markdown 预览"]');
  const download = find('[role="dialog"] a[download]');
  const close = find('button[aria-label="关闭导出"]');
  const search = find('aside input[aria-label="搜索会话"]');
  const unchanged = `${state}.sessionId === 'export-source' && document.querySelector('main textarea').value === '另一条会话的草稿'
    && ${search}?.value === '导出示例' && ${state}.favoritesOnly && !!${menu}`;

  // 等抽屉或弹窗动画结束，并确认点击位置没有被另一层遮住。
  let mobile = false;
  const press = async expr => {
    let point;
    await waitFor(async () => {
      point = await evaluate(`(() => {
        const el = ${expr};
        if (!el || el.disabled || el.closest('[role=dialog]')?.getAnimations().some(a => a.playState === 'running')) return;
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (el.contains(document.elementFromPoint(x, y))) return { x, y };
      })()`);
      return point;
    }, '导出操作可点击 ' + expr);
    if (mobile) {
      await send_('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
      await send_('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
    } else {
      for (const type of ['mousePressed', 'mouseReleased']) {
        await send_('Input.dispatchMouseEvent', { type, ...point, button: 'left', clickCount: 1 });
      }
    }
  };

  const dir = path.join(tmp, 'downloads');
  fs.mkdirSync(dir);
  await send_('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dir });
  const code = '```js\nconst 示例 = 42;\n```';
  appendHistory('export-source', 'user', '保留会话');
  const note = [
    { type: 'user', message: { content: [
      { type: 'text', text: '导出示例' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'aGVsbG8=' } },
    ] } },
    { type: 'assistant', message: { content: [
      { type: 'thinking', thinking: '隐藏思考' }, { type: 'text', text: '示范代码\n\n' + code },
    ] } },
  ];
  fs.writeFileSync(path.join(project, 'export-note.jsonl'),
    note.map(row => JSON.stringify({ ...row, sessionId: 'export-note', cwd: project })).join('\n') + '\n');
  await press(find('aside [data-session-id="export-source"] button[title="保留会话"]'));
  await waitFor(`${state}.sessionId === 'export-source'`, '打开待保留的会话');
  await evaluate("document.querySelector('main textarea').focus()");
  await send_('Input.insertText', { text: '另一条会话的草稿' });
  await press(menu);
  await press(action('收藏会话'));
  await waitFor(`${state}.sessions.find(s => s.id === 'export-note')?.favorite`, '导出示例已收藏');
  await press(find('aside button[title="只看收藏"]'));
  await evaluate(`${search}.focus()`);
  await send_('Input.insertText', { text: '导出示例' });
  await waitFor(unchanged, '准备好草稿、搜索与收藏筛选');

  // 仅第一轮模拟失败，点击重试后使用真实接口和浏览器下载。
  await evaluate(`(() => {
    const orig = window.fetch;
    window.fetch = async (...args) => {
      if (new URL(args[0], location.href).pathname !== '/api/session/export') return orig(...args);
      window.fetch = orig;
      return Response.json({ error: '模拟导出失败' }, { status: 503 });
    };
  })()`);
  await press(menu);
  await press(action('导出 Markdown'));
  await waitFor("document.body.innerText.includes('模拟导出失败')", '显示导出失败原因');
  check('导出失败显示原因且无可下载文件', await evaluate(`!${download} && !${preview}`));
  await press("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === '重试')");
  await waitFor(`!!${preview}?.value && !!${download}?.download`, '重试后可预览并下载');
  const { markdown, filename, readOnly } = await evaluate(`({
    markdown: ${preview}.value, filename: ${download}.download, readOnly: ${preview}.readOnly
  })`);
  check('只读预览包含选中会话的中文、代码块和图片占位，未自动下载',
    readOnly && markdown.includes('# 导出示例') && markdown.includes('## 你') && markdown.includes('## Claude')
    && markdown.includes(code) && markdown.includes('[图片已省略]') && !/隐藏思考|aGVsbG8=|草稿|保留会话/.test(markdown)
    && fs.readdirSync(dir).length === 0);
  await press(download);
  await waitFor(() => fs.readdirSync(dir).some(file => file.endsWith('.md')), 'Chrome 下载 Markdown 文件');
  const files = fs.readdirSync(dir);
  check('真实下载仅一次，中文文件名和 UTF-8 文件内容与预览一致',
    files.length === 1 && filename.includes('导出示例') && files[0].normalize() === filename.normalize()
    && fs.readFileSync(path.join(dir, files[0]), 'utf8') === markdown);
  await press(close);
  await waitFor(`!${close}`, '关闭桌面导出弹窗');
  check('导出其他会话保留当前会话、草稿和筛选条件', await evaluate(unchanged));

  // 模拟手机通过局域网 HTTP 访问，不触碰操作系统剪贴板。
  await evaluate("Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined }); true");
  mobile = true;
  await send_('Emulation.setTouchEmulationEnabled', { enabled: true });
  await send_('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  await waitFor("!document.querySelector('aside')", '切换到手机抽屉');
  await press(find('button[title="会话列表"]'));
  await press(menu);
  await press(action('导出 Markdown'));
  await waitFor(`!!${preview}?.value && !!${download}?.download && !${preview}.closest('[role=dialog]').getAnimations().some(a => a.playState === 'running')`, '手机预览已就绪');
  check('375px 触屏预览、下载和关闭按钮均在可见范围内', await evaluate(`[${preview}, ${download}, ${close}].every(el => {
    const r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight
      && el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })`));
  await press("[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === '全选正文')");
  check('手机缺少剪贴板接口时可手动全选正文', await evaluate(`${preview}.selectionStart === 0 && ${preview}.selectionEnd === ${preview}.value.length`));
  await press(close);
  await waitFor(`!${close}`, '关闭手机导出弹窗');
  check('手机关闭导出后仍在原抽屉，筛选与草稿保持', await evaluate(unchanged));
  await press(find('aside button[title="关闭"]'));

  await send_('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send_('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await evaluate('delete navigator.clipboard');
  mobile = false;
  await waitFor("!!document.querySelector('aside:not([role=dialog])')", '回到桌面侧栏');
  await press(find('aside button[title="全部会话"]'));
  await press(find('aside button[aria-label="清空搜索"]'));
  await press(menu);
  await press(action('取消收藏'));
  await waitFor(`!${state}.sessions.find(s => s.id === 'export-note')?.favorite && !document.querySelector('[role=menu]')`, '清理测试收藏');
};
