#!/usr/bin/env node
/**
 * Dot-super · 本地对话记录与子代理聊天
 *
 * - 前端：public/ 下的静态页面（无外部依赖、无 CDN）。
 * - 后端：本文件；通过 dot 主代理提示词通道（dot_subagent_server.cjs）
 *   让 dot 主代理启动指定的子代理。
 * - 会话：data/sessions/<id>.json；人类可读记录：data/records/<id>.md。
 * - 图片：data/records/media/<id>/...，同时保留在会话 JSON 中供页面直接显示。
 *
 * 默认读取 ~/.codex/auth.json；可用 CHATGPT_ACCESS_TOKEN / CHATGPT_ACCOUNT_ID
 * 或 CODEX_AUTH_PATH 覆盖。令牌不会发送到浏览器。
 */

import http from 'node:http';
import { createUpdateService } from './updates.mjs';
import {plan,finish} from './memory.mjs';
import contextTools from './public/context.js';
import fs from 'node:fs';
import { createCatalog } from './catalog.mjs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = __dirname;
const PUBLIC_DIR = path.join(__dirname, 'public');
const DATA_DIR = path.join(__dirname, 'data');
const SESSIONS_DIR = path.join(DATA_DIR, 'sessions');
const RECORDS_DIR = path.join(DATA_DIR, 'records');
const MEDIA_DIR = path.join(RECORDS_DIR, 'media');
const LOGS_DIR = path.join(__dirname, 'logs');
const UI_PORT = Number(process.env.UI_PORT || 8790);
const HOST = '127.0.0.1';
let DOT_PORT = Number(process.env.DOT_PORT || 8802);
let DOT_URL = `http://127.0.0.1:${DOT_PORT}`;
const APP_NAME = 'Dot-super';
const updates = createUpdateService();
const MAX_BODY = 40 * 1024 * 1024;
const restartFile = path.join(LOGS_DIR, 'restart.lock');
// The launcher checks for active jobs again after taking this short lease.
function restarting() {
  const lock = fs.statSync(restartFile,{throwIfNoEntry:false});
  return !!lock && Date.now() - lock.mtimeMs < 60000;
}
function writable() {
  if (restarting()) throw Object.assign(new Error('服务正在重启，请稍后再发送。'),{status:503});
}

const MODEL_CHOICES = [
  { id: 'gpt-6.3-astra', label: 'GPT‑6.3 Astra' },
  { id: 'gpt-6.2-sol', label: 'GPT‑6.2 Sol' },
  { id: 'gpt-6.2-astra', label: 'GPT‑6.2 Astra' },
  { id: 'gpt-6-astra', label: 'GPT‑6 Astra' },
  { id: 'gpt-6.1-sol', label: 'GPT‑6.1 Sol' },
  { id: 'gpt-6.1-terra', label: 'GPT‑6.1 Terra' },
  { id: 'gpt-6-sol', label: 'GPT‑6 Sol' },
  { id: 'gpt-6-luna', label: 'GPT‑6 Luna' },
  { id: 'gpt-5.6-sol', label: 'GPT‑5.6 Sol' },
  { id: 'gpt-5.6-terra', label: 'GPT‑5.6 Terra' },
  { id: 'gpt-5.6-luna', label: 'GPT‑5.6 Luna' },
];
const EFFORT_CHOICES = [
  { id: 'low', label: 'Low · 轻' },
  { id: 'medium', label: 'Medium · 中' },
  { id: 'high', label: 'High · 高' },
  { id: 'xhigh', label: 'XHigh · 极高' },
  { id: 'max', label: 'Max · 深入' },
  { id: 'ultra', label: 'Ultra · 极限' },
];
const MODEL_IDS = new Set(MODEL_CHOICES.map((m) => m.id));
const EFFORT_IDS = new Set(EFFORT_CHOICES.map((e) => e.id));
const DEFAULT_MODEL = MODEL_IDS.has(process.env.DEFAULT_SUBAGENT_MODEL || '')
  ? process.env.DEFAULT_SUBAGENT_MODEL
  : 'gpt-6.3-astra';
const DEFAULT_EFFORT = EFFORT_IDS.has(process.env.DEFAULT_SUBAGENT_EFFORT || '')
  ? process.env.DEFAULT_SUBAGENT_EFFORT
  : 'low';
const DEFAULT_COUNT = 1;

for (const d of [PUBLIC_DIR, DATA_DIR, SESSIONS_DIR, RECORDS_DIR, MEDIA_DIR, LOGS_DIR]) {
  fs.mkdirSync(d, { recursive: true });
}

function loadLocalRoom() {
  const file = path.join(ROOT_DIR, 'config.local.json');
  let config = {};
  if (fs.existsSync(file)) {
    try {
      config = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/,''));
    } catch {
      unavailableReason = 'config.local.json 格式有误，请检查 JSON 并重新启动。';
      return null;
    }
  }
  const roomId = (process.env.DOT_ROOM_ID || String(config?.roomId || '')).trim();
  const deviceId = (process.env.OAI_DID || String(config?.deviceId || '')).trim();
  if (!/^[a-zA-Z0-9_-]{8,128}$/.test(roomId)) {
    unavailableReason = '请在 config.local.json 中填写自己的 roomId，保存后重启服务。';
    return null;
  }
  if (deviceId && !/^[a-zA-Z0-9._-]{1,150}$/.test(deviceId)) {
    unavailableReason = '请检查 config.local.json 中的 deviceId，或留空后重启。';
    return null;
  }
  return { roomId, deviceId };
}

function loadCredentials() {
  let token = process.env.CHATGPT_ACCESS_TOKEN || '';
  let accountId = process.env.CHATGPT_ACCOUNT_ID || '';
  if (!token || !accountId) {
    const authPath = process.env.CODEX_AUTH_PATH || path.join(os.homedir(), '.codex', 'auth.json');
    try {
      const auth = JSON.parse(fs.readFileSync(authPath, 'utf8'));
      token = token || auth.tokens?.access_token || '';
      accountId = accountId || auth.tokens?.account_id || '';
    } catch (e) {
      // handled below
    }
  }
  if (!token || !accountId) {
    console.error('未找到 ChatGPT 登录信息。请设置 CHATGPT_ACCESS_TOKEN / CHATGPT_ACCOUNT_ID，或保持 ~/.codex/auth.json 可用。');
    return null;
  }
  return { token, accountId };
}
const dotTimeout = Number(process.env.DOT_TIMEOUT_MS || 240000);
if (!Number.isInteger(dotTimeout) || dotTimeout <= 0 || dotTimeout > 2147000000) {
  throw new Error('请检查 DOT_TIMEOUT_MS');
}
let unavailableReason = '';

/* -------------------------------------------------------------------------- */
/* dot 主代理提示词 → 子代理 后端（子进程）                                     */
/* -------------------------------------------------------------------------- */

let dotChild = null;
let bridgeKey = '';
let externalBridge = false;
let dotLogFd = null;

function spawnDotBackend() {
  const local = loadLocalRoom();
  if (!local) return;
  const credentials = loadCredentials();
  if (!credentials) {
    unavailableReason = '未找到本机登录信息，登录后请重新启动。';
    return;
  }
  const script = process.env.DOT_SERVER_SCRIPT || path.join(ROOT_DIR, 'dot_subagent_server.cjs');
  if (!fs.existsSync(script)) {
    unavailableReason = '未找到 Dot 桥接脚本，请检查路径后重启。';
    console.error('未找到 Dot 桥接脚本。');
    return;
  }
  bridgeKey = crypto.randomBytes(32).toString('hex');
  dotLogFd = fs.openSync(path.join(LOGS_DIR, 'dot-subagent.log'), 'a');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(PATH|SystemRoot|WINDIR|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LANG|LC_ALL|TZ|NODE_EXTRA_CA_CERTS|HTTPS?_PROXY|NO_PROXY|NODE_USE_ENV_PROXY)$/i.test(name))),
    DOT_ROOM_ID: local.roomId,
    OAI_DID: local.deviceId,
    CHATGPT_ACCESS_TOKEN: credentials.token,
    CHATGPT_ACCOUNT_ID: credentials.accountId,
    PORT: String(DOT_PORT),
    HOST: '127.0.0.1',
    DOT_LOCAL_UI: '1',
    DOT_SUBAGENT_MODEL: DEFAULT_MODEL,
    DOT_SUBAGENT_EFFORT: DEFAULT_EFFORT,
    DOT_NESTED_MAIN: process.env.DOT_NESTED_MAIN || '',
    DOT_TIMEOUT_MS: process.env.DOT_TIMEOUT_MS || '240000',
    SERVER_API_KEY: bridgeKey,
  };
  dotChild = spawn(process.execPath, [script], {
    cwd: ROOT_DIR,
    env,
    stdio: ['ignore', dotLogFd, dotLogFd],
  });
  dotChild.on('error', err => {
    unavailableReason = 'Dot 启动失败，请检查日志后重启。';
    console.error('[dot-backend]', err.code);
  });
  dotChild.on('exit', (code, signal) => {
    console.error(`[dot-backend] exited code=${code} signal=${signal}`);
    dotChild = null;
    unavailableReason = 'Dot 进程已停止，请双击 start.cmd 重新启动。';
  });
}

async function backendHealth({probe=false}={}) {
  if (!probe && !dotChild && !externalBridge) return {ready:false};
  try {
    const r = await fetch(`${DOT_URL}/health`, { redirect:'error', signal: AbortSignal.timeout(1500) });
    if (!r.ok) return { ready: false };
    const j = await r.json().catch(() => ({}));
    if (dotChild && j.pid !== dotChild.pid && !process.env.DOT_SERVER_SCRIPT) return {ready:false};
    return { ready: j.ok === true && j.service === 'dot-subagent-server' && j.supportsPerRequestOptions === true, info: j };
  } catch {
    return { ready: false };
  }
}

async function waitForBackend(ms = 20000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    const h = await backendHealth();
    if (h.ready) return true;
    await new Promise((r) => setTimeout(r, 350));
  }
  return false;
}

function shutdown() {
  try {
    if (dotChild) dotChild.kill();
  } catch {}
  try {
    if (dotLogFd != null) fs.closeSync(dotLogFd);
  } catch {}
}
process.on('SIGINT', () => { shutdown(); process.exit(0); });
process.on('SIGTERM', () => { shutdown(); process.exit(0); });
process.on('exit', shutdown);

/* -------------------------------------------------------------------------- */
/* 会话与本地记录                                                              */
/* -------------------------------------------------------------------------- */

function nowIso() {
  return new Date().toISOString();
}

function safeId(id) {
  return typeof id === 'string' && /^[a-f0-9-]{8,64}$/i.test(id);
}

function sessionPath(id) {
  if (!safeId(id)) throw new Error('invalid session id');
  return path.join(SESSIONS_DIR, `${id}.json`);
}

// Insertion order mirrors the serial queue used by the shared Dot room.
const liveRequests = new Map();
const instance = crypto.randomUUID();
let revision = 0;
const catalog = createCatalog(SESSIONS_DIR, summarizeSession);
function activity() {
  return {
    revision: instance + ':' + revision,
    jobs: [...liveRequests.values()].map((job, position) => ({...job, position})),
  };
}
function loadSession(id) {
  const p = sessionPath(id);
  if (!fs.existsSync(p)) return null;
  const session = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (session.id !== id || !Array.isArray(session.messages)) throw new Error('Invalid session');
  if (session.pendingId && !liveRequests.has(session.pendingId)) {
    session.failedId = session.pendingId;
    session.failure = 'interrupted';
    delete session.pendingId;
  }
  return session;
}

function saveSession(session) {
  session.updatedAt = nowIso();
  const p = sessionPath(session.id);
  const tmp = `${p}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8');
  fs.renameSync(tmp, p);
  catalog.invalidate(p);
  revision++;
}

function summarizeSession(s) {
  const last = [...(s.messages || [])].reverse().find((m) => m.role === 'user');
  return {
    id: s.id,
    agentName: s.agentName,
    model: s.model,
    effort: s.effort,
    count: s.count,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    pending: liveRequests.has(s.pendingId),
    failed: Boolean(s.failedId || (s.pendingId && !liveRequests.has(s.pendingId))),
    messageCount: (s.messages || []).length,
    lastPreview: last ? String(last.content || '').replace(/\s+/g, ' ').slice(0, 90) : '',
    hasImages: (s.messages || []).some((m) => Array.isArray(m.images) && m.images.length > 0),
  };
}

function nextAgentName() {
  let n = 1;
  for (const s of catalog.list().sessions) {
    const match = /^子代理\s*(\d+)$/.exec(s.agentName || '');
    if (match) n = Math.max(n, Number(match[1]) + 1);
  }
  return '子代理 ' + String(n).padStart(2, '0');
}

function pickModel(v, fallback = DEFAULT_MODEL) {
  return MODEL_IDS.has(v) ? v : fallback;
}
function pickEffort(v, fallback = DEFAULT_EFFORT) {
  return EFFORT_IDS.has(v) ? v : fallback;
}
function pickCount(v, fallback = DEFAULT_COUNT) {
  const n = Number(v);
  return Number.isFinite(n) ? Math.max(1, Math.min(4, Math.round(n))) : fallback;
}

function agentKeyForSession(id) {
  const hex = String(id || '').replace(/[^a-f0-9]/gi, '').toLowerCase().slice(0, 12);
  return 's_' + (hex || crypto.randomBytes(6).toString('hex'));
}

function createSession({ agentName, model, effort, count } = {}) {
  const name = (typeof agentName === 'string' ? agentName.trim().slice(0, 48) : '') || nextAgentName();
  const session = {
    id: crypto.randomUUID(),
    agentName: name,
    model: pickModel(model),
    effort: pickEffort(effort),
    count: pickCount(count),
    createdAt: nowIso(),
    updatedAt: nowIso(),
    messages: [],
  };
  saveSession(session);
  writeRecord(session);
  return session;
}

function formatTime(iso) {
  const d = iso ? new Date(iso) : new Date();
  if (Number.isNaN(d.getTime())) return String(iso || '');
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function renderSessionMarkdown(session) {
  const lines = [];
  lines.push(`# ${session.agentName}`);
  lines.push('');
  lines.push('> 子代理对话记录');
  lines.push('');
  lines.push(`- 模型：${session.model}`);
  lines.push(`- 等级：${session.effort}`);
  lines.push(`- 并行子代理：${session.count}`);
  lines.push(`- 开始：${formatTime(session.createdAt)}`);
  lines.push('');
  lines.push('---');
  lines.push('');
  for (const m of session.messages || []) {
    if (m.role === 'user') {
      lines.push(`**用户** · ${formatTime(m.createdAt)}`);
      lines.push('');
      if (m.content) {
        lines.push(m.content);
        lines.push('');
      }
      for (const img of m.images || []) {
        if (img.file) lines.push(`![${img.name || '图片'}](media/${img.file})`);
        else lines.push(`[图片${img.name ? '：' + img.name : ''}]`);
      }
      if ((m.images || []).length) lines.push('');
    } else if (m.role === 'assistant') {
      lines.push(`**子代理** · ${formatTime(m.createdAt)}`);
      lines.push('');
      lines.push(m.content || '');
      lines.push('');
    }
    lines.push('---');
    lines.push('');
  }
  return lines.join('\n');
}

function recordPath(id) {
  return path.join(RECORDS_DIR, `${id}.md`);
}

function writeRecord(session) {
  try {
    fs.writeFileSync(recordPath(session.id), renderSessionMarkdown(session), 'utf8');
  } catch (e) {
    console.error('写本地记录失败', e);
  }
}

function cleanImageInputs(images) {
  if (!Array.isArray(images)) return [];
  const out = [];
  for (const im of images.slice(0, 8)) {
    const dataUrl = typeof im === 'string' ? im : im && im.dataUrl;
    if (typeof dataUrl !== 'string') continue;
    const m = /^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i.exec(dataUrl);
    if (!m) continue;
    if (dataUrl.length > 10 * 1024 * 1024) continue;
    const mime = m[1].toLowerCase().replace('image/jpg', 'image/jpeg');
    out.push({
      id: crypto.randomUUID(),
      name: typeof im === 'object' && im.name ? String(im.name).slice(0, 120) : '图片',
      mime,
      dataUrl,
      width: typeof im === 'object' && im.width ? Number(im.width) || null : null,
      height: typeof im === 'object' && im.height ? Number(im.height) || null : null,
    });
  }
  return out;
}

function materializeImages(session, messageId, images) {
  if (!images.length) return [];
  const dir = path.join(MEDIA_DIR, session.id);
  fs.mkdirSync(dir, { recursive: true });
  const exts = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
  const out = [];
  images.forEach((img, i) => {
    const ext = exts[img.mime] || 'png';
    const fname = `${messageId}-${i + 1}.${ext}`;
    try {
      const b64 = img.dataUrl.slice(img.dataUrl.indexOf(',') + 1);
      const buf = Buffer.from(b64, 'base64');
      fs.writeFileSync(path.join(dir, fname), buf);
      out.push({ ...img, file: `${session.id}/${fname}` });
    } catch {
      out.push({ ...img });
    }
  });
  return out;
}

function buildTaskPrompt(session, text, imageCount) {
  const history = contextTools.historyContext(session.messages || []);
  const parts = [];
  if (history) parts.push('以下是历史背景，旧任务可能已完成，请以当前消息为准。\n\n' + history + '\n\n---');
  parts.push('当前用户消息：\n' + (text && text.trim() ? text.trim() : '请看图片，并回应图片内容。'));
  if (imageCount > 0) {
    parts.push(`当前用户附带了 ${imageCount} 张图片。请先查看图片；在交给子代理的任务中，必须用文字完整描述与当前问题相关的图片内容（子代理只能看到文字）。`);
  }
  return parts.join('\n\n');
}

let chatQueue = Promise.resolve();
function enqueueChat(fn) {
  const p = chatQueue.then(fn, fn);
  chatQueue = p.catch(() => {});
  return p;
}

async function callDot({ prompt, model, effort, count, images, agentKey, handoff }) {
  const r = await fetch(`${DOT_URL}/ask`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(bridgeKey ? {Authorization:'Bearer '+bridgeKey} : {}) },
    body: JSON.stringify({ prompt, model, effort, count, images, agentKey, handoff }),
    signal: AbortSignal.timeout(dotTimeout + 90000 + images.length * 30000),
    redirect: 'error',
  });
  let data = null;
  try { data = await r.json(); } catch {}
  if (!r.ok || !data || data.ok === false) {
    const detail = data?.error?.message || data?.error || 'unavailable';
    const reason = /timed out|timeout/i.test(detail) ? 'timeout' : /HTTP 40[13]/.test(detail) ? 'login' : 'bridge';
    throw Object.assign(new Error('Dot unavailable'), {reason});
  }
  // Never commit a different room turn when the bridge could not correlate the reply.
  if (data.markersFound === false || (data.agentKey && data.agentKey !== agentKey)) {
    throw Object.assign(new Error('Unconfirmed reply'), {reason:'unconfirmed'});
  }
  const answer = String(data.answer || '').trim();
  if (!answer) throw new Error('empty answer');
  return { answer, meta: { model, effort, count } };
}

async function handleMessage(sessionId, body) {
  writable();
  const session = loadSession(sessionId);
  if (!session) throw Object.assign(new Error('session not found'), { status: 404 });
  const clientId = body.clientId;
  if (clientId && !/^[\w-]{8,80}$/.test(clientId)) {
    throw Object.assign(new Error('无效的消息标识'), {status:400});
  }
  if (clientId && session.messages.some(m => m.role === 'user' && m.clientId === clientId)) {
    return {session, duplicate:true};
  }
  if (session.pendingId || (Number.isInteger(body.baseCount) && body.baseCount !== session.messages.length)) {
    throw Object.assign(new Error('对话已更新'), {status:409});
  }
  const text = typeof body.text === 'string' ? body.text : '';
  const images = cleanImageInputs(body.images);
  if (!text.trim() && images.length === 0) throw Object.assign(new Error('消息不能为空'), { status: 400 });

  if (Array.isArray(body.images) && images.length !== body.images.length) {
    throw Object.assign(new Error('图片无效或超过限制，请重新选择。'), {status:400});
  }
  const {prompt,key} = plan(session, buildTaskPrompt(session, text, images.length));
  const userMessageId = crypto.randomUUID();
  const userMessage = {
    id: userMessageId,
    ...(clientId ? {clientId} : {}),
    role: 'user',
    content: text.trim(),
    images: materializeImages(session, userMessageId, images),
    createdAt: nowIso(),
  };
  session.messages.push(userMessage);
  session.pendingId = userMessageId;
  delete session.failedId;
  delete session.failure;
  liveRequests.set(userMessageId, {id:sessionId, pendingId:userMessageId, since:userMessage.createdAt});
  try {
    saveSession(session);
    writeRecord(session);
  } catch (err) {
    liveRequests.delete(userMessageId);
    throw err;
  }

  const completion = enqueueChat(async () => {
    try {
      const health = await backendHealth();
      if (!health.ready) throw new Error('Dot backend unavailable');
      const result = await callDot({
        prompt,
        model: session.model,
        effort: session.effort,
        count: session.count,
        images: images.map((i) => i.dataUrl),
        agentKey: agentKeyForSession(session.id),
        handoff:key,
      });
      const latest = loadSession(sessionId);
      if (latest?.pendingId !== userMessageId) throw new Error('session changed');
      const fallback = contextTools.extractNotes(contextTools.historyEntries(latest.messages.slice(0,-1)));
      const {answer,memory} = finish(latest,result,key,fallback);
      latest.memory = memory;
      const message = {id:crypto.randomUUID(), role:'assistant', content:answer, createdAt:nowIso(),
        meta:{...result.meta, routes:memory.agents.map(a=>a.mode)}};
      latest.messages.push(message);
      delete latest.pendingId;
      saveSession(latest);
      writeRecord(latest);
      return {session:latest, message};
    } catch (err) {
      const latest = loadSession(sessionId);
      if (latest?.pendingId === userMessageId) {
        delete latest.pendingId;
        latest.failedId = userMessageId;
        latest.failure = err.reason || (err.name === 'TimeoutError' ? 'timeout' : 'bridge');
        saveSession(latest);
      }
      throw err;
    } finally {
      liveRequests.delete(userMessageId);
    }
  });
  if (!body.background) return completion;
  completion.catch(err => console.error('[chat] failed', err.name, err.status || err.cause?.code || 'no reply'));
  return {session};
}

/* -------------------------------------------------------------------------- */
/* HTTP 工具                                                                   */
/* -------------------------------------------------------------------------- */

function readBody(req, limit = MAX_BODY) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        if (size - c.length <= limit) reject(Object.assign(new Error('附件总大小超过限制，请减少图片。'), {status:413}));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function jsonResponse(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(s),
    'Cache-Control': 'no-store',
  });
  res.end(s);
}

async function readJsonBody(req) {
  const raw = await readBody(req);
  if (!raw.trim()) return {};
  try {
    const obj = JSON.parse(raw);
    if (obj && typeof obj === 'object' && !Array.isArray(obj)) return obj;
  } catch {}
  throw Object.assign(new Error('请求格式有误。'), {status:400});
}

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  rel = rel.replace(/^\/+/, '');
  if (rel.includes('..') || rel.includes('\\')) return jsonResponse(res, 404, { error: 'not found' });
  const file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return jsonResponse(res, 404, { error: 'not found' });
  }
  const ext = path.extname(file).toLowerCase();
  res.writeHead(200, { 'Content-Type': STATIC_TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  fs.createReadStream(file).pipe(res);
}

/* -------------------------------------------------------------------------- */
/* HTTP 服务                                                                   */
/* -------------------------------------------------------------------------- */

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${HOST}:${UI_PORT}`);
    const pathname = url.pathname;
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'");
    const origin = req.headers.origin;
    if ((origin && origin !== 'http://' + req.headers.host) || req.headers['sec-fetch-site'] === 'cross-site' && pathname.startsWith('/api/')) {
      return jsonResponse(res,403,{error:'请从本地页面访问。'});
    }
    if (HOST === '127.0.0.1' && !['127.0.0.1:'+UI_PORT,'localhost:'+UI_PORT].includes(req.headers.host)) {
      return jsonResponse(res,403,{error:'仅限本机访问。'});
    }

    if (req.method === 'GET' && (pathname === '/' || pathname === '/index.html' || pathname === '/app.js' || pathname === '/context.js' || pathname === '/updates.js' || pathname === '/styles.css' || pathname === '/favicon.svg')) {
      return serveStatic(req, res, pathname);
    }

    if (req.method === 'GET' && pathname === '/api/config') {
      return jsonResponse(res, 200, {
        appName: APP_NAME,
        updates: updates.info,
        historySummary: true,
        handoffVersion: 1,
        features: { search:true, activity:true },
        models: MODEL_CHOICES,
        efforts: EFFORT_CHOICES,
        counts: [1, 2, 3, 4],
        defaults: { model: DEFAULT_MODEL, effort: DEFAULT_EFFORT, count: DEFAULT_COUNT },
      });
    }

    if (req.method === 'POST' && pathname === '/api/updates/check') {
      if (req.headers['x-dot-check'] !== '1') return jsonResponse(res,403,{error:'请通过版本面板检查更新。'});
      const manual = url.searchParams.get('manual') === '1';
      return jsonResponse(res,200,await updates.check(manual));
    }

    if (req.method === 'GET' && pathname === '/api/health') {
      const h = await backendHealth();
      return jsonResponse(res, 200, { ok: true, ready: h.ready && !restarting(), service: 'subagent-room',
        reason: h.ready ? '' : unavailableReason, nestedMain: !!h.info?.nestedMain, handoff: !!h.info?.supportsHandoff && !h.info?.nestedMain, dotPort:DOT_PORT, ...activity() });
    }

    if (req.method === 'GET' && pathname === '/api/activity') {
      return jsonResponse(res,200,activity());
    }
    if (req.method === 'POST' && pathname === '/api/search') {
      const { query } = await readJsonBody(req);
      if (typeof query !== 'string' || query.length > 256) return jsonResponse(res,400,{error:'搜索词最长 256 个字符。'});
      const found = await catalog.search(query, () => res.destroyed);
      if (!res.destroyed) jsonResponse(res,200,found);
      return;
    }
    if (req.method === 'GET' && pathname === '/api/sessions') {
      return jsonResponse(res, 200, { ...catalog.list(), ...activity() });
    }

    if (req.method === 'POST' && pathname === '/api/sessions') {
      const body = await readJsonBody(req);
      writable();
      const session = createSession(body);
      return jsonResponse(res, 201, { ok: true, session });
    }

    const sessionMatch = /^\/api\/sessions\/([a-f0-9-]{8,64})(?:\/(messages|export))?$/i.exec(pathname);
    if (sessionMatch) {
      const id = sessionMatch[1];
      const action = sessionMatch[2];

      if (!action && req.method === 'GET') {
        const session = loadSession(id);
        if (!session) return jsonResponse(res, 404, { error: '会话不存在' });
        return jsonResponse(res, 200, { ok: true, session });
      }

      if (!action && req.method === 'PATCH') {
        const body = await readJsonBody(req);
        writable();
        const session = loadSession(id);
        if (!session) return jsonResponse(res, 404, { error: '会话不存在' });
        if ((session.messages || []).length > 0 &&
            (body.model !== undefined || body.effort !== undefined || body.count !== undefined)) {
          return jsonResponse(res, 409, {
            ok: false,
            error: '子代理已经开始对话，模型、等级和子代理数已固定；如需更换请新建子代理。',
          });
        }
        if (body.agentName !== undefined) {
          const name = String(body.agentName || '').trim().slice(0, 48);
          if (name) session.agentName = name;
        }
        if (body.model !== undefined) session.model = pickModel(body.model, session.model);
        if (body.effort !== undefined) session.effort = pickEffort(body.effort, session.effort);
        if (body.count !== undefined) session.count = pickCount(body.count, session.count);
        saveSession(session);
        writeRecord(session);
        return jsonResponse(res, 200, { ok: true, session });
      }

      if (!action && req.method === 'DELETE') {
        writable();
        const session = loadSession(id);
        if (!session) return jsonResponse(res, 404, { error: '会话不存在' });
        if (session.pendingId) return jsonResponse(res,409,{error:'请等回复完成后再删除'});
        // Never report successful deletion if the canonical file could not be removed.
        fs.unlinkSync(sessionPath(id));
        catalog.invalidate(sessionPath(id));
        revision++;
        try {
          fs.rmSync(recordPath(id), {force:true});
          fs.rmSync(path.join(MEDIA_DIR, id), {recursive:true, force:true});
        } catch {
          return jsonResponse(res, 200, {ok:true, cleanupWarning:true});
        }
        return jsonResponse(res, 200, { ok: true });
      }

      if (action === 'messages' && req.method === 'POST') {
        const body = await readJsonBody(req);
        if (!body.background && !(await backendHealth()).ready) {
          return jsonResponse(res, 503, { ok: false, error: '子代理服务暂时未就绪，请稍后再试。' });
        }
        try {
          const result = await handleMessage(id, body);
          return jsonResponse(res, body.background ? 202 : 200, { ok: true, ...result });
        } catch (e) {
          console.error('[chat]', e.name, e.status || e.cause?.code || 'no reply');
          const status = e.status || 502;
          const friendly = e.status === 503 ? e.message : e.status === 409 ? '对话已更新，请检查最新消息后再发送。' : e.status === 404 ? '会话不存在' : e.status === 400 ? (e.message || '消息不能为空') : '子代理暂时没有返回结果，请稍后再试。';
          return jsonResponse(res, status, { ok: false, error: friendly });
        }
      }

      if (action === 'export' && req.method === 'GET') {
        const session = loadSession(id);
        if (!session) return jsonResponse(res, 404, { error: '会话不存在' });
        const md = renderSessionMarkdown(session);
        const filename = `subagent-${session.agentName.replace(/[^\w\u4e00-\u9fff.-]+/g, '-')}-${id.slice(0, 8)}.md`;
        res.writeHead(200, {
          'Content-Type': 'text/markdown; charset=utf-8',
          'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
          'Cache-Control': 'no-store',
        });
        return res.end(md);
      }
    }

    return jsonResponse(res, 404, { error: 'not found' });
  } catch (e) {
    if ([400,413,503].includes(e.status) && !res.headersSent) return jsonResponse(res,e.status,{error:e.message});
    console.error('[server]', e.name, e.code || 'request failed');
    if (!res.headersSent) return jsonResponse(res, 500, { ok: false, error: '服务器错误' });
  }
});

async function main() {
  const running = await backendHealth({probe:true});
  // A fresh install must not inherit a different user's already running room.
  externalBridge = running.ready && !!process.env.DOT_PORT && !!process.env.DOT_SERVER_SCRIPT;
  if (running.ready && !externalBridge && !process.env.DOT_PORT) {
    DOT_PORT = 8803;
    DOT_URL = 'http://127.0.0.1:8803';
  }
  if (!externalBridge) {
    if ((await backendHealth({probe:true})).ready) {
      unavailableReason = '桥接端口已被占用。请检查端口设置后重启。';
    } else spawnDotBackend();
  }
  const ready = !unavailableReason && await waitForBackend(20000);
  if (!ready) {
    console.error('Dot 暂不可用，仍可浏览本地记录。请检查 logs/dot-subagent.log。');
  }
  server.listen(UI_PORT, HOST, () => {
    console.log(`\nDot-super 已启动: http://${HOST}:${UI_PORT}`);
    console.log(`后端: ${DOT_URL} (dot 主代理提示词 → 子代理) (${ready ? 'ready' : 'not ready'})`);
    console.log('Ctrl+C 退出；会自动关闭后端子进程。\n');
  });
}
main();
