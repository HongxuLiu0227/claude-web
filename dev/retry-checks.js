'use strict';

// 在 cdp-send-guard 的隔离页面内注入。只模拟指定的故障，成功投递和回执都走真实服务。
function installNetwork() {
  const original = window.fetch;
  const net = window.__retry = { fault: '', posts: [], receipts: [] };
  window.fetch = async (...args) => {
    const path = new URL(args[0], location.href).pathname;
    if (path !== '/api/chat' && path !== '/api/delivery') return original(...args);
    const chat = path === '/api/chat';
    if (chat) net.posts.push(JSON.parse(args[1].body));
    if (net.fault === 'offline') throw new TypeError('模拟离线');
    if (chat && net.fault === 'login') return Response.json({ error: '请登录' }, { status: 401 });
    if (chat && net.fault === 'reject') {
      return Response.json({ error: '模拟繁忙' }, { status: 409 });
    }
    const response = await original(...args);
    if (chat && net.fault === 'lose-response' && response.ok) throw new TypeError('模拟受理后响应丢失');
    if (!chat) net.receipts.push((await response.clone().json()).status);
    return response;
  };

  // 使用可区分的两张小图，确保重试发出的确实是原图。
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 1;
  const image = (id) => ({ id, mediaType: 'image/png', data: canvas.toDataURL().split(',')[1] });
  net.oldImage = image('old');
  canvas.getContext('2d').fillRect(0, 0, 1, 1);
  net.newImage = image('new');
}

module.exports = async function retryChecks({
  evaluate, waitFor, check, click, newChat, openHistory, draftValue, mockMsgs, mockMode, appendHistory, send_,
}) {
  const retry = `document.querySelector('button[title="重新发送"]')`;
  const verify = `document.querySelector('button[title="检查发送状态"]')`;
  const enabled = (button) => `${button}?.disabled === false`;
  const completed = `((s) => s.cost > 0 && s.status === 'idle')(window.__cw.useStore.getState())`;
  const sendCount = (text) => mockMsgs().filter(t => t === text).length;

  /* T10：连续两次被拒，期间另写一条图文草稿。双击重试只能发出一份原图文。 */
  await newChat();
  await evaluate(`(${installNetwork})()`);
  await evaluate(`(() => {
    window.__retry.fault = 'reject';
    const store = window.__cw.useStore;
    const first = window.__cw.send('T10-原文', [window.__retry.oldImage]);
    store.setState(s => ({
      drafts: { ...s.drafts, [s.chatId]: 'T10-新稿' },
      draftImages: { ...s.draftImages, [s.chatId]: [window.__retry.newImage] },
      draftRevs: { ...s.draftRevs, [s.chatId]: (s.draftRevs[s.chatId] || 0) + 1 }
    }));
    return first;
  })()`);
  await waitFor(enabled(retry), 'T10 首次重试可用');
  await click(retry);
  await waitFor(`window.__retry.posts.length >= 2 && ${enabled(retry)}`, 'T10 重试被拒后可再试');
  check('T10 二次失败只保留一个重试入口', await evaluate(`document.querySelectorAll('button[title="重新发送"]').length === 1`));
  await evaluate(`(() => {
    window.__retry.fault = '';
    const button = ${retry};
    button.click();
    button.click();
  })()`);
  await waitFor(completed, 'T10 重试成功');
  check('T10 双击只产生一次重试请求且只执行一次', sendCount('T10-原文') === 1 && sendCount('T10-新稿') === 0
    && await evaluate('window.__retry.posts.length === 3'));
  check('T10 每次重试使用新编号，内容始终为原文原图', await evaluate(`((net) =>
    new Set(net.posts.map(p => p.requestId)).size === 3 &&
    net.posts.every(p => p.requestId && p.text === 'T10-原文' && p.images?.length === 1
      && p.images[0].mediaType === 'image/png' && p.images[0].data === net.oldImage.data))(window.__retry)`));
  check('T10 只剩成功的用户消息，新草稿和附件完整', (await draftValue()) === 'T10-新稿'
    && await evaluate(`((s) => !${retry} && !s.sendIssues.some(i => i.chatId === s.chatId)
      && s.messages.filter(m => m.role === 'user').length === 1
      && s.draftImages[s.chatId]?.length === 1 && s.draftImages[s.chatId][0].data === window.__retry.newImage.data
    )(window.__cw.useStore.getState())`));

  /* T11：服务端受理 POST，但页面只收到网络异常。 */
  await newChat();
  await evaluate(`window.__retry.fault = 'lose-response'; window.__cw.send('T11-已受理')`);
  await waitFor(completed, 'T11 已受理的回合正常结束');
  check('T11 查到已受理后不重复投递', sendCount('T11-已受理') === 1 && await evaluate(`
    window.__retry.receipts.includes('accepted') && window.__retry.posts.filter(p => p.text === 'T11-已受理').length === 1`));
  check('T11 不还原已送达草稿，不误报失败或拆分回复', (await draftValue()) === ''
    && await evaluate(`((s) => !${retry} && !${verify} && !s.sendIssues.some(i => i.chatId === s.chatId) && !s.messages.some(m => m.isError)
      && s.messages.filter(m => m.role === 'user').length === 1 && s.messages.filter(m => m.role === 'assistant').length === 1
    )(window.__cw.useStore.getState())`));

  /* T12：请求没有到达，核对时也离线。跨会话恢复后，必须经用户操作才能重新发送。 */
  await openHistory('guard-a');
  await evaluate(`window.__retry.fault = 'offline'; window.__cw.send('T12-未送达')`);
  await waitFor(enabled(verify), 'T12 等待核对');
  check('T12 未确认时仅能核对，不提供重试', await evaluate(`!${retry}`));
  await openHistory('guard-b');
  check('T12 切到 B 不带入 A 的待确认消息', await evaluate(`!${retry} && !${verify}
    && !document.querySelector('main').innerText.includes('T12-未送达')`));
  await openHistory('guard-a');
  await waitFor(enabled(verify), 'T12 回到 A 还能核对');
  await evaluate(`window.__retry.fault = ''`);
  await click(verify);
  await waitFor(enabled(retry), 'T12 核实未送达后才可重试');
  check('T12 核实未送达不自动重发', sendCount('T12-未送达') === 0 && await evaluate(`
    !${verify} && window.__retry.receipts.at(-1) === 'rejected' && window.__retry.posts.filter(p => p.text === 'T12-未送达').length === 1`));

  /* T13：新对话先被拒，后续消息成功才有正式 ID。从列表重开后还能找回第一条。 */
  await newChat();
  await evaluate(`window.__retry.fault = 'reject'; window.__cw.send('T13-最初图文', [window.__retry.oldImage])`);
  await waitFor(enabled(retry), 'T13 第一条被拒');
  await evaluate(`window.__retry.fault = ''; window.__cw.send('T13-正式会话')`);
  await waitFor(completed, 'T13 后续消息成功');
  const id = await evaluate('window.__cw.useStore.getState().sessionId');
  appendHistory(id, 'user', id);
  await openHistory('guard-b');
  await waitFor(`window.__cw.useStore.getState().sessions.some(s => s.id === '${id}')`, 'T13 列表有新会话');
  await openHistory(id);
  await waitFor(enabled(retry), 'T13 正式会话能找回原失败项');
  check('T13 新对话从历史重开后保留失败图文', await evaluate(`
    document.querySelector('main').innerText.includes('T13-最初图文') &&
    document.querySelector('main img[alt="图片 1"]')?.src.endsWith(window.__retry.oldImage.data)`));

  /* T14：服务已换代，不能根据空回执推断旧请求可重发。 */
  await newChat();
  await evaluate(`window.__cw.useStore.setState(s => ({ boot: { ...s.boot, deliveryEpoch: 'old' } }));
    window.__retry.fault = 'offline'; window.__cw.send('T14-过期')`);
  await waitFor(enabled(verify), 'T14 离线后待核对');
  await evaluate("window.__retry.fault = ''");
  await click(verify);
  await waitFor("document.body.innerText.includes('回执已失效')", 'T14 未知回执');
  check('T14 旧回执不允许重发，且不会放回输入框', !(await draftValue()) && await evaluate(`!${retry} && !${verify}`));
  await click(`document.querySelector('button[title="移除提示"]')`);
  check('T14 移除提示后没有假冒已送达的气泡', await evaluate(`!window.__cw.useStore.getState().messages.length`));

  /* T15：使用中登录过期；重新登录后保留图文和手动重试，窄屏操作按钮可见。 */
  for (const mode of ['plan', 'manual']) {
    await send_('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await newChat();
    await send_('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
    const text = 'T15-登录后重试-' + mode;
    await evaluate(`window.__cw.useStore.setState({ mode: '${mode}', modeUserSet: true });
      window.__retry.fault = 'login'; window.__cw.send('${text}', [window.__retry.oldImage])`);
    await waitFor("!!document.querySelector('input[type=password]')", 'T15 登录提示');
    await evaluate(`(() => {
      window.__retry.fault = '';
      const input = document.querySelector('input[type=password]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(input, 'retry-fixture');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    })()`);
    await click(`[...document.querySelectorAll('[role=dialog] button')].find(b => b.textContent.trim() === '登录')`);
    await waitFor(`!document.querySelector('[role=dialog]') && ${enabled(retry)}`, 'T15 登录后可重试');
    check('T15 重新登录不自动发出，原图文保留，手机上可点击', sendCount(text) === 0
      && (await draftValue()) === text && await evaluate(`(() => {
        const b = ${retry}, r = b.getBoundingClientRect();
        return document.querySelector('img[alt="待发送图片"]')?.src.endsWith(window.__retry.oldImage.data)
          && r.width > 0 && r.height >= 44 && r.right <= 375 && b.contains(document.elementFromPoint(r.left + 10, r.top + 20));
      })()`));
    await click(retry);
    await waitFor(completed, 'T15 重新登录后恢复回复');
    check('T15 重新登录后点击重试只发送一次', sendCount(text) === 1 && await evaluate(`!${retry}`));
    const modes = await evaluate(`window.__retry.posts.filter(p => p.text === '${text}').map(p => p.permissionMode)`);
    check('T15 登录前后与进程启动参数均保留 ' + mode,
      modes.join() === mode + ',' + mode && mockMode(text) === mode && await evaluate('window.__cw.useStore.getState().modeUserSet'));
  }
};
