// Memory is per local session. Only the outer Dot bridge can report a tool route.
import {randomBytes} from 'node:crypto';

function compact(text, limit) {
  const clean = String(text ?? '').replace(/\s+/g,' ').trim();
  if (clean.length <= limit) return clean;
  const first = Math.floor((limit-3)*0.56);
  return clean.slice(0,first) + ' … ' + clean.slice(-(limit-3-first));
}

// Apply only to automated notes. Leave the user's original record and current request intact.
function noteText(text, max) {
  return compact(String(text || '')
    .replace(/(Bearer\s+)[\w.+~/-]{8,}={0,2}/gi,'$1[已隐藏]')
    .replace(/((?:api[-_ ]?key|access[_-]?token|password|passwd|密钥|密码|令牌)["']?\s*[:=：]\s*["']?)[^"',\s，；]+/gi,'$1[已隐藏]')
    .replace(/\bsk-[\w-]{16,}/g,'[已隐藏]'), max);
}

export function plan(session, history) {
  const key = randomBytes(8).toString('hex');
  const notes = (session.memory?.agents || []).slice(0,session.count).map((a,i) =>
    '代理 '+(i+1)+'（'+(a.source==='agent'?'上轮交接':'含本地补录')+'）：'+noteText(a.note,1600));
  const prompt = [
    notes.length && '此会话交接仅供参考，旧要求及已完成动作不应重新执行。有冲突时以当前用户最新要求和实际文件为准。\n'+notes.join('\n'),
    history,
    '交接协议：每个子代理先正常回答本轮任务。回答后另起一行写 MEM_'+key+
    '，下一行写更新后的累计交接摘要（不超过 600 字），最后另起一行写 DONE_'+key+
    '。标记单独占行，不加 Markdown。保留目标、项目路径、仍有效的要求与决定，区分已做、验证结果、未完成事项、阻塞和下一步。没有变化时保留原进度。不得写入密钥、凭据或个人隐私。摘要不属于可见回答。'
  ].filter(Boolean).join('\n\n');
  return {key,prompt};
}

function parseTurn(raw,key,count) {
  // Parse whole lines rather than matching marker substrings in user-facing code.
  const routePattern = new RegExp('^ROUTE_'+key+'\\s+([1-4])\\s+(reuse|spawn|unknown)$','i');
  const open = 'MEM_'+key, close = 'DONE_'+key;
  const reports = new Map(), notes = new Map(), segments = new Map();
  let slot = count === 1 ? 1 : 0;
  let note = null, visible = [];
  const parts = [];
  function flush() {
    const text = visible.join('\n').trim();
    if (text) {
      parts.push(text);
      if (slot) segments.set(slot, text);
    }
    visible = [];
  }
  for (const line of raw.replace(/\r\n?/g,'\n').split('\n')) {
    const tag = line.trim().replace(/^(?:\*\*|`)|(?:\*\*|`)$/g, '').trim();
    const route = routePattern.exec(tag);
    if (route || tag.startsWith('ROUTE_'+key)) {
      flush();
      note = null;
      slot = route ? Number(route[1]) : 0;
      if (slot > count || !slot) { slot = 0; continue; }
      if (reports.has(slot)) {
        // Conflicting duplicate route lines cannot be treated as confirmation.
        reports.set(slot,'unknown');
        notes.delete(slot);
        slot = 0;
      } else reports.set(slot,route[2].toLowerCase());
    } else if (tag === open || tag.startsWith(open+' ')) {
      note = [tag.slice(open.length)];
    } else if (tag === close || (note && tag.endsWith(close))) {
      if (slot && note) {
        note.push(tag.slice(0,-close.length));
        const text = noteText(note.join('\n'),1200);
        if (text) notes.set(slot,text);
      }
      note = null;
    } else if (note) note.push(line);
    else visible.push(line);
  }
  flush();
  return {answer:parts.join('\n\n'),reports,notes,segments};
}

export function finish(session, response, key, fallback) {
  if (!/^[a-f0-9]{16}$/i.test(key)) throw new Error('Invalid handoff key');
  const {answer,reports,notes,segments} = parseTurn(response.answer,key,session.count);
  if (!answer) throw new Error('Missing visible answer');
  const prior = session.messages.some(m=>m.role==='assistant');
  const agents = Array.from({length:session.count},(_,i) => {
    const route = reports.get(i+1);
    const mode = route === 'reuse' ? 'continued' : route === 'spawn' ? (prior ? 'rebuilt':'created') : 'unknown';
    const note = notes.get(i+1);
    if (note) return {mode,source:'agent',note};
    // Keep the last verified handoff verbatim across multiple missing summaries.
    const old = session.memory?.agents?.[i];
    const lastNote = noteText(old?.lastNote || old?.note || fallback,1200);
    const excerpt = segments.get(i+1) || (session.count===1 ? answer : '');
    return {mode,source:'extract',lastNote,note:[
      lastNote,
      '本轮要求：'+noteText(session.messages.at(-1)?.content || '图片消息',150),
      excerpt ? '回复摘录：'+noteText(excerpt,210) : '本轮没有可确认的独立代理摘要。'
    ].filter(Boolean).join('\n')};
  });
  return {answer,memory:{updatedAt:new Date().toISOString(),agents}};
}
