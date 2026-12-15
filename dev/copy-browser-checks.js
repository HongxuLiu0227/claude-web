// 复用 cdp-render-guard 的隔离页面，拦截两种复制接口，不触碰系统剪贴板。
'use strict';
const assert = require('node:assert/strict');

module.exports = async function copyBrowserChecks({ cdp, evaluate, waitFor, setMessages }) {
  const question = '给我一条 **示例** 命令';
  const thinking = '第一行\n  第二行';
  const input = { command: 'echo "' + '长'.repeat(150) + '"\necho 结束', description: '仅复制命令' };
  const result = 'a'.repeat(6000) + '\n最后一行\n';
  const code = '  const n = 1;';
  const markdown = '**示例**\n\n```js\n' + code + '\n```';
  await setMessages([
    { key: 41, role: 'user', blocks: [{ type: 'text', text: question }] },
    { key: 42, role: 'assistant', blocks: [
      { type: 'thinking', text: thinking },
      { type: 'text', text: markdown },
      { type: 'tool_use', id: 'example', name: 'Bash', input, result },
      { type: 'text', text: '完成。' },
    ] },
  ]);

  const button = label => `document.querySelector('button[aria-label="${label}"]')`;
  const toggle = "document.querySelector('main [data-virtuoso-scroller] button[aria-expanded]')";
  const wait = (expr, label) => waitFor(() => evaluate(expr), label);
  const copy = async (label, expected) => {
    await wait(`!!${button(label)}`, label + '出现');
    await evaluate(`window.copies = []; ${button(label)}.click()`);
    const feedback = expected === null ? '复制失败' : '已复制';
    await wait(`${button(label)}?.querySelector('[role=status]')?.textContent.includes('${feedback}')`, label + feedback);
    assert.deepEqual(await evaluate('window.copies'), expected === null ? [] : [expected], label);
  };

  await evaluate(`Object.defineProperty(navigator, 'clipboard', {
    configurable: true, writable: true, value: { writeText: async text => { window.copies.push(text); } }
  }); document.execCommand = () => false; true`);
  try {
    await copy('复制消息', question);
    await copy('复制思考过程', thinking);
    await copy('复制命令', input.command);
    assert(await evaluate(`document.querySelector('details.think').open === false &&
      ${toggle}.getAttribute('aria-expanded') === 'false'`), '复制不展开思考或工具');
    await copy('复制回复', markdown + '\n\n完成。');
    await copy('复制代码', code);
    await evaluate(`${toggle}.click()`);
    await copy('复制输入', JSON.stringify(input, null, 2));
    await copy('复制输出', result);
    assert(await evaluate(`${toggle}.getAttribute('aria-expanded') === 'true' &&
      document.body.innerText.includes('展开全部') && !document.body.innerText.includes('最后一行')`), '复制完整输出不展开截断部分');
    console.log('✅ 复制保留正文、代码、思考、命令、输入与完整输出，各按钮互不干扰');

    await evaluate(`navigator.clipboard.writeText = async () => { throw new Error('拒绝复制'); }; true`);
    await copy('复制代码', null);
    await evaluate(`${toggle}.click(); navigator.clipboard = undefined;
      document.execCommand = cmd => {
        if (cmd !== 'copy') return false;
        const field = document.activeElement;
        window.copies.push(field.value.slice(field.selectionStart, field.selectionEnd));
        return true;
      }; true`);
    await cdp('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
    await wait(`!document.querySelector('aside') && [${button('复制思考过程')}, ${button('复制命令')}].every(b => {
      const r = b.getBoundingClientRect();
      return r.left >= 0 && r.right <= innerWidth && b.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2));
    })`, '375px 下折叠卡片的复制按钮可点击');
    await evaluate("document.querySelector('textarea').focus()");
    await copy('复制命令', input.command);
    assert(await evaluate(`document.querySelectorAll('textarea').length === 1
      && document.activeElement === document.querySelector('textarea') && document.activeElement.value === '保留草稿'`));
    console.log('✅ 复制被拒时提示失败，手机缺少剪贴板接口时可回退复制且保留草稿');
  } finally {
    await evaluate('delete navigator.clipboard; delete document.execCommand; delete window.copies');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1440, height: 1200, deviceScaleFactor: 1, mobile: false });
    await wait("!!document.querySelector('aside')", '恢复桌面侧栏');
  }
};
