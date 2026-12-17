// Only the fixed public Releases endpoint is queried. Never forward request headers or chat data.
import {readFileSync} from 'node:fs';

const pkg = JSON.parse(readFileSync(new URL('./package.json',import.meta.url),'utf8'));
export const repository = 'yunwuee/Dot-super';
export const releasePage = 'https://github.com/' + repository + '/releases';
const endpoint = 'https://api.github.com/repos/' + repository + '/releases/latest';
const DAY = 24 * 60 * 60 * 1000;

function parts(version) {
  if (typeof version !== 'string') return null;
  const match = /^v?(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/.exec(version);
  return match ? match.slice(1).map(Number) : null;
}

export function compareStable(a,b) {
  const x = parts(a), y = parts(b);
  if (!x || !y) return null;
  for (let i=0;i<3;i++) if (x[i]!==y[i]) return Math.sign(x[i]-y[i]);
  return 0;
}

export async function latestRelease(request=fetch) {
  // HEAD is enough when GitHub points directly to this project's latest stable tag.
  // Redirects are inspected locally. A server-supplied URL is never fetched or opened.
  const signal = AbortSignal.timeout(8000);
  try {
    const head = await request(releasePage+'/latest', {
      method:'HEAD', credentials:'omit', redirect:'manual', signal,
      headers:{'User-Agent':'Dot-super-UpdateCheck'}
    });
    if ([301,302,303,307,308].includes(head.status)) {
      const location = new URL(head.headers.get('location') || '',releasePage+'/latest');
      const prefix = releasePage+'/tag/';
      if (location.href.startsWith(prefix)) {
        const tag_name=location.href.slice(prefix.length);
        if (parts(tag_name)) return {tag_name,draft:false,prerelease:false};
      }
    }
  } catch { /* Some networks support the API only. */ }
  const response = await request(endpoint, {
    method:'GET', credentials:'omit', redirect:'error', signal,
    headers:{Accept:'application/vnd.github+json','User-Agent':'Dot-super-UpdateCheck'}
  });
  if (!response.ok) {
    await response.body?.cancel();
    if (response.status===404) return {error:'no-release'};
    if (response.status===403 || response.status===429) return {error:'rate-limit'};
    return {error:'network'};
  }
  const {tag_name,draft,prerelease}=await response.json();
  return {tag_name,draft,prerelease};
}

export function createUpdateService({version=pkg.version,fetchLatest=latestRelease,now=Date.now,
  enabled=process.env.DOT_SUPER_UPDATES!=='off'}={}) {
  if (!parts(version)) throw new Error('Invalid version in package.json');
  const info=Object.freeze({version,releasePage,enabled,interval:DAY});
  let last=null, inFlight=null;
  async function query() {
    let result;
    try { result=await fetchLatest(); } catch { result={error:'network'}; }
    const checkedAt=now();
    const compared=compareStable(result?.tag_name,version);
    if (result?.error || result?.draft!==false || result?.prerelease!==false || compared===null) {
      const known=['no-release','network','rate-limit'];
      return {checkedAt,error:known.includes(result?.error)?result.error:'invalid-release'};
    }
    return {checkedAt,latest:result.tag_name.replace(/^v/,''),tag:result.tag_name,available:compared>0};
  }
  async function check(manual=false) {
    if (!enabled) return {error:'disabled'};
    if (inFlight) return inFlight;
    if (last && now()>=last.checkedAt && now()-last.checkedAt < (manual ? 5000 : DAY)) return last;
    inFlight=query().then(result=>(last=result)).finally(()=>{inFlight=null;});
    return inFlight;
  }
  return {info,check};
}
