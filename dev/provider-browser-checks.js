'use strict';
const assert = require('node:assert/strict');

// 在目录选择测试的 375px 页面继续。真实点击选择 CLI，刷新后从服务端转录接回。
module.exports = async function providerChecks({ send, evaluate, click, typeIn, waitFor }) {
  const state = 'window.__cw.useStore.getState()';
  const find = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const button = label => '[...document.querySelectorAll("[role=dialog] button")].find(b => b.textContent.trim() === "' + label + '")';
  const dialog = find('[data-slot=dialog-content]');
  const idle = state + '.status === "idle"';
  const model = find('#model-select');
  const effort = find('#effort');
  const settings = find('header button[title^="设置（"]');
  const quota = async (provider, details, summary = '') => {
    const trigger = find('header [data-quota="' + provider + '"]');
    await waitFor(trigger + '?.textContent.includes("额度' + summary + '")', provider + ' 顶栏额度');
    await click(trigger);
    await waitFor(dialog + '?.innerText.includes("更新于") && !' + dialog + '.getAnimations().length', '额度明细');
    const content = await evaluate(dialog + '.innerText');
    for (const detail of details) assert.ok(content.includes(detail), '缺少额度字段 ' + detail);
    assert.ok(await evaluate(dialog + '.scrollWidth <= ' + dialog + '.clientWidth + 1'));
    await click(button('刷新'));
    await waitFor('!!' + button('刷新') + ' && !' + button('刷新') + '.disabled', '刷新完成');
    await click(find('[role="dialog"] [data-slot="dialog-close"]'));
    await waitFor('!' + dialog, '关闭额度明细');
  };
  const checkIcon = async provider => {
    const icon = find('header img[data-provider-icon="' + provider + '"]');
    await waitFor(icon + '?.naturalWidth > 0 && document.querySelector(\'link[rel="icon"]\').href.endsWith("/cli/'
      + provider + '.svg")', '页签与顶栏图标同步为 ' + provider);
  };
  const openSettings = async (trigger = settings) => {
    await click(trigger);
    await waitFor(effort + '?.options.length === 3 && !' + dialog + '.getAnimations().length', '加载模型与强度');
    assert.ok(await evaluate(dialog + '.scrollWidth <= ' + dialog + '.clientWidth + 1'));
    assert.deepEqual(await evaluate('[...' + effort + '.options].map(o => o.value)'), ['', 'low', 'high']);
  };
  const choose = async (element, value) => {
    // 原生 select 的弹出层不属于页面 DOM，通过控件本身选择，触发浏览器的两种事件。
    assert.equal(await evaluate(`(() => {
      const el = ${element};
      if (el.disabled) return false;
      el.value = ${JSON.stringify(value)};
      if (el.selectedIndex < 0) return false;
      for (const type of ['input', 'change']) el.dispatchEvent(new Event(type, { bubbles: true }));
      return true;
    })()`), true, '选择 ' + value);
    await waitFor(element + '.value === ' + JSON.stringify(value), '选中 ' + value);
  };
  const saveSettings = async (modelId, level) => {
    await click(button('保存'));
    await waitFor('!' + dialog + ' && ' + state + '.settings.model === ' + JSON.stringify(modelId)
      + ' && ' + state + '.settings.effort === ' + JSON.stringify(level), '保存模型和思考强度');
  };
  const create = async provider => {
    if (!await evaluate('!!document.querySelector("aside")')) {
      await click(find('button[title="会话列表"]'));
      await waitFor('!!document.querySelector("aside") && !document.querySelector("aside").getAnimations().length', '展开手机侧栏');
    }
    await click(find('aside button[title="新建对话"]'));
    const choice = find('[data-provider="' + provider + '"]');
    await waitFor(choice + '?.disabled === false && !' + dialog + '.getAnimations().length', '新建对话的 CLI 选项');
    for (const name of ['claude', 'codex', 'antigravity']) {
      await waitFor(find('[data-provider="' + name + '"] img[data-provider-icon="' + name + '"]') + '?.naturalWidth > 0', name + ' 图标');
    }
    assert.ok(await evaluate(dialog + '.scrollWidth <= ' + dialog + '.clientWidth + 1'));
    await click(choice);
    await waitFor(choice + '?.getAttribute("aria-pressed") === "true"', '选中 ' + provider);
    await click(button('开始'));
    await waitFor('!' + dialog + ' && ' + state + '.provider === "' + provider + '"', '进入 ' + provider);
    await checkIcon(provider);
    assert.equal(await evaluate(state + '.mode'), 'manual');
    assert.equal(await evaluate(state + '.settings.model'), '');
    assert.equal(await evaluate(state + '.settings.effort'), '');
  };
  const submit = async text => {
    await typeIn('main textarea', text);
    const btn = find('button[title="发送"]');
    await waitFor(btn + '?.disabled === false', '可发送 ' + text);
    await click(btn);
    await waitFor(idle + ' && document.querySelector("main").innerText.includes("收到：' + text + '")', text);
    const blocks = await evaluate(state + '.messages.at(-1).blocks');
    assert.deepEqual(blocks.map(b => b.type), ['thinking', 'tool_use', 'text']);
    assert.equal(blocks[1].result, '测试输出');
    assert.equal(blocks[2].text, '收到：' + text);
  };
  const previousModel = await evaluate(state + '.modelId');
  for (const [modelId, summary] of [['claude-opus-4-6', '0%'], ['sonnet', '9%'], ['haiku', '25%'], ['custom', '']]) {
    await evaluate('window.__cw.useStore.setState({modelId:' + JSON.stringify(modelId) + '})');
    await waitFor(find('[data-quota="claude"]') + '?.textContent === "额度' + summary + '"', modelId + ' 适用的最低剩余额度');
  }
  await quota('claude', ['77%', '25%', 'Opus', 'Sonnet', '重置']);
  await evaluate('window.__cw.useStore.setState({modelId:' + JSON.stringify(previousModel) + '})');
  await create('codex');
  await quota('codex', ['5 小时', '87%', '7 天', '65%', '19.5', '重置'], '65%');
  await openSettings(find('header button[title="选择模型和思考强度"]'));
  assert.deepEqual(await evaluate('[' + model + '.value, ' + effort + '.value]'), ['', '']);
  await choose(effort, 'high');
  await saveSettings('', 'high');
  await submit('手机 Codex');
  assert.equal(await evaluate(state + '.modelId'), 'mock-codex');
  assert.equal(await evaluate(state + '.activeEffort'), 'high');
  const id = await evaluate(state + '.sessionId');
  assert.ok(id.startsWith('codex:'));
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor('!!document.querySelector("aside") && ' + settings + '.offsetWidth > 0', '切回桌面');
  await openSettings();
  assert.equal(await evaluate('!!document.querySelector("#extra-args")'), false);
  await click(find('#model'));
  await send('Input.insertText', { text: 'codex-test-model' });
  await waitFor('document.querySelector("#model")?.value === "codex-test-model"', '输入 Codex 模型');
  assert.ok(await evaluate(effort + '.disabled'), '未知型号不沿用默认型号的档位');
  await saveSettings('codex-test-model', '');
  await create('antigravity');
  await quota('antigravity', ['Gemini', '62%', '40%', 'Claude / GPT', '0%', '8 / 10 次']);
  console.log('✅ 手机与桌面均可查看当前 CLI 的剩余额度、周期、重置时间并手动刷新');
  await openSettings();
  await choose(effort, 'high');
  await choose(model, 'mock-basic');
  await waitFor(effort + '.disabled && ' + effort + '.value === ""', '不支持强度的模型清空并禁用强度');
  await choose(model, 'mock-pro');
  assert.equal(await evaluate(find('#model') + '.value'), 'mock-pro');
  await choose(effort, 'high');
  await saveSettings('mock-pro', 'high');
  await submit('桌面 Antigravity');
  const agyId = await evaluate(state + '.sessionId');
  assert.equal(await evaluate(state + '.modelId'), 'mock-pro');
  assert.equal(await evaluate(state + '.activeEffort'), 'high');
  const previous = await evaluate('performance.timeOrigin');
  await send('Page.reload');
  await waitFor(() => evaluate('performance.timeOrigin !== ' + previous + ' && ' + state + '.provider === "antigravity" && '
    + state + '.messages.length === 2 && ' + state + '.procAlive').catch(() => false), '刷新恢复 Antigravity');
  assert.equal(await evaluate(state + '.contextWindow'), 8192);
  assert.equal(await evaluate(state + '.activeEffort'), 'high');
  await openSettings();
  assert.deepEqual(await evaluate('[' + model + '.value, ' + effort + '.value]'), ['mock-pro', 'high']);
  await choose(effort, 'low');
  await saveSettings('mock-pro', 'low');
  assert.equal(await evaluate(state + '.activeEffort'), 'high', '正在使用的强度保留到下一轮');
  await submit('再次对话');
  assert.equal(await evaluate(state + '.sessionId'), agyId);
  assert.equal(await evaluate(state + '.activeEffort'), 'low');
  console.log('✅ 手机和桌面可选模型和思考强度，按模型限制档位，刷新保留选择，下一轮在原会话生效');
  const row = find('[data-session-id="' + id + '"] button[title="手机 Codex"]');
  await waitFor(row + '?.innerText.includes("Codex")', '侧栏的 CLI 名称');
  assert.ok(await evaluate(row + '.querySelector(\'[data-provider-icon="codex"]\')?.naturalWidth > 0'));
  await click(row);
  await waitFor(state + '.provider === "codex" && ' + state + '.procAlive', '重新打开 Codex');
  await checkIcon('codex');
  assert.equal(await evaluate(state + '.settings.model'), 'codex-test-model');
  assert.equal(await evaluate(state + '.settings.effort'), '');
  await submit('恢复模型');
  assert.equal(await evaluate(state + '.sessionId'), id);
  assert.equal(await evaluate(state + '.modelId'), 'codex-test-model');
  console.log('✅ 手机和桌面可选两种 CLI，流式正文不重复，刷新与切换会话恢复各自的模型、工具和历史');
  await click(find('aside button[title="新建对话"]'));
  await waitFor('!!' + dialog + ' && !' + dialog + '.getAnimations().length', '选择终端会话');
  await click(button('终端会话'));
  const terminal = '[...document.querySelectorAll("[role=dialog] button")].find(b => b.textContent.includes("终端测试"))';
  await waitFor('!!' + terminal, '终端列表');
  await click(terminal);
  await waitFor('!' + dialog + ' && ' + state + '.sessionId === "codex:terminal" && document.querySelector("main").innerText.includes("终端回复")', '导入终端记录');
  assert.equal(await evaluate(state + '.messages.length'), 2);
  await submit('从终端继续');
  assert.equal(await evaluate(state + '.messages.length'), 4);
  console.log('✅ 网页可主动导入终端会话并在原会话继续');

  const card = find('[data-approval-id]');
  const deny = find('[data-approval-decision="deny"]');
  const cwd = await evaluate(state + '.cwd');
  for (const kind of ['子目录', '相同', '未知']) {
    await evaluate(`window.__cw.send('目录审批${kind}')`);
    await waitFor(card + '?.innerText.includes("命令目录")', '显示命令目录');
    const approvalId = await evaluate(card + '.dataset.approvalId');
    const expected = kind === '未知' ? 'CLI 未提供' : kind === '相同' ? cwd : require('node:path').join(cwd, 'child');
    for (const width of [1440, 375]) {
      await send('Emulation.setDeviceMetricsOverride', { width, height: 820, deviceScaleFactor: 1, mobile: width === 375 });
      if (width === 375) {
        await evaluate('window.__cw.reconnect(true)');
        await waitFor(card + '?.dataset.approvalId === ' + JSON.stringify(approvalId), '重连保留原审批');
      }
      const visible = await evaluate(card + '.innerText');
      assert.ok(visible.includes(expected), visible);
      assert.equal(visible.includes('会话目录'), kind !== '相同');
      if (kind !== '相同') assert.ok(visible.includes(cwd));
      assert.ok(await evaluate(card + '.scrollWidth <= ' + card + '.clientWidth + 1'));
    }
    await waitFor(deny + '?.disabled === false', '审批按钮可用');
    await click(deny);
    await waitFor(idle + ' && !' + card, '拒绝命令');
  }
  console.log('✅ 桌面和手机重连后区分命令与会话目录，缺失时明确标为未提供');
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor('!!document.querySelector("aside")', '切回桌面');
  await click(find('aside button[title="新建对话"]'));
  await waitFor(find('[data-provider="antigravity"]') + '?.disabled === false && !' + dialog + '.getAnimations().length', '切换到 Antigravity');
  await click(find('[data-provider="antigravity"]'));
  await click(button('开始'));
  await waitFor('!' + dialog + ' && ' + state + '.provider === "antigravity"', '进入无图片支持的对话');
  await evaluate(`window.__cw.send('保留这条图文', [{ id: 'draft', mediaType: 'image/png', data: document.createElement('canvas').toDataURL().split(',')[1] }])`);
  await waitFor(state + '.sendIssues.at(-1)?.reason.includes("不支持图片")', '图片能力不足提示');
  assert.ok(await evaluate(`(s => s.drafts[s.chatId] === '保留这条图文' && s.draftImages[s.chatId]?.length === 1
    && !s.messages.some(m => m.role === 'user'))(${state})`));
  console.log('✅ 不支持图片时保留原图文草稿，移除未投递的用户气泡');
};
