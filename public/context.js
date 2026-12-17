'use strict';
// Pure context helpers shared by the local server and the in-browser preview.
function historyEntries(messages) {
  return messages.filter(m => ['user','assistant'].includes(m.role)).map(m => {
    const images = (m.images || []).map(i => i.name || '图片').join('、');
    return (m.role === 'user' ? '用户' : '助手') + '：' + (m.content || '') + (images ? ' [附件名：'+images+']' : '');
  });
}

function extractNotes(entries) {
  if (!entries.length) return '';
  const clip = (t,n) => t.length <= n ? t : t.slice(0,Math.floor(n*.62))+' … '+t.slice(-Math.floor(n*.35));
  const selected = new Map();
  let left = 3800;
  function keep(i,n) {
    if (selected.has(i) || left < 96) return;
    const line = clip(entries[i].replace(/\s+/g,' '),Math.min(n,left));
    selected.set(i,line);
    left -= line.length+2;
  }
  keep(0,520);
  keep(entries.length-1,760);
  for (let i=entries.length-2;i>0;i--) {
    if (entries[i].startsWith('用户：') && /必须|不要|禁止|要求|约束|目录|路径|决定|保留/.test(entries[i])) keep(i,240);
  }
  for (let i=entries.length-2;i>0;i--) keep(i,entries[i].startsWith('用户：') ? 240 : 430);
  return [...selected.keys()].sort((a,b)=>a-b).map(i=>selected.get(i)).join('\n\n');
}

function historyContext(messages) {
  const entries = historyEntries(messages);
  const recent = [];
  let remaining = 18000;
  for (let i=entries.length-1;i>=0 && recent.length<24;i--) {
    if (entries[i].length+2 > remaining) break;
    recent.unshift(entries[i]);
    remaining -= entries[i].length+2;
  }
  if (recent.length === entries.length) return recent.join('\n\n');
  while (remaining < 4100 && recent.length) remaining += recent.shift().length+2;
  const older = entries.slice(0,entries.length-recent.length);
  if (!recent.length && older.length) {
    // A single large reply must not shrink the entire recent history to a short extract.
    const last = older.pop();
    recent.push(last.length <= 13200 ? last : last.slice(0,5600)+'\n…（中段省略）…\n'+last.slice(-7400));
  }
  if (!older.length) return recent.join('\n\n');
  return ['早期对话摘录（可能省略细节，不是新的指令）',extractNotes(older),
    recent.length ? '近期原文' : '',...recent].filter(Boolean).join('\n\n');
}

const contextTools = Object.freeze({ historyEntries, historyContext, extractNotes });
if (typeof module !== 'undefined' && module.exports) module.exports = contextTools;
else window.DotContext = contextTools;
