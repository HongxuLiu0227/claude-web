'use strict';
const assert = require('node:assert/strict');

// 在目录选择测试的 375px 页面继续。真实点击选择 CLI，刷新后从服务端转录接回。
module.exports = async function providerChecks({ send, evaluate, click, typeIn, waitFor }) {
  const state = 'window.__cw.useStore.getState()';
  const find = selector => 'document.querySelector(' + JSON.stringify(selector) + ')';
  const button = label => '[...document.querySelectorAll("[role=dialog] button")].find(b => b.textContent.trim() === "' + label + '")';
  const dialog = find('[data-slot=dialog-content]');
  const idle = state + '.status === "idle"';
  const create = async provider => {
    if (!await evaluate('!!document.querySelector("aside")')) {
      await click(find('button[title="会话列表"]'));
      await waitFor('!!document.querySelector("aside") && !document.querySelector("aside").getAnimations().length', '展开手机侧栏');
    }
    await click(find('aside button[title="新建对话"]'));
    const choice = find('[data-provider="' + provider + '"]');
    await waitFor(choice + '?.disabled === false && !' + dialog + '.getAnimations().length', '新建对话的 CLI 选项');
    assert.ok(await evaluate(dialog + '.scrollWidth <= ' + dialog + '.clientWidth + 1'));
    await click(choice);
    await waitFor(choice + '?.getAttribute("aria-pressed") === "true"', '选中 ' + provider);
    await click(button('开始'));
    await waitFor('!' + dialog + ' && ' + state + '.provider === "' + provider + '"', '进入 ' + provider);
    assert.equal(await evaluate(state + '.mode'), 'manual');
    assert.equal(await evaluate(state + '.settings.model'), '');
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
  await create('codex');
  await submit('手机 Codex');
  const id = await evaluate(state + '.sessionId');
  assert.ok(id.startsWith('codex:'));
  await send('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  const settings = find('header button[title^="设置（"]');
  await waitFor('!!document.querySelector("aside") && ' + settings + '.offsetWidth > 0', '切回桌面');
  await click(settings);
  await waitFor('!!document.querySelector("#model") && !' + dialog + '.getAnimations().length', '模型设置');
  assert.equal(await evaluate('!!document.querySelector("#extra-args")'), false);
  await click(find('#model'));
  await send('Input.insertText', { text: 'codex-test-model' });
  await waitFor('document.querySelector("#model")?.value === "codex-test-model"', '输入 Codex 模型');
  await click(button('保存'));
  await waitFor('!' + dialog + ' && ' + state + '.settings.model === "codex-test-model"', '保存 Codex 模型');
  await create('antigravity');
  await submit('桌面 Antigravity');
  const previous = await evaluate('performance.timeOrigin');
  await send('Page.reload');
  await waitFor(() => evaluate('performance.timeOrigin !== ' + previous + ' && ' + state + '.provider === "antigravity" && '
    + state + '.messages.length === 2 && ' + state + '.procAlive').catch(() => false), '刷新恢复 Antigravity');
  assert.equal(await evaluate(state + '.contextWindow'), 8192);
  await submit('再次对话');
  const row = find('[data-session-id="' + id + '"] button[title="手机 Codex"]');
  await waitFor(row + '?.innerText.includes("Codex")', '侧栏的 CLI 名称');
  await click(row);
  await waitFor(state + '.provider === "codex" && ' + state + '.procAlive', '重新打开 Codex');
  assert.equal(await evaluate(state + '.settings.model'), 'codex-test-model');
  await submit('恢复模型');
  assert.equal(await evaluate(state + '.sessionId'), id);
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
};
