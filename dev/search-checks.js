'use strict';
const fs = require('node:fs');
const path = require('node:path');

module.exports = async function checkSearch({ BASE, TOKEN, FAKE_CLAUDE_HOME, AUDIT_LOG, check, get }) {
  const post = async (body, endpoint = 'sessions/search', auth = true) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = 'Bearer ' + TOKEN;
    const res = await fetch(BASE + '/api/' + endpoint, { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, cache: res.headers.get('cache-control'), ...await res.json() };
  };
  const search = (query, options) => post({ query, ...options });
  check('消息搜索需要登录', (await post({ query: 'test' }, undefined, false)).status === 401);
  const invalid = [{}, { query: ' \t ' }, { query: 3 }, { query: 'a'.repeat(121) },
    { query: 'a', offset: -1 }, { query: 'a', offset: 1.5 }, { query: 'a', favoritesOnly: 'false' }];
  const responses = await Promise.all(invalid.map(body => post(body)));
  check('搜索校验关键词、收藏和分页参数', responses.every(r => r.status === 400));

  const root = path.join(FAKE_CLAUDE_HOME, 'projects');
  const make = (dir, id, records, time) => {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
    const file = path.join(root, dir, id + '.jsonl');
    fs.writeFileSync(file, records.map(o => JSON.stringify({ sessionId: id, cwd: '/search', ...o })).join('\r\n'));
    fs.utimesSync(file, time, time);
    return file;
  };
  const user = content => ({ type: 'user', message: { content } });
  const ai = (id, ...content) => ({ type: 'assistant', message: { id, content } });
  const text = text => ({ type: 'text', text });
  const ts = '2026-04-03T02:01:00Z';
  const name = 'search-a';
  const phrase = '查找[AbC]+.*';
  const query = '查找[abc]+.*';
  const hide = 'HiddenOnly426';
  const file = make('find', name, [
    { type: 'ai-title', aiTitle: '检索测试' },
    { ...user(hide), isMeta: true }, { ...ai('side', text(hide)), isSidechain: true },
    { type: 'system', subtype: 'compact_boundary' },
    user([{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: hide } }]),
    ai('tool', { type: 'thinking', thinking: hide }, { type: 'tool_use', id: 't', input: { data: hide } }),
    user([{ type: 'tool_result', tool_use_id: 't', content: hide }]),
    { type: 'system', subtype: 'error', message: hide },
    user('🚀'.repeat(70001) + phrase + '测试'.repeat(80)),
    { ...ai('reply', text('开头'), text('code: ' + phrase)), timestamp: ts },
    ai('reply', text('重复 ' + phrase)),
  ], 200);
  make('find', 'search-b', [user([text('较早的 ' + phrase)])], 100);
  make('find', 'ambiguous', [user(phrase)], 300);
  make('other', 'ambiguous', [user(phrase)], 300);
  make('other', 'search-mismatch', [{ ...user(phrase), sessionId: 'not-this' }], 300);
  const found = await search('  ' + query + '  ');
  check('按更新时间与消息位置倒序，合并助手分块后每条消息只命中一次，跳过冲突',
    found.status === 200 && found.hits.map(h => h.id + ':' + h.index).join() === 'search-a:5,search-a:4,search-b:0'
    && found.skipped >= 3 && !found.hasMore);
  const [a, b, c] = found.hits;
  const detail = JSON.parse((await get('/api/session?id=' + name + '&recordKey=' + a.recordKey)).body);
  check('多字节分块、末行无换行、大小写和正则特殊符号按原文匹配，定位与回放一致',
    a.title === '检索测试' && a.cwd === '/search' && a.match === phrase && a.before === 'code: ' && a.after === ''
    && a.role === 'assistant' && a.ts === ts && b.ts === null && b.role === 'user'
    && [a, b].every(h => detail.items[h.index].blocks.some(x => x.text?.includes(h.match))));
  check('搜索仅返回有限上下文，响应不缓存，不写关键词日志',
    found.cache === 'no-store' && b.before.startsWith('…🚀') && b.after.endsWith('…')
    && JSON.stringify(found).length < 2000 && !fs.readFileSync(AUDIT_LOG, 'utf8').includes(query));
  check('不搜索系统、元信息、旁支、思考、工具和图片数据', !(await search(hide)).hits.length);

  const ref = { id: c.id, recordKey: c.recordKey };
  await post({ ...ref, favorite: true }, 'session/flags');
  await post({ ...ref, title: '收藏后修改' }, 'session/rename');
  const favorite = await search(query, { favoritesOnly: true });
  check('已有搜索缓存时仍读取最新收藏和自定义标题',
    favorite.hits.length === 1 && favorite.hits[0].title === '收藏后修改' && favorite.hits[0].id === c.id);
  await post({ ...ref, favorite: false }, 'session/flags');
  check('取消收藏后搜索范围立即更新', !(await search(query, { favoritesOnly: true })).hits.length);

  fs.appendFileSync(file, '\n{bad\n' + JSON.stringify(user('追加探针')) + '\n');
  check('跳过坏行，追加消息立即可搜', (await search('追加探针')).hits[0]?.index === 6);
  fs.writeFileSync(file, JSON.stringify(user('改写探针')));
  check('重写后旧消息不再命中', (await search('改写探针')).hits[0]?.index === 0 && !(await search('追加探针')).hits.length);
  fs.unlinkSync(file);
  check('删除后不返回缓存结果', !(await search('改写探针')).hits.length);

  const key = '全局分页测试';
  make('find', 'search-pages', Array.from({ length: 32 }, (_, i) => user(key + i)), 300);
  const [page1, page2, last] = await Promise.all([search(key), search(key, { offset: 30 }), search(key, { offset: 32 })]);
  check('并发分页按请求分别返回，跨页不重不漏，末页标志正确',
    page1.hasMore && page1.hits.length === 30 && !page2.hasMore && page2.hits.length === 2
    && !last.hasMore && !last.hits.length && [...page1.hits, ...page2.hits].every((h, i) => h.index === 31 - i));
};
