'use strict';
/* 访问控制：
 *  1. 密码登录换会话 Cookie（HttpOnly，7 天有效）——浏览器主路径
 *  2. Bearer / query 令牌（兼容旧用法与脚本调用）
 *  3. 登录失败限流：每 IP 连续 5 次失败锁 60 秒，防在线爆破
 *
 * 密码来源：--password 参数 > CLAUDE_WEB_PASSWORD 环境变量 > 启动时随机 token
 * （随机 token 同时充当密码，日志里打印；本机自动打开的 URL 仍带 token 免登录）。 */
const crypto = require('crypto');
const { isIP } = require('net');
const { TOKEN, TRUST_PROXY } = require('./config');

const COOKIE_NAME = 'cw_sid';
const SESSION_TTL = 7 * 24 * 3600e3; // 7 天

/* 会话表：sid -> expiresAt（内存存储，重启失效） */
const sessions = new Map();
/* sid -> Set<ws>：该会话建立的 WebSocket 连接，登出时一并撤销 */
const sessionClients = new Map();

/* 每小时清扫过期会话，避免内存只增不减 */
const sweeper = setInterval(() => {
  const now = Date.now();
  for (const [sid, exp] of sessions) {
    if (now > exp) destroySession(sid);
  }
}, 3600e3);
if (sweeper.unref) sweeper.unref();

function createSession() {
  const sid = crypto.randomBytes(24).toString('base64url');
  sessions.set(sid, Date.now() + SESSION_TTL);
  return sid;
}

function checkSession(sid) {
  if (!sid) return false;
  const exp = sessions.get(sid);
  if (!exp) return false;
  if (Date.now() > exp) { sessions.delete(sid); return false; }
  return true;
}

/** 登记某会话的 WS 连接（登出时统一关闭） */
function trackSessionClient(sid, ws) {
  if (!sid) return;
  let set = sessionClients.get(sid);
  if (!set) { set = new Set(); sessionClients.set(sid, set); }
  set.add(ws);
  ws.on('close', () => {
    set.delete(ws);
    if (!set.size) sessionClients.delete(sid);
  });
}

function destroySession(sid) {
  sessions.delete(sid);
  // 登出必须同时撤销该会话已建立的 WebSocket，否则通道存活到自然断开
  const set = sessionClients.get(sid);
  if (set) {
    for (const ws of set) { try { ws.close(); } catch { /* ignore */ } }
    sessionClients.delete(sid);
  }
}

/* 登录限流 */
const MAX_FAILS = 5;
const LOCK_MS = 60e3;
const attempts = new Map(); // ip -> { fails, lockedUntil }

function loginAllowed(ip) {
  const a = attempts.get(ip);
  return !(a && a.lockedUntil && Date.now() < a.lockedUntil);
}
function loginFailed(ip) {
  const a = attempts.get(ip) || { fails: 0, lockedUntil: 0 };
  a.fails++;
  if (a.fails >= MAX_FAILS) { a.lockedUntil = Date.now() + LOCK_MS; a.fails = 0; }
  attempts.set(ip, a);
}
function loginSucceeded(ip) {
  attempts.delete(ip);
}

function validIp(value) {
  if (typeof value !== 'string') return '';
  const ip = value.trim();
  if (ip.includes('%')) return ''; // 转发头不接受带网卡作用域的 IPv6 地址
  const version = isIP(ip);
  if (!version) return '';
  // 同一 IPv6 的不同大小写/缩写不能产生多个限流计数。
  return version === 6 ? new URL(`http://[${ip}]/`).hostname.slice(1, -1) : ip;
}

/** 客户端 IP：只接受已配置且由回环地址连接的代理。
 * Cloudflare 模式优先使用其覆盖的 CF-Connecting-IP；其他本机代理必须覆盖 XFF
 * 或在最右端追加它看到的客户端地址。左侧内容可由访问者伪造，不能用于限流。
 * 多层代理需由最后一层规范化头部；此处不自动信任任意长度的代理链。 */
function clientIp(req) {
  const peer = req.socket.remoteAddress || '';
  const isLoopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  if (!isLoopback || TRUST_PROXY === 'none') return peer;
  if (TRUST_PROXY === 'cloudflare') {
    const cfIp = validIp(req.headers['cf-connecting-ip']);
    if (cfIp) return cfIp;
  }
  const xff = req.headers['x-forwarded-for'];
  const hops = typeof xff === 'string' ? xff.split(',').map((hop) => hop.trim()).filter(Boolean) : [];
  // 末跳无效时回退到连接地址，不能继续向左寻找攻击者提供的有效 IP。
  return validIp(hops[hops.length - 1]) || peer;
}

function parseCookies(req) {
  const out = {};
  for (const part of String(req.headers.cookie || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) {
      const k = part.slice(0, i).trim();
      const v = part.slice(i + 1).trim();
      // 畸形百分号编码（%zz 等）会让 decodeURIComponent 抛异常——未登录请求也能触发
      try { out[k] = decodeURIComponent(v); } catch { out[k] = v; }
    }
  }
  return out;
}

function safeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false;
  const ha = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hb = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(ha, hb);
}

function validToken(t) {
  return safeEqual(t, TOKEN);
}

/** 校验 WebSocket 升级请求的 Origin，防跨站 WebSocket 劫持（CSWSH）。
 * 非浏览器客户端（无 Origin 头）放行；浏览器请求必须与 Host（或已信任代理的 X-Forwarded-Host）一致。 */
function allowedWsOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  let originHost = '';
  try { originHost = new URL(origin).host.toLowerCase(); } catch { return false; }
  const host = String(req.headers.host || '').toLowerCase();
  if (host && originHost === host) return true;
  const peer = req.socket.remoteAddress || '';
  const isLoopback = peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1';
  if (isLoopback && TRUST_PROXY !== 'none' && typeof req.headers['x-forwarded-host'] === 'string') {
    const xfh = req.headers['x-forwarded-host'].split(',').map((s) => s.trim().toLowerCase()).filter(Boolean).pop();
    if (xfh && originHost === xfh) return true;
  }
  return false;
}

/** API 鉴权中间件：会话 Cookie 或 Bearer/query 令牌，二选一通过即可 */
function auth(req, res, next) {
  if (checkSession(parseCookies(req)[COOKIE_NAME])) return next();
  const header = req.headers.authorization || '';
  const t = req.query.token || (header.startsWith('Bearer ') ? header.slice(7) : '');
  if (validToken(t)) return next();
  return res.status(401).json({ error: 'unauthorized' });
}

module.exports = {
  auth, createSession, checkSession, destroySession, trackSessionClient,
  loginAllowed, loginFailed, loginSucceeded, clientIp,
  parseCookies, safeEqual, validToken, allowedWsOrigin, COOKIE_NAME,
};
