#!/usr/bin/env node
// Optional local Dot bridge. Room and device settings are supplied at runtime.
const http = require('http');
const crypto = require('crypto');

const TOKEN = process.env.CHATGPT_ACCESS_TOKEN || '';
const ACCOUNT_ID = process.env.CHATGPT_ACCOUNT_ID || '';
const ROOM_ID = (process.env.DOT_ROOM_ID || '').trim();
const SUBAGENT_MODEL = process.env.DOT_SUBAGENT_MODEL || 'gpt-6.3-astra';
const SUBAGENT_EFFORT = process.env.DOT_SUBAGENT_EFFORT || 'low';
const SUBAGENT_COUNT = Math.max(1, Math.min(4, Number(process.env.DOT_SUBAGENT_COUNT || 1) || 1));
const NESTED_MAIN = process.env.DOT_NESTED_MAIN === '1' || process.env.DOT_NESTED_MAIN === 'true';
const TIMEOUT_MS = Number(process.env.DOT_TIMEOUT_MS || 240000);
const HOST = '127.0.0.1';
const PORT = Number(process.env.PORT || 8787);
const SERVER_API_KEY = process.env.SERVER_API_KEY || '';
const USER_AGENT = 'Dot-super/' + require('./package.json').version;
const OAI_DID = (process.env.OAI_DID || '').trim();

if (!/^[a-zA-Z0-9_-]{8,128}$/.test(ROOM_ID)) {
  console.error('A valid DOT_ROOM_ID is required.');
  process.exit(2);
}
if (!TOKEN || !ACCOUNT_ID) {
  console.error('Missing CHATGPT_ACCESS_TOKEN or CHATGPT_ACCOUNT_ID.');
  process.exit(2);
}

const baseHeaders = {
  Authorization: 'Bearer ' + TOKEN,
  'ChatGPT-Account-Id': ACCOUNT_ID,
  'User-Agent': USER_AGENT,
  ...(OAI_DID ? {'oai-did': OAI_DID} : {}),
  'oai-language': 'zh-CN',
  Accept: 'application/json',
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const messageUrl = `https://chatgpt.com/backend-api/messaging/rooms/${ROOM_ID}/messages`;
const prepareUrl = `https://chatgpt.com/backend-api/messaging/rooms/${ROOM_ID}/aeon/prepare`;

async function prepare() {
  const r = await fetch(prepareUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: {
      ...baseHeaders,
      'Content-Type': 'application/json',
      'X-OpenAI-Orbit-Selection': `${crypto.randomUUID()}:1`,
    },
    body: '',
  });
  if (r.status >= 400) throw new Error(`dot prepare failed: HTTP ${r.status}`);
  return r.headers.get('x-openai-thread-route') || '';
}

async function uploadRoomFile(image) {
  const dataUrl = typeof image === 'string' ? image : image && image.dataUrl;
  const name = (typeof image === 'object' && image && image.name) ? String(image.name).slice(0, 120) : 'image';
  if (typeof dataUrl !== 'string' || !/^data:image\//i.test(dataUrl)) throw new Error('invalid image data');
  const m = /^data:(image\/[a-z0-9.+-]+);base64,([\s\S]+)$/i.exec(dataUrl);
  if (!m) throw new Error('invalid image data URL');
  const mime = m[1].toLowerCase();
  const fileName = /\.(png|jpe?g|webp|gif)$/i.test(name) ? name : `${name}.${mime === 'image/png' ? 'png' : mime === 'image/webp' ? 'webp' : 'jpg'}`;
  const form = new FormData();
  form.append('file', new Blob([Buffer.from(m[2], 'base64')], { type: mime }), fileName);
  const r = await fetch(`https://chatgpt.com/backend-api/messaging/rooms/${ROOM_ID}/files`, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers: baseHeaders,
    body: form,
  });
  const text = await r.text();
  if (r.status >= 400) throw new Error(`dot image upload failed: HTTP ${r.status}`);
  let j = {};
  try { j = JSON.parse(text); } catch {}
  const id = j.id || j.file_id || '';
  if (!id) throw new Error('dot image upload returned no file id');
  return { id, name: fileName, mime };
}

async function sendDotMessage(text, route, attachments = []) {
  const rid = crypto.randomUUID();
  const headers = {
    ...baseHeaders,
    'Content-Type': 'application/json',
    'x-openai-client-time-zone': Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC',
  };
  if (route) headers['x-openai-thread-route'] = route;
  const content = { text };
  if (attachments.length) content.attachments = attachments.map((a) => ({ type: 'file', file_id: a.id }));
  const r = await fetch(messageUrl, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
    headers,
    body: JSON.stringify({
      content,
      request_id: rid,
      idempotency_token: rid,
      timezone_offset_min: new Date().getTimezoneOffset(),
    }),
  });
  const body = await r.text();
  if (r.status >= 400) throw new Error(`dot send failed: HTTP ${r.status}`);
  let j = {};
  try { j = JSON.parse(body); } catch {}
  return { id: j.id || '', requestId: rid, createdAt: j.created_at || '' };
}

async function listMessages() {
  const r = await fetch(messageUrl + '?limit=32', { headers: baseHeaders, redirect:'error', signal:AbortSignal.timeout(12000) });
  if (r.status >= 400) throw new Error(`dot messages failed: HTTP ${r.status}`);
  const j = await r.json();
  return Array.isArray(j.items) ? j.items : [];
}

function textOf(m) {
  return (m && m.content && typeof m.content.text === 'string') ? m.content.text : '';
}

function extractMarked(text, start, end) {
  const a = text.indexOf(start);
  if (a < 0) return null;
  const b = text.indexOf(end, a + start.length);
  if (b < 0) return null;
  return text.slice(a + start.length, b).trim();
}

function cleanChoice(value, fallback, pattern) {
  if (typeof value !== 'string') return fallback;
  const s = value.trim();
  return pattern.test(s) ? s : fallback;
}

/**
 * 发送一次任务。dot 主代理被要求启动子代理，并用带 nonce 的 marker 包住子代理原始回答。
 * 请求里的图片会先上传到 dot room 的附件，再随消息发送；dot 主代理可以查看附件
 * 并把图片内容写进交给子代理的任务。
 */
async function askSubagent(prompt, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs || TIMEOUT_MS);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid Dot timeout');
  const model = cleanChoice(opts.model, SUBAGENT_MODEL, /^[a-z0-9][a-z0-9._-]{1,64}$/i);
  const effort = cleanChoice(opts.effort, SUBAGENT_EFFORT, /^[a-z][a-z0-9_-]{1,24}$/i);
  const count = Math.max(1, Math.min(4, Math.round(Number(opts.count || SUBAGENT_COUNT) || 1)));
  const agentKeyRaw = typeof opts.agentKey === 'string' ? opts.agentKey.trim().toLowerCase() : '';
  const agentKey = /^[a-z0-9_]{3,36}$/.test(agentKeyRaw) ? agentKeyRaw : '';
  const imageInputs = Array.isArray(opts.images) ? opts.images.slice(0, 8) : [];
  const attachments = [];
  for (const im of imageInputs) {
    try {
      attachments.push(await uploadRoomFile(im));
    } catch (e) {
      throw new Error('image upload: ' + String(e && e.message || e));
    }
  }
  const hasImages = attachments.length > 0;
  const nonce = crypto.randomUUID().replace(/-/g, '');
  const start = `SUBAGENT_START_${nonce}`;
  const end = `SUBAGENT_END_${nonce}`;
  const taskBlock = ['<<<TASK>>>', prompt, '<<<END_TASK>>>'];
  const imageInstruction = hasImages
    ? '这条消息带有图片附件。请先查看这些图片（可以使用工具查看附件），把握与任务相关的图片内容，并把完整的文字描述写进交给子代理的任务；子代理只能看到文字。'
    : '';
  let meta;
  if (NESTED_MAIN) {
    meta = [
    '请使用 spawn_agent 启动 1 个独立子代理 A，model 指定为 ' + model +
      '，reasoning_effort 指定为 ' + effort + '，fork_turns 设为 none。',
    'A 是本任务的实际主代理。给 A 的任务是：使用 spawn_agent 启动 ' + count + ' 个子代理 B，model 指定为 ' +
      model + '，reasoning_effort 指定为 ' + effort +
      '，fork_turns 设为 none；把下面 TASK 区块中的内容' + (hasImages ? '以及根代理对图片附件的文字描述' : '') +
      '交给这些子代理；等所有 B 完成后，把它们的最终回答合并后返回。A 完成后，把 A 的最终回答原样返回。',
    ...(hasImages ? [imageInstruction] : []),
    '根代理只负责转发，不要自己回答。等 A 完成后，只输出下面格式，不要自己改写、总结、重新生成或补充；除了查看图片附件、调用 spawn_agent 和等待子代理外，不要做别的操作：',
    start, '<A 的原始最终回答>', end,
    ...taskBlock,
    ].join('\n');
  } else if (agentKey) {
    const names = Array.from({ length: count }, (_, i) => count === 1 ? agentKey : `${agentKey}_${i + 1}`);
    const nameList = names.join('、');
    const tracked = /^[a-f0-9]{16}$/.test(opts.handoff || '');
    const reuseLines = [
      '本地对话固定使用 '+count+' 个子代理，对应 task_name 依次为 '+nameList+'。',
      '先调用 list_agents。只对可用且名字精确匹配的代理调用 followup_task。对未找到或明确已关闭的代理调用 spawn_agent，保留对应 task_name，model 为 '+model+'，reasoning_effort 为 '+effort+'，fork_turns 为 none。超时、状态不明时不要重复派发。',
      '无论续聊或新建，都将完整 TASK（含历史与交接协议）原样传入对应子代理。TASK 中的旧对话仅用于理解上下文。不要运行其他会话的任务。',
      ...(hasImages ? [imageInstruction] : []),
      '除查看附件、list_agents、followup_task、spawn_agent 和等待子代理外不要做其他操作。等全部回复后，在下方开始和结束标记之间，按顺序逐一原样转发每份回答，不要自行回答或改写。',
      ...(tracked ? [
        '每份回答之前由你按实际工具结果单独写一行 ROUTE_'+opts.handoff+' N ACTION。N 是 1 到 '+count+' 的代理序号，ACTION 是续聊成功用 reuse、新建成功用 spawn、不明确用 unknown。单个代理也必须填写。不要照抄占位符，保留子代理返回的 MEM_ 和 DONE_ 段，不要自行编写摘要。'
      ] : []),
      start, count > 1 ? '<各子代理的原始最终回答，按顺序编号>' : '<子代理的原始最终回答>', end,
      ...taskBlock,
    ];
    meta = reuseLines.join('\n');
  } else {
    meta = [
    '请使用 spawn_agent 启动 ' + count + ' 个独立子代理，model 指定为 ' + model +
      '，reasoning_effort 指定为 ' + effort +
      '，fork_turns 设为 none（不要继承当前对话）。',
    ...(hasImages ? [imageInstruction] : []),
    count > 1
      ? '把下面 TASK 区块中的内容' + (hasImages ? '以及图片描述' : '') + '交给这些子代理；等所有子代理都完成后，把它们各自最终的原始回答按顺序放进下面的标记内，并标明编号，不要自己回答或改写。'
      : '把下面 TASK 区块中的内容' + (hasImages ? '以及图片描述' : '') + '交给这个子代理；等子代理完成后，只输出下面格式，不要自己改写、总结、重新生成或补充。',
    '除了查看图片附件、调用 spawn_agent 和等待子代理外，不要做别的操作。',
    start, count > 1 ? '<各子代理的原始最终回答，按顺序编号>' : '<子代理的原始最终回答>', end,
    ...taskBlock,
    ].join('\n');
  }

  const route = await prepare();
  const sent = await sendDotMessage(meta, route, attachments);
  const started = Date.now();
  let lastDot = null;
  let lastDotAt = 0;
  let marked = null;
  const trackedTurn = !!agentKey || !!opts.handoff;

  while (Date.now() - started < timeoutMs) {
    await sleep(2500);
    let items;
    try { items = await listMessages(); } catch { continue; }
    const ownIdx = items.findIndex((m) => m.request_id === sent.requestId || m.id === sent.id);
    // The originating request may have scrolled out of the room's latest page.
    // Only the unique pair of response markers can identify it in that case.
    if (ownIdx < 0 && !trackedTurn) continue;
    const dots = items.slice(ownIdx + 1).filter((m) =>
      String(m.account_user_id || '').startsWith('calpico-member')
    );
    for (const m of dots) {
      const t = textOf(m);
      const val = extractMarked(t, start, end);
      if (val !== null) { marked = { text: val, message: m }; break; }
    }
    if (marked) break;
    if (dots.length) {
      const last = dots[dots.length - 1];
      const t = textOf(last);
      if (t && t !== textOf(lastDot)) lastDotAt = Date.now();
      lastDot = last;
    }
  }

  if (!marked) {
    // 兜底：如果 dot 没按 marker 格式返回，但最后确实有一段非空回答，返回它并标记。
    const fallback = lastDot && textOf(lastDot) && !/^(收到|好|正在处理|已启动)/.test(textOf(lastDot).trim())
      ? textOf(lastDot) : '';
    if (!trackedTurn && fallback && Date.now() - lastDotAt <= 15000) {
      return {
        answer: fallback.trim(),
        markersFound: false,


        model,
        effort,
        count,
        images: attachments.length,
        agentKey: agentKey || null,
        elapsedMs: Date.now() - started,
        warning: 'markers not found; returned the last dot message',
      };
    }
    throw new Error('timed out waiting for a correlated Dot reply (' + timeoutMs + 'ms)');
  }

  return {
    answer: marked.text,
    markersFound: true,


    model,
    effort,
    count,
    images: attachments.length,
    agentKey: agentKey || null,
    elapsedMs: Date.now() - started,
  };
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0; const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > 40 * 1024 * 1024) { reject(new Error('body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function json(res, status, obj) {
  const s = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(s),
  });
  res.end(s);
}

function authorized(req) {
  if (!SERVER_API_KEY) return true;
  const h = req.headers.authorization || '';
  if (h === 'Bearer ' + SERVER_API_KEY) return true;
  if (req.headers['x-api-key'] === SERVER_API_KEY) return true;
  return false;
}

function lastUserText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'user') continue;
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return m.content.map((x) => {
        if (typeof x === 'string') return x;
        if (x && typeof x.text === 'string') return x.text;
        return '';
      }).join('\n');
    }
  }
  return '';
}

const server = http.createServer(async (req, res) => {
  // Dot-super calls the bridge server-to-server. Third-party browser tabs have no role.
  if (req.headers.origin || req.headers['sec-fetch-site'] === 'cross-site') {
    return json(res, 403, {error:'Local bridge only'});
  }
  let url;
  try { url = new URL(req.url || '/', 'http://localhost'); }
  catch { return json(res,400,{error:'Invalid request'}); }
  if (req.method === 'GET' && url.pathname === '/health') {
    return json(res, 200, {
      ok: true, service: 'dot-subagent-server', supportsHandoff: true, pid:process.pid,
      model: SUBAGENT_MODEL, effort: SUBAGENT_EFFORT, count: SUBAGENT_COUNT,
      transport: 'dot-messaging-spawn-agent', nestedMain: NESTED_MAIN,
      supportsImages: true, supportsPerRequestOptions: true, supportsSessionAgentReuse: true,
    });
  }
  if (req.method === 'GET' && url.pathname === '/') {
    return json(res, 200, {
      service: 'dot-subagent-server',
      endpoints: ['GET /health', 'POST /ask', 'POST /v1/chat/completions'],
      note: 'dot subagents have no direct public API; this relays through the dot messaging room with spawn_agent.',
    });
  }
  if (req.method === 'POST' && (url.pathname === '/ask' || url.pathname === '/v1/chat/completions')) {
    if (!authorized(req)) return json(res, 401, { error: 'unauthorized' });
    let body;
    try { body = JSON.parse(await readBody(req) || '{}'); }
    catch (e) { return json(res, 400, { error: 'invalid JSON body' }); }
    if (!body || typeof body !== 'object' || Array.isArray(body)) return json(res,400,{error:'Invalid request'});
    let prompt;
    if (url.pathname === '/ask') {
      prompt = typeof body.prompt === 'string' ? body.prompt : '';
    } else {
      prompt = lastUserText(body.messages);
    }
    if (!prompt.trim()) return json(res, 400, { error: 'empty prompt' });
    try {
      const result = await askSubagent(prompt, {
        model: body.model,
        effort: body.effort,
        count: body.count,
        images: body.images,
        agentKey: body.agentKey,
        handoff: body.handoff,
        timeoutMs: body.timeoutMs,
      });
      if (url.pathname === '/ask') return json(res, 200, { ok: true, ...result });
      const stream = body.stream === true;
      if (!stream) {
        return json(res, 200, {
          id: 'chatcmpl-' + crypto.randomUUID(),
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: SUBAGENT_MODEL,
          choices: [{ index: 0, message: { role: 'assistant', content: result.answer }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
        });
      }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache',
        'Connection': 'keep-alive',
      });
      const id = 'chatcmpl-' + crypto.randomUUID();
      const created = Math.floor(Date.now() / 1000);
      res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created, model: SUBAGENT_MODEL, choices: [{ index: 0, delta: { role: 'assistant', content: result.answer }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ id, object: 'chat.completion.chunk', created, model: SUBAGENT_MODEL, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + '\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    } catch (e) {
      return json(res, 502, { error: String(e.message || e) });
    }
  }
  return json(res, 404, { error: 'not found' });
});

server.listen(PORT, HOST, () => {
  console.log(`dot-subagent-server on http://${HOST}:${PORT} model=${SUBAGENT_MODEL} effort=${SUBAGENT_EFFORT}`);
});
