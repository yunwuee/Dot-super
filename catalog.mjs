import fs from 'node:fs';
import path from 'node:path';
import { setImmediate as yieldTurn } from 'node:timers/promises';

// Cache only searchable text and list metadata. Base64 attachments never enter the index.
export function createCatalog(folder, summarize, maxChars = 8 * 1024 * 1024) {
  const metadata = new Map();
  const texts = new Map();
  let size = 0;

  function evict(file) {
    const old = texts.get(file);
    if (old) size -= old.size;
    texts.delete(file);
  }
  function cache(file, messages) {
    evict(file);
    const lines = messages.map(m => typeof m.content === 'string' ? m.content : '');
    const chars = lines.reduce((n, t) => n + t.length + 16, 0);
    if (chars <= maxChars) {
      while (size + chars > maxChars) evict(texts.keys().next().value);
      texts.set(file, { lines, size: chars });
      size += chars;
    }
    return lines;
  }
  function files() {
    const result = new Set(fs.readdirSync(folder).filter(f => /^[a-f0-9-]{8,64}\.json$/i.test(f))
      .map(f => path.join(folder, f)));
    for (const file of metadata.keys()) {
      if (!result.has(file)) invalidate(file);
    }
    return result;
  }
  function invalidate(file) {
    metadata.delete(file);
    evict(file);
  }
  function read(file, withText) {
    const stat = fs.statSync(file);
    const version = [stat.ino, stat.mtimeMs, stat.ctimeMs, stat.size].join('/');
    const old = metadata.get(file);
    if (old?.version === version && (!withText || texts.has(file))) {
      return { row: old.row, lines: texts.get(file)?.lines };
    }
    const session = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (session.id !== path.basename(file, '.json') || !Array.isArray(session.messages)) {
      throw new Error('Invalid session format');
    }
    const row = summarize(session);
    const lines = cache(file, session.messages);
    metadata.set(file, { version, row });
    return { row, lines };
  }

  function list() {
    const sessions = [];
    let skipped = 0;
    for (const file of files()) {
      try { sessions.push(read(file, false).row); }
      catch { skipped++; }
    }
    sessions.sort((a,b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    return { sessions, skipped };
  }

  async function search(query, cancelled = () => false) {
    const needle = query.trim().toLowerCase();
    const hits = [];
    let skipped = 0, n = 0;
    if (needle) for (const file of files()) {
      if (++n % 12 === 0) await yieldTurn();
      if (cancelled()) break;
      try {
        const { row, lines } = read(file, true);
        let index = -1, preview = '';
        for (let i=lines.length - 1; i>=0; i--) {
          const pos = lines[i].toLowerCase().indexOf(needle);
          if (pos < 0) continue;
          index = i;
          const start = Math.max(0,pos - 8);
          preview = (start ? '…' : '') + lines[i].slice(start, pos + Math.min(needle.length, 120) + 72).replace(/[\r\n]/g,' ');
          break;
        }
        if (index !== -1 || String(row.agentName).toLowerCase().includes(needle)) {
          hits.push({id: row.id, index, preview});
        }
      } catch { skipped++; }
    }
    return { hits, skipped };
  }
  return { list, search, invalidate };
}
