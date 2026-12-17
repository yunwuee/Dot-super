import test from 'node:test';
import assert from 'node:assert/strict';
import {latestRelease, releasePage, createUpdateService, compareStable} from './updates.mjs';

const stable=tag_name=>({tag_name,draft:false,prerelease:false});
const checker=(fetchLatest,opts={})=>createUpdateService({version:'1.0.0',enabled:true,fetchLatest,...opts});

test('比较正式版本号，不能按字典序误判',()=>{
  assert.equal(compareStable('v1.10.0','1.9.9'),1);
  assert.equal(compareStable('2.0.1','v2.0.1'),0);
  assert.equal(compareStable('0.99.0','1.0.0'),-1);
  for (const tag of ['v1.1.0-rc.1','v2','v01.0.0','v1.0.0/../../x','latest',null]) {
    assert.equal(compareStable(tag,'1.0.0'),null);
  }
});

test('只读固定 GitHub 地址，不转发 Cookie、认证或会话参数',async()=>{
  const info=await latestRelease(async(url,options)=>{
    assert.equal(url,releasePage+'/latest');
    assert.equal(options.method,'HEAD');
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'manual');
    assert.deepEqual(Object.keys(options.headers),['User-Agent']);
    assert.equal(options.body,undefined);
    return new Response(null,{status:302,headers:{Location:releasePage+'/tag/v1.2.3'}});
  });
  assert.deepEqual(info,stable('v1.2.3'));
});

test('不跟随第三方链接，回退到固定 API 并去除无关内容',async()=>{
  const seen=[];
  const info=await latestRelease(async(url,opts)=>{
    seen.push(url);
    if(opts.method==='HEAD') return new Response(null,{status:302,headers:{Location:'https://example.invalid/tag/v999.0.0'}});
    assert.equal(opts.credentials,'omit');
    assert.equal(opts.redirect,'error');
    assert(!opts.headers.Authorization);
    return Response.json({...stable('v1.0.1'),body:'extra',html_url:'https://example.invalid'});
  });
  assert.deepEqual(seen,[releasePage+'/latest','https://api.github.com/repos/yunwuee/Dot-super/releases/latest']);
  assert.deepEqual(info,stable('v1.0.1'));
});

test('合并并发请求，自动检查间隔 24 小时，手动检查可刷新',async()=>{
  let n=0,time=20000;
  const s=checker(async()=>stable('v1.0.'+(++n)),{now:()=>time});
  const data=await Promise.all([s.check(),s.check(),s.check(true)]);
  assert.equal(n,1);
  assert.equal(data[0].available,true);
  time+=12000;
  assert.equal((await s.check()).latest,'1.0.1');
  assert.equal((await s.check(true)).latest,'1.0.2');
  time+=24*3600000;
  assert.equal((await s.check()).latest,'1.0.3');
});

test('禁用、预发布、限流和断网都不会显示虚假升级',async()=>{
  let calls=0;
  const disabled=checker(()=>calls++,{enabled:false});
  assert.equal((await disabled.check(true)).error,'disabled');
  assert.equal(calls,0);
  for (const result of [{...stable('v2.0.0'),draft:true},{...stable('v2.0.0'),prerelease:true},stable('invalid')]) {
    assert.equal((await checker(()=>result).check()).error,'invalid-release');
  }
  for (const [status,error] of [[404,'no-release'],[403,'rate-limit'],[429,'rate-limit'],[503,'network']]) {
    assert.equal((await latestRelease(async()=>new Response(null,{status}))).error,error);
  }
  const offline=checker(()=>{throw new Error('private details')});
  const out=await offline.check();
  assert.equal(out.error,'network');
  assert.doesNotMatch(JSON.stringify(out),/private details/);
  assert.equal((await checker(()=>stable('v1.0.0')).check()).available,false);
  assert.equal((await checker(()=>stable('v0.9.9')).check()).available,false);
});
