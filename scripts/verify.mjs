// Audit the bytes staged for Git, not just the working tree. No network access.
import {execFileSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../',import.meta.url));
const allowed = new Set([
  ".gitattributes",
  ".gitignore",
  "CHANGELOG.md",
  "DeepSeek-LICENSE",
  "README.md",
  "catalog.mjs",
  "config.example.json",
  "docs/README.en.md",
  "docs/README.ja.md",
  "docs/README.ko.md",
  "docs/README.zh-TW.md",
  "docs/preview.png",
  "dot_subagent_server.cjs",
  "memory.mjs",
  "memory.test.mjs",
  "package.json",
  "public/app.js",
  "public/context.js",
  "public/favicon.svg",
  "public/index.html",
  "public/styles.css",
  "public/updates.js",
  "restart.ps1",
  "scripts/verify.mjs",
  "server.mjs",
  "server.test.mjs",
  "start.cmd",
  "updates.mjs",
  "updates.test.mjs"
]);
function git(...args) {
  return execFileSync('git',args,{cwd:root, maxBuffer:4*1024*1024, windowsHide:true});
}
const entries=git('ls-files','--stage','-z').toString('utf8').split('\0').filter(Boolean);
const problems=[];
const checks=[
  ['private key',/-----BEGIN (?:[A-Z ]+ )?PRIVATE KEY-----/],
  ['account token',/\b(?:gh[pousr]_|github_pat_|sk-(?:proj-)?)[a-zA-Z0-9_-]{18,}/],
  ['embedded credentials',/https?:\/\/[^/\s@]+:[^/\s@]+@/i],
  ['token string',/\bBearer[ \t]+[a-z0-9._~+/=-]{12,}/i],
  ['authentication data',/\beyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{8,}/],
  ['local profile',/(?:[a-z]:[\\/]+Users[\\/]+|\/Users\/|\/home\/)[a-z0-9_.-]{2,}/i],
  ['identifier',/\b(?:[a-f0-9]{32,}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\b/i],
  ['room or device value',/(?:roomId|deviceId|oai[-_]did|dot_room_id|account_id|access_token)["']?\s*[:=]\s*["'][^"'\s]{6,}["']/i],
  ['email address',/\b[\w.+-]+@[\w.-]+\.[a-z]{2,}\b/i],
  ['embedded media',/data:image\/[a-z]+;base64,[a-zA-Z0-9+/]{120,}/]
];

function checkPng(buffer) {
  if(buffer.toString('hex',0,8)!=='89504e470d0a1a0a') return false;
  for(let i=8;i+12<=buffer.length;) {
    const type=buffer.toString('ascii',i+4,i+8);
    if (!['IHDR','IDAT','IEND'].includes(type)) return false;
    i+=12+buffer.readUInt32BE(i);
    if(type==='IEND') return i===buffer.length;
  }
  return false;
}
const seen=new Set();
for (const entry of entries) {
  const [meta,name]=entry.split('\t');
  if (!allowed.has(name)) {problems.push('Unexpected staged file. Inspect git status.');continue;}
  const [mode,object,stage]=meta.split(' ');
  if (!['100644','100755'].includes(mode) || stage!=='0') {problems.push('Invalid file type or merge conflict: '+name);continue;}
  seen.add(name);
  const content=git('cat-file','blob',object);
  if (name==='docs/preview.png') {
    if (!checkPng(content)) problems.push('Preview must be a metadata-free PNG. Review image content manually.');
    continue;
  }
  const text=content.toString('utf8');
  if (text.includes('\0')) problems.push('Unexpected binary: '+name);
  for(const [what,regex] of checks) {
    if (regex.test(text)) problems.push('Possible '+what+' in '+name);
  }
  if (name==='config.example.json') {
    const config=JSON.parse(text);
    if (config.roomId!=='' || config.deviceId!=='' || Object.keys(config).length!==2) problems.push('The sample config must be empty.');
  }
  if (name.endsWith('.md')) {
    for(const [,ref] of text.matchAll(/\]\(([^)\s]+)\)/g)) {
      if (/^https?:\/\//.test(ref) || ref.startsWith('#')) continue;
      const resolved=path.posix.join(path.posix.dirname(name),ref.split('#')[0]);
      if (!allowed.has(resolved)) problems.push('Broken internal link in '+name);
    }
  }
}
for (const name of allowed) if (!seen.has(name)) problems.push('Missing: '+name);
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode=1;
} else {
  console.log('Verified '+seen.size+' staged files. Review the diff and preview image before publishing.');
}
