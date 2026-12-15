// 由 cdp-render-guard.js 调用，复用隔离页面和模拟 /api/chat。
const assert = require('node:assert/strict');

module.exports = async function mobileChecks({ cdp, evaluate, waitFor, sent, png1x1, sessions }) {
  const wait = (expr, label) => waitFor(() => evaluate(expr), label);
  const update = (patch) => evaluate('window.__cw.useStore.setState(' + JSON.stringify(patch) + '); true');
  const tap = async (selector) => {
    let point;
    await waitFor(async () => {
      point = await evaluate(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el || el.disabled) return;
        // 抽屉滑入期间按钮坐标仍在变化，等动画结束再取触点。
        if (el.closest('[role=dialog]')?.getAnimations().some(a => a.playState === 'running')) return;
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (el.contains(document.elementFromPoint(x, y))) return { x, y };
      })()`);
      return point;
    }, '触摸 ' + selector);
    await cdp('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await cdp('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  const enter = async () => {
    const key = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 };
    await cdp('Input.dispatchKeyEvent', { type: 'keyDown', text: '\r', ...key });
    await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...key });
  };
  const count = sent.length;
  await cdp('Emulation.setTouchEmulationEnabled', { enabled: true });
  const resize = (width, height) => cdp('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: true });
  await resize(375, 812);
  await update({
    chatId: '', sessionId: null, cwd: '', status: 'idle', messages: [], drafts: {}, draftImages: {},
    sessions,
  });
  await wait("!document.querySelector('aside') && matchMedia('(pointer: coarse)').matches", '切换到手机抽屉');
  await evaluate("document.querySelector('textarea').focus()");
  await cdp('Input.insertText', { text: '先输入' });
  await enter();
  await cdp('Input.insertText', { text: '再选目录' });
  const draft = '先输入\n再选目录';
  const value = () => evaluate("document.querySelector('textarea').value");
  assert.equal(await value(), draft);
  await tap('button[title="会话列表"]');
  await wait("document.querySelectorAll('aside').length === 1", '抽屉只有一份列表');
  await tap('aside button[title="只看收藏"]');
  await wait(`document.querySelectorAll('aside [data-session-id]').length === 1
    && !!document.querySelector('section[data-pinned] [data-session-id="phone-1"]')`, '手机筛选置顶且已收藏的会话');
  // 暂缓交付标记写入失败的响应，先关抽屉再打开，检查保存中及报错状态。
  await evaluate(`(() => {
    const original = window.fetch;
    window.fetch = async (...args) => {
      const response = await original(...args);
      if (args[0] !== '/api/session/flags') return response;
      window.fetch = original;
      return new Promise(resolve => { window.__finishMark = () => resolve(response); });
    };
  })()`);
  await tap('aside button[title="会话操作"]');
  await tap('[role=menuitem][title="取消收藏"]');
  await wait('!!window.__finishMark', '标记请求在途');
  await tap('aside button[title="关闭"]');
  await wait("!document.querySelector('aside')", '抽屉关闭');
  await tap('button[title="会话列表"]');
  await wait(`document.querySelector('aside button[title="会话操作"]')?.disabled`, '重新打开抽屉时保留正在保存状态');
  await evaluate('window.__finishMark()');
  await wait(`document.querySelector('aside [role=alert]')?.innerText.includes('模拟标记写入失败')`, '手机抽屉显示写入错误');
  assert(await evaluate(`!!document.querySelector('aside [data-session-id="phone-1"]')`), '更新失败应保留原收藏');
  await tap('aside button[aria-label="关闭错误提示"]');
  // 横屏搜索时键盘只留下 180px，确认筛选栏不会挤掉整个列表。
  await resize(844, 390);
  await tap('aside input[aria-label="搜索会话"]');
  await cdp('Input.insertText', { text: '联调 1' });
  await evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, value: 180 });
    visualViewport.dispatchEvent(new Event('resize'))`);
  await wait(`(() => {
    const el = document.querySelector('aside [data-session-id="phone-1"] button');
    const r = el?.getBoundingClientRect();
    return document.querySelector('aside').clientHeight === 180 && r && r.bottom <= 180
      && el.contains(document.elementFromPoint(r.left + 16, r.top + r.height / 2));
  })()`, '横屏键盘弹出，收藏搜索结果完整可点');
  await tap('aside button[aria-label="清空搜索"]');
  await evaluate(`delete visualViewport.height; visualViewport.dispatchEvent(new Event('resize'))`);
  await resize(375, 812);
  await tap('aside button[title="全部会话"]');
  console.log('✅ 触屏收藏筛选、写入失败保留标记、横屏软键盘下的搜索结果均正常');
  await tap('aside button[title="会话操作"]');
  await tap('[role=menuitem][title="重命名会话"]');
  await wait("document.activeElement.hasAttribute('data-rename')", '编辑标题');
  await cdp('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
  await wait("!!document.querySelector('aside') && !document.querySelector('input[data-rename]')", 'Esc 取消编辑，保留抽屉');
  await tap('aside button[title="新建对话"]');
  await wait("!!document.querySelector('[data-slot=dialog-content] input')", '选择工作目录');

  // 保持布局视口 812px，模拟键盘缩小可见区域、向下平移两个独立事件。
  await evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, value: 360 });
    visualViewport.dispatchEvent(new Event('resize'))`);
  await wait("document.querySelector('main').clientHeight === 360", '软键盘缩小可见区域');
  await evaluate(`Object.defineProperty(visualViewport, 'offsetTop', { configurable: true, value: 24 });
    visualViewport.dispatchEvent(new Event('scroll'))`);
  await wait(`['main', 'aside', '[data-slot=dialog-content]'].every(selector => {
    const r = document.querySelector(selector).getBoundingClientRect();
    return r.top >= 24 && r.bottom <= 384;
  })`, '聊天区、侧栏和弹窗都在可见区域');
  await tap('[data-slot=dialog-footer] button:last-child');
  await wait("!document.querySelector('[role=dialog]') && !!window.__cw.useStore.getState().chatId", '新建后关闭弹窗和侧栏');
  assert.equal(await value(), draft);
  await evaluate("const ta = document.querySelector('textarea'); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length)");
  await enter();
  assert.equal(await value(), draft + '\n');
  assert.equal(sent.length, count, '选目录和回车都不应提交消息');
  await tap('button[title="发送"]');
  await waitFor(() => sent.length > count, '收到手机消息');
  assert.equal(sent[count].text, draft);
  assert.equal(sent[count].cwd, '/tmp/phone-0');
  console.log('✅ 触屏回车换行，选目录保留草稿，新建后关闭抽屉，点发送才投递');

  const messages = (n, suffix = '') => [{ key: 100, role: 'assistant',
    blocks: [{ type: 'text', done: false, text: '测试逐行生成的回复\n'.repeat(n) + suffix }] }];
  const sc = "document.querySelector('[data-virtuoso-scroller]')";
  const gap = `(s => s.scrollHeight - s.scrollTop - s.clientHeight)(${sc})`;
  const button = "document.querySelector('button[title=回到底部]')";
  await update({
    chatId: 'long', status: 'idle', drafts: { long: '长草稿\n'.repeat(20) },
    draftImages: { long: Array.from({ length: 6 }, (_, i) => ({ id: 'i' + i, mediaType: 'image/png', data: png1x1 })) },
    messages: messages(90),
  });
  await wait(`${sc}?.scrollHeight > 1500 && ${gap} <= 4 && !${button}`, '打开超长末条时定位到末尾并收起按钮');
  const layout = await evaluate(`(() => {
    const send = document.querySelector('[title="发送"]').getBoundingClientRect();
    const images = [...document.querySelectorAll('[title="移除图片"]')];
    return { sendBottom: send.bottom, chat: ${sc}.clientHeight, count: images.length,
      rows: new Set(images.map(el => el.getBoundingClientRect().top)).size };
  })()`);
  assert(layout.sendBottom <= 384 && layout.chat > 40 && layout.count === 6 && layout.rows === 1, JSON.stringify(layout));
  await resize(844, 390);
  await evaluate(`Object.defineProperty(visualViewport, 'height', { configurable: true, value: 180 });
    visualViewport.dispatchEvent(new Event('resize'))`);
  await wait(`(() => {
    const send = document.querySelector('[title="发送"]');
    const r = send.getBoundingClientRect();
    return document.querySelector('main').clientHeight === 180 && ${sc}.clientHeight > 24
      && r.bottom <= 204 && send.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  })()`, '横屏软键盘弹出后仍能阅读和点击发送');
  await resize(375, 812);
  await evaluate(`delete visualViewport.height; delete visualViewport.offsetTop;
    visualViewport.dispatchEvent(new Event('resize'))`);
  await update({ drafts: {}, draftImages: {} });
  await wait(`${sc}.clientHeight > 500 && ${gap} <= 4`, '收起键盘后仍贴底');

  const height = await evaluate(`${sc}.scrollHeight`);
  await update({ messages: messages(92) });
  await wait(`${sc}.scrollHeight > ${height} && ${gap} <= 4`, '同一条回复增长时自动跟随');
  // 在连续输出中途上翻，下一帧不能被尚未执行的自动滚动抢走位置。
  const reading = await evaluate(`(async () => {
    const scroller = ${sc};
    const [message] = window.__cw.useStore.getState().messages;
    let text = message.blocks[0].text;
    let position;
    for (let i = 0; i < 24; i++) {
      await new Promise(requestAnimationFrame);
      if (i === 8) {
        scroller.scrollTop -= 100;
        position = scroller.scrollTop;
      }
      text += '仍在生成\\n';
      window.__cw.useStore.setState({ messages: [{ ...message, blocks: [{ type: 'text', done: false, text }] }] });
    }
    return position;
  })()`);
  await wait(`!!${button} && ${sc}.scrollHeight > ${height + 400}`, '流式上翻后出现返回按钮');
  await update({ messages: messages(116, 'x'.repeat(500)) });
  await wait(`${sc}.scrollHeight > ${height + 700}`, '长串继续换行');
  assert(Math.abs(await evaluate(`${sc}.scrollTop`) - reading) <= 4, '上翻阅读时不能被拉回底部');
  assert(await evaluate(`${sc}.scrollWidth <= ${sc}.clientWidth`), '长串撑宽消息区');
  await tap('button[title="回到底部"]');
  await wait(`!${button} && ${gap} <= 4`, '回到底部并隐藏按钮');
  await update({ messages: messages(150) });
  await wait(`${sc}.scrollHeight > ${height + 1400} && ${gap} <= 4`, '回到底部后重新跟随');
  await evaluate(`${sc}.scrollTop -= 150`);
  await wait(`!!${button}`, '切换会话前已离开底部');
  await update({ chatId: 'other', messages: messages(120) });
  await wait(`!${button} && ${sc}?.scrollHeight > 2000 && ${gap} <= 4`, '切换会话后重置滚动状态');
  assert.equal(sent.length, count + 1);
  console.log('✅ 软键盘区域与偏移、6 图加长草稿、长回复跟随、上翻阅读、回到底部均正常');
};
