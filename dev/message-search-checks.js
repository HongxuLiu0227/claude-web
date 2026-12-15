'use strict';

// 使用真实搜索接口和长短两份模拟转录，命中位置远离列表末尾，不能靠打开会话时默认贴底通过。
module.exports = async function messageSearchChecks({
  evaluate, waitFor, check, click, send_, appendHistory, holdResponse, draftValue,
}) {
  const state = 'window.__cw.useStore.getState()';
  const find = selector => `document.querySelector('${selector}')`;
  const press = selector => click(find(selector));
  const input = find('aside input[aria-label="搜索消息"]');
  const hits = 'document.querySelectorAll("aside [data-search-hit]")';
  const hit = key => `aside button[data-search-hit="${key}"]`;
  const target = find('main [data-search-target]');
  const scroll = find('main [data-virtuoso-scroller]');
  const bottom = 'button[title="回到底部"]';
  const search = text => evaluate(`(() => {
    const el = ${input};
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(el, ${JSON.stringify(text)});
    el.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  const visible = (id, text) => `(() => {
    const el = ${target};
    if (${state}.sessionId !== '${id}' || !el?.textContent.includes('${text}')) return false;
    const r = el.getBoundingClientRect(), view = ${scroll}.getBoundingClientRect();
    return !!el.innerText && r.height > 0 && r.top >= view.top - 1 && r.bottom <= view.bottom + 1;
  })()`;

  const keyword = '图谱 V2.1[Fast]';
  appendHistory('search-single', 'user', '海边旅行');
  appendHistory('search-single', 'assistant', Array.from({ length: 48 }, (_, i) =>
    i === 23 ? '第 24 段 · 目的地是**海盐**小镇。' : `第 ${i + 1} 段 · 沿着海岸线前行，记下沿途的风景。`
  ).join('\n\n'));
  appendHistory('search-short', 'user', '短篇笔记');
  appendHistory('search-short', 'assistant', '短篇摘要 ' + keyword);
  appendHistory('search-long', 'user', '长篇手册');
  for (let i = 1; i <= 112; i++) {
    // 18 和 65 分别命中用户与助手消息。72 仅会在错误地按正则匹配时出现。
    const text = i === 18 || i === 65 ? keyword : i === 72 ? '图谱 V2x1F' : i >= 76 && i <= 110 ? '翻页样本'
      : i === 49 ? '开头段落\n\n'.repeat(70) + '从**长文中间**定位\n\n' + '后续段落\n\n'.repeat(50) : '';
    appendHistory('search-long', i % 2 ? 'assistant' : 'user', `第${i}段 ${text}`);
  }
  await waitFor(`${state}.sessions.some(s => s.id === 'search-long' && s.msgs === 56)`, '搜索长记录进入列表');
  await press('aside [data-session-id="search-short"] button[title="会话操作"]');
  await waitFor(`!!${find('[role=menuitem][title="收藏会话"]')}`, '收藏短记录菜单');
  await press('[role=menuitem][title="收藏会话"]');
  await waitFor(`${state}.sessions.find(s => s.id === 'search-short')?.favorite && !document.querySelector('[role=menu]')`, '短记录已收藏');
  await press('aside button[title="搜索消息"]');
  await waitFor(`!!${input}`, '切换到消息搜索');

  await search('翻页样本');
  const more = `[...document.querySelectorAll('aside button')].find(b => b.textContent.includes('加载更多'))`;
  await waitFor(`${hits}.length === 30 && !!${more}`, '搜索结果首屏');
  await click(more);
  await waitFor(`${hits}.length === 35`, '加载下一页');
  check('搜索翻页按消息倒序追加，无重复或遗漏', await evaluate(`[...${hits}].every(
    (el, i) => el.dataset.searchHit === 'search-long:' + (110 - i)) && !${more}`));

  // 延迟第一份响应体，直到第二个关键词的空结果已经显示。
  await holdResponse('/api/sessions/search');
  await search('短篇摘要');
  await waitFor('!!window.__release', '旧搜索请求已返回');
  await search('不会命中的关键字');
  const empty = "document.querySelector('aside').innerText.includes('没有匹配的消息')";
  await waitFor(empty, '新搜索结果为空');
  await evaluate('window.__release()');
  check('迟到的旧搜索不能覆盖新搜索的空结果', await evaluate(`${empty} && !${hits}.length`));

  await search(keyword.toLowerCase());
  await waitFor(`${hits}.length === 3`, '跨会话命中三条消息');
  check('中英文混合搜索按字面匹配，片段保留原文大小写和会话标题', await evaluate(`[...${hits}].every(el =>
    el.querySelector('mark')?.textContent === '${keyword}' && el.textContent.includes(
      el.dataset.searchHit.startsWith('search-short:') ? '短篇笔记' : '长篇手册'))`));
  await press('aside button[title="只看收藏"]');
  await waitFor(`${hits}.length === 1`, '只看收藏的消息');
  check('收藏筛选作用于消息搜索', await evaluate(`!!${find(hit('search-short:1'))}`));
  await press('aside button[title="全部会话"]');
  await waitFor(`${hits}.length === 3`, '恢复全部搜索结果');

  await search('长文中间');
  await waitFor(`!!${find(hit('search-long:49'))}`, '长回复命中');
  await press(hit('search-long:49'));
  const middleVisible = `(() => {
    const mark = ${target}?.querySelector('strong');
    if (!mark || mark.textContent !== '长文中间' || !mark.innerText) return false;
    const r = mark.getBoundingClientRect(), view = ${scroll}.getBoundingClientRect();
    return ${target}.innerText && r.top >= view.top && r.bottom <= view.bottom
      && CSS.highlights?.get('search-match')?.values().next().value?.toString() === '长文中间';
  })()`;
  await waitFor(middleVisible, '一条超长回复中间的匹配段落可见');
  await search(keyword.toLowerCase());
  await waitFor(`${hits}.length === 3`, '继续检索历史');
  check('超长 Markdown 回复中的命中词高亮可见，重新搜索不改变阅读位置', await evaluate(middleVisible));

  await press(hit('search-long:18'));
  await waitFor(`${visible('search-long', '第18段')} && !!${find(bottom)}`, '跳转到长会话早期消息');
  await press(bottom);
  await waitFor(`${scroll}.innerText.includes('第112段') && !${find(bottom)}`, '回到底部');
  await press(hit('search-long:65'));
  await waitFor(`${visible('search-long', '第65段')} && !!${find(bottom)}`, '同一会话定位到另一条消息');
  await evaluate("document.querySelector('textarea').focus()");
  await send_('Input.insertText', { text: '跨搜索保留草稿' });
  check('回到底部后还能重新定位，输入草稿时未被拉回末尾',
    await evaluate(`${visible('search-long', '第65段')} && ${scroll}.scrollTop + ${scroll}.clientHeight < ${scroll}.scrollHeight - 500`));

  const tap = async selector => {
    let point;
    await waitFor(async () => {
      point = await evaluate(`(() => {
        const el = ${find(selector)};
        if (!el || el.disabled || el.closest('aside')?.getAnimations().some(a => a.playState === 'running')) return;
        const r = el.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2;
        if (el.contains(document.elementFromPoint(x, y))) return { x, y };
      })()`);
      return point;
    }, '手机触摸 ' + selector);
    await send_('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [point] });
    await send_('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  };
  await send_('Emulation.setTouchEmulationEnabled', { enabled: true });
  await send_('Emulation.setDeviceMetricsOverride', { width: 375, height: 812, deviceScaleFactor: 1, mobile: true });
  await waitFor("!document.querySelector('aside')", '切换到手机侧栏');
  await tap('button[title="会话列表"]');
  await waitFor(`!!${input}`, '手机搜索框');
  await search('海盐');
  await tap(hit('search-single:1'));
  await waitFor(`(() => {
    const mark = ${target}?.querySelector('strong');
    if (${find('aside')} || mark?.innerText !== '海盐') return false;
    const r = mark.getBoundingClientRect(), view = ${scroll}.getBoundingClientRect();
    return r.top >= view.top && r.bottom <= view.bottom;
  })()`, '手机定位到单条长回复第 24 段');
  await tap(bottom);
  await waitFor(`${scroll}.innerText.includes('第 48 段') && !${find(bottom)}`, '长回复返回末段');
  check('手机单条长回复定位后可以直接回到末段',
    await evaluate(`${scroll}.scrollHeight - ${scroll}.scrollTop - ${scroll}.clientHeight < 6`));
  await tap('button[title="会话列表"]');
  await waitFor(`!!${input}`, '再次打开手机搜索框');
  await search(keyword.toLowerCase());
  await tap(hit('search-short:1'));
  await waitFor(`!${find('aside')} && ${visible('search-short', '短篇摘要')}`, '点搜索结果收起抽屉并定位短记录');
  check('手机打开另一条搜索结果，草稿没有串到短会话', (await draftValue()) === '');
  await tap('button[title="会话列表"]');
  await tap(hit('search-long:18'));
  await waitFor(`!${find('aside')} && ${visible('search-long', '第18段')}`, '再次打开抽屉后从原搜索结果返回');
  check('手机保留查询结果，切回长会话仍有原草稿', (await draftValue()) === '跨搜索保留草稿');

  await send_('Emulation.setTouchEmulationEnabled', { enabled: false });
  await send_('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
  await waitFor(`!!${input}`, '回到桌面侧栏');
  await press('aside button[title="搜索会话"]');
  await waitFor("document.querySelector('aside').innerText.includes('没有匹配的会话')", '切回按会话查询');
  check('切换搜索范围保留关键词，正文命中不混入标题结果',
    await evaluate(`${find('aside input[aria-label="搜索会话"]')}.value === '${keyword.toLowerCase()}' && !${hits}.length`));
  await press('aside button[aria-label="清空搜索"]');
  await waitFor(`!!${find('aside [data-session-id="guard-a"]')}`, '清空搜索恢复列表');
};
