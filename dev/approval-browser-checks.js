'use strict';

// cdp-perm 的第二个隔离站点启用远程限制，沿用真实 HTTP / WebSocket 和 mock CLI。
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function approvalChecks({ url, project, send, evaluate, click, typeIn, waitFor, decisions }) {
  const state = 'window.__cw.useStore.getState()';
  const find = selector => `document.querySelector(${JSON.stringify(selector)})`;
  const mode = find('header [role=combobox]');
  const card = find('[data-approval-id]');
  const allow = find('[data-approval-decision="allow"]');
  const deny = find('[data-approval-decision="deny"]');
  const stop = find('button[title^="停止"]');
  const submit = find('button[title="发送"]');
  const idle = `${state}.status === 'idle' && !${card} && !!${submit}`;
  const draft = '等待审批时写的下一条草稿';
  const newChat = async () => {
    const oldId = await evaluate(`${state}.chatId`);
    await click(find('aside button[title="新建对话"]'));
    const dialog = find('[role=dialog]');
    await waitFor(`!!${dialog} && !${dialog}.getAnimations().some(a => a.playState === 'running')`, '选择工作目录');
    await click(`[...${dialog}.querySelectorAll('button')].find(b => b.textContent.trim() === '开始')`);
    await waitFor(`${state}.chatId !== ${JSON.stringify(oldId)} && !${dialog}`, '创建远程对话');
  };
  const request = async text => {
    await typeIn('main textarea', text);
    await waitFor(`${submit}?.disabled === false && ${state}.drafts[${state}.chatId] === ${JSON.stringify(text)}`, '可以发送 ' + text);
    await click(submit);
    await waitFor(`${allow}?.disabled === false && ${deny}?.disabled === false`, text + ' 的审批按钮可用');
    return evaluate(`${card}.dataset.approvalId`);
  };
  const reload = async (id, count, label) => {
    // 刷新会销毁旧 JS 上下文。只接受新文档从服务端恢复的同一批审批。
    const previous = await evaluate('performance.timeOrigin');
    await send('Page.reload');
    await waitFor(() => evaluate(`performance.timeOrigin !== ${previous} && ${card}?.dataset.approvalId === ${JSON.stringify(id)}
      && ${state}.approvals.length === ${count} && ${state}.boot?.remoteCap && ${mode}.textContent.trim() === '人工审批'
      && !!${stop} && ${allow}?.disabled === false`).catch(() => false), label);
  };

  // 旧版远程页面和本机共用 cw.settings，升级后不应沿用自动改文件偏好。
  await send('Page.addScriptToEvaluateOnNewDocument', {
    source: "localStorage.setItem('cw.settings', JSON.stringify({model:'', extra:'', defPerm:'acceptEdits'}))",
  });
  await send('Page.navigate', { url });
  await waitFor(() => evaluate('!!window.__cw?.useStore.getState().boot?.remoteCap && !!document.querySelector("aside")')
    .catch(() => false), '远程模式启动');
  await newChat();
  assert.equal(await evaluate(`${mode}.textContent.trim()`), '人工审批', '远程新对话应默认人工审批');
  const chatId = await evaluate(`${state}.chatId`);
  const commandId = await request('审批命令');
  assert(await evaluate(`document.querySelector('header').innerText.includes('等待审批')
    && ${card}.innerText.includes("echo '人工审批测试'") && !!${stop} && !${submit}`), '等待时显示命令并可停止');
  await reload(commandId, 1, '新会话尚无转录时刷新也能恢复审批');
  assert.equal(await evaluate(`${state}.chatId`), chatId, '未落盘时应重连原来的临时会话');
  await typeIn('main textarea', draft);
  assert.equal(decisions.length, 0, '未点击时不能代用户确认');
  // 同一 JS 任务内连点，确保第二次点击发生在网络响应之前。
  await evaluate(`(() => { const button = ${allow}; button.click(); button.click(); })()`);
  await waitFor(`${idle} && document.querySelector('main').innerText.includes('审批结果：已允许 Bash')`, '允许命令后收到回复');
  assert.deepEqual(decisions, [{ chatId, approvalId: commandId, decision: 'allow' }]);
  assert.equal(await evaluate("document.querySelector('main textarea').value"), draft);
  console.log('✅ 远程默认人工审批，未落盘时刷新可恢复，允许本次连点只提交一次，下一条草稿完整');

  // 从另一种策略显式切回人工审批，真实点击 Radix 下拉选项。
  for (const label of ['只读规划', '人工审批']) {
    await click(mode);
    const option = `[...document.querySelectorAll('[role=option]')].find(o => o.textContent.trim() === '${label}')`;
    await waitFor(`!!${option} && !document.querySelector('[role=listbox]').getAnimations().some(a => a.playState === 'running')`, '权限选项可选');
    await click(option);
    await waitFor(`${mode}.textContent.trim() === '${label}' && !document.querySelector('[role=listbox]')`, '切换到' + label);
  }
  await send('Emulation.setTouchEmulationEnabled', { enabled: true });
  await send('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  await waitFor("!document.querySelector('aside') && matchMedia('(pointer: coarse)').matches", '手机布局');
  const editId = await request('审批编辑');
  assert.notEqual(editId, commandId);
  assert(await evaluate(`${card}.innerText.includes('src/问候.ts') && ${card}.innerText.includes('你好，世界')`), '编辑审批要显示文件和改动');
  const points = await evaluate(`[${allow}, ${deny}, ${stop}].map(el => {
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
    return r.height >= 44 && r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight
      && el.contains(document.elementFromPoint(x, y)) && { x, y };
  })`);
  assert(points.every(Boolean), '375px 下审批和停止按钮都应可见、可点击');
  await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [points[1]] });
  await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await waitFor(`${idle} && document.querySelector('main').innerText.includes('审批结果：已拒绝 Edit')`, '手机拒绝后恢复空闲');
  assert.equal(decisions.length, 2);
  assert.deepEqual(decisions[1], { chatId, approvalId: editId, decision: 'deny' });
  console.log('✅ 从顶栏选择人工审批，375px 触屏可查看编辑并拒绝本次操作');

  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor("!!document.querySelector('aside')", '恢复电脑布局');
  const pending = await request('审批并行');
  // 在元素刚替换的同一轮事件中补一次点击，不依赖 CI 抢在防连点计时结束前发下一条指令。
  await evaluate(`(() => {
    const observer = new MutationObserver(() => {
      if (!${card} || ${card}.dataset.approvalId === ${JSON.stringify(pending)}) return;
      observer.disconnect();
      const button = ${allow};
      window.__nextApprovalLocked = button.disabled;
      button.click();
    });
    observer.observe(${find('[data-approvals]')}, { childList: true, subtree: true });
  })()`);
  await click(find('button[aria-label="下一项审批"]'));
  await waitFor(`${card}?.innerText.includes('src/问候.ts') && ${allow}?.disabled === false`, '可查看另一项审批');
  assert(await evaluate('window.__nextApprovalLocked'), '新卡片应暂缓开放按钮以防误批');
  assert.equal(decisions.length, 2, '刚切卡时连点不应批准另一项');
  await click(find('button[aria-label="上一项审批"]'));
  await waitFor(`${card}?.dataset.approvalId === ${JSON.stringify(pending)}`, '返回第一项审批');
  // mock 不落盘。补一条历史记录，切走后通过侧栏重新连接同一后台进程。
  const { sessionId, cwd } = await evaluate(`(({ sessionId, cwd }) => ({ sessionId, cwd }))(${state})`);
  fs.mkdirSync(project, { recursive: true });
  fs.writeFileSync(path.join(project, sessionId + '.jsonl'),
    JSON.stringify({ sessionId, cwd, type: 'user', message: { role: 'user', content: '审批并行' } }) + '\n');
  await newChat();
  assert(await evaluate(idle), '新对话不能出现上一条会话的审批');
  const row = find(`aside [data-session-id="${sessionId}"] button[title="审批并行"]`);
  await waitFor(`${row}?.innerText.includes('待审批')`, '侧栏标记待审批的会话');
  await click(row);
  const restored = `${card}?.dataset.approvalId === ${JSON.stringify(pending)} && ${state}.approvals.length === 2 && !!${stop}`;
  await waitFor(restored, '重开历史会话找回同一个待审批请求');
  await reload(pending, 2, '历史会话刷新恢复两项待审批请求');
  await click(stop);
  await waitFor(idle, '停止后卡片消失并恢复空闲');
  await waitFor(`!!${row} && !${row}.innerText.includes('待审批')`, '停止后移除侧栏审批标记');
  assert.equal(decisions.length, 2, '切换或停止不应自动提交审批决定');
  console.log('✅ 并行切卡防误批，切换会话不串台，重开和刷新恢复两项待审批，停止后卡片和侧栏标记清除');
};
