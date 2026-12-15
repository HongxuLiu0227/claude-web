'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { isDeepStrictEqual: same } = require('node:util');
const { createRoots } = require('../server/folders');

exports.checkRoots = function checkRoots(home, cwd, custom, check) {
  const desktop = path.join(home, 'Desktop');
  const documents = path.join(home, 'Documents');
  fs.mkdirSync(desktop);
  const entries = (configured, project = cwd) => createRoots(configured, home, project)
    .map(root => [root.label, root.path]);
  check('缺失的默认入口会跳过，仍可选启动项目',
    same(entries(), [['桌面', desktop], ['启动项目', cwd]]));
  fs.mkdirSync(documents);
  const common = [['桌面', desktop], ['文稿', documents]];
  check('默认目录依次为桌面、文稿和启动项目',
    same(entries(), [...common, ['启动项目', cwd]]));
  check('在桌面启动时只列出一个桌面入口', same(entries(undefined, desktop), common));
  check('显式配置不追加任何默认目录',
    same(entries([custom]), [[path.basename(custom), custom]]));
  check('相对路径和用户主目录可作为自选入口，重复目录只出现一次',
    same(entries(['~/Desktop', '.', cwd]), [['Desktop', desktop], [path.basename(cwd), cwd]]));
};

/* 目录全部建在测试服务的临时目录里，包括用于验证链接过滤的目标。 */
exports.checkFolders = async function checkFolders({ local, remote, TOKEN, roots, check }) {
  const post = async (body, base = remote, auth = true) => {
    const headers = { 'Content-Type': 'application/json' };
    if (auth) headers.Authorization = 'Bearer ' + TOKEN;
    const res = await fetch(base + '/api/folders', { method: 'POST', headers, body: JSON.stringify(body) });
    return { status: res.status, cache: res.headers.get('cache-control'), ...await res.json() };
  };
  const refused = r => r.status >= 400 && r.status < 500 && !!r.error && !r.path && !r.folders;
  check('未登录无法读取目录列表', (await post({}, remote, false)).status === 401);
  check('本机模式保留系统选择器，禁用远程目录接口', (await post({}, local)).status === 403);

  const listing = await post({});
  const [first, second] = roots.map(p => listing.roots?.find(r => r.path === p));
  check('重复指定的目录去重，显式指定的两个根目录替换默认列表',
    listing.status === 200 && listing.roots?.length === 2 && first?.label && second?.label
      && first.id && second.id && first.id !== second.id);
  if (!first || !second) return;
  const list = (parts, opts = {}) => post({ rootId: first.id, parts, ...opts });
  const pickedRoot = await list([], { select: true });
  check('可以直接选择根目录，不要求先选子目录',
    pickedRoot.status === 200 && pickedRoot.path === first.path && !pickedRoot.folders);

  const project = '中文 项目';
  const nested = [project, '模块 [AbC]'];
  const target = path.join(first.path, ...nested);
  fs.mkdirSync(target, { recursive: true });
  fs.mkdirSync(path.join(first.path, project, 'ABC'));
  fs.mkdirSync(path.join(first.path, '.隐藏'));
  fs.writeFileSync(path.join(first.path, '说明.txt'), '仅列目录');
  fs.symlinkSync(target, path.join(first.path, '快捷方式'), process.platform === 'win32' ? 'junction' : 'dir');
  const top = await list([]);
  check('逐层列出普通目录，跳过文件、隐藏目录和链接，响应不缓存',
    top.status === 200 && top.path === first.path && top.total === 1 && same(top.folders, [project])
      && top.cache === 'no-store' && listing.cache === 'no-store');
  check('选择与浏览都只接受普通子目录',
    refused(await list(['快捷方式'], { select: true })) && refused(await list(['.隐藏']))
      && refused(await list(['说明.txt'], { select: true })));
  const result = await list([project], { query: '[abc]' });
  check('目录筛选对本层按字面匹配，忽略大小写且保留原目录名',
    result.status === 200 && result.total === 1 && same(result.folders, [nested[1]]));
  const empty = await list(nested);
  const selected = await list(nested, { select: true });
  check('含空格和中文的空目录可进入、可选择，返回原路径',
    empty.status === 200 && empty.path === target && empty.total === 0 && same(empty.folders, [])
      && empty.nextOffset === null && selected.status === 200 && selected.path === target);
  fs.renameSync(target, target + '-移动后');
  check('列表加载后目录被移走，确认选择时明确提示失效', refused(await list(nested, { select: true })));

  const invalid = await Promise.all([
    post({ rootId: '未配置目录', parts: [] }), list(project), list([1]),
    list([], { query: true }), list([], { offset: -1 }), list([], { offset: 1.5 }),
  ]);
  check('不存在的根目录、错误的路径或分页筛选参数被拒绝', invalid.every(refused));

  const names = Array.from({ length: 103 }, (_, index) => 'app' + (index + 1));
  for (const name of [...names].reverse()) fs.mkdirSync(path.join(second.path, name));
  const page = { rootId: second.id, parts: [] };
  const head = await post(page);
  const tail = await post({ ...page, offset: head.nextOffset });
  check('切换根目录后按名称自然排序，每页至多 100 项，跨页无重复或遗漏',
    head.path === second.path && head.total === names.length && head.nextOffset === 100
      && head.folders?.length === 100 && tail.nextOffset === null && same(head.folders.concat(tail.folders), names));
  const filtered = await post({ ...page, query: 'APP103' });
  check('先筛选再分页，能找到末页的目录',
    filtered.total === 1 && same(filtered.folders, ['app103']) && filtered.nextOffset === null);
};
