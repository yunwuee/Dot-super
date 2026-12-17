// Offline integration tests. No real auth, room, data folder or remote Dot request.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import http from 'node:http';
import {once} from 'node:events';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {setTimeout as delay} from 'node:timers/promises';
import {createCatalog} from './catalog.mjs';

const here=path.dirname(fileURLToPath(import.meta.url));
async function listen(server){
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return server.address().port;
}

test('文本索引更新、缓存淘汰和损坏记录隔离', async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dot-catalog-'));
  t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
  const file=path.join(root,'aaaaaaaa.json');
  fs.writeFileSync(path.join(root,'bbbbbbbb.json'),'{');
  const put=content=>fs.writeFileSync(file,JSON.stringify({id:'aaaaaaaa',messages:[{content,images:[{dataUrl:'big-image'}]}]}));
  const index=createCatalog(root,s=>({id:s.id,agentName:'记录'}),10);
  put('周报 delta');
  assert.equal(index.list().skipped,1);
  assert.equal((await index.search('DELTA')).hits.length,1);
  assert.equal((await index.search('big-image')).hits.length,0);
  put('现在更新为报告');
  assert.equal((await index.search('DELTA')).hits.length,0);
  assert.equal((await index.search('更新')).hits[0].index,0);
  fs.unlinkSync(file);
  assert.equal(index.list().sessions.length,0);
});

test('隔离服务会话、队列、重复发送保护、故障恢复与搜索', {timeout:30000}, async t=>{
  const root=fs.mkdtempSync(path.join(os.tmpdir(),'dot-api-'));
  const requests=[];
  const bridge=http.createServer(async (req,res)=>{
    if(req.url==='/health')return res.end(JSON.stringify({ok:true,service:'dot-subagent-server',supportsPerRequestOptions:true,supportsHandoff:true}));
    let raw='';
    req.setEncoding('utf8');
    for await (const chunk of req) raw+=chunk;
    requests.push({res,body:JSON.parse(raw)});
  });
  const dotPort=await listen(bridge);
  const tmp=http.createServer();
  const port=await listen(tmp);tmp.close();
  const base='http://127.0.0.1:'+port;
  for (const f of ['server.mjs','memory.mjs','catalog.mjs','updates.mjs','package.json','public']) fs.cpSync(path.join(here,f),path.join(root,f),{recursive:true});
  const child=spawn(process.execPath,['server.mjs'],{cwd:root,env:{...process.env,UI_HOST:'127.0.0.1',UI_PORT:String(port),
    DOT_SUPER_UPDATES:'off',DOT_PORT:String(dotPort),DOT_SERVER_SCRIPT:path.join(root,'unused-test-script'),CHATGPT_ACCESS_TOKEN:'dummy',CHATGPT_ACCOUNT_ID:'dummy'},stdio:'ignore'});
  t.after(async()=>{
    if(child.exitCode===null && !child.killed){ const done=once(child,'exit');child.kill();await done; }
    bridge.closeAllConnections();bridge.close();
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  });
  async function api(url,body,code=200,method=body?'POST':'GET'){
    const response=await fetch(base+'/api/'+url,{method,headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
    const json=await response.json();
    assert.equal(response.status,code,JSON.stringify(json).slice(0,200));
    return json;
  }
  async function waitUntil(fn) {
    for(let tries=0;tries<180;tries++) { if (await fn()) return; await delay(25); }
    assert.fail('等待测试事件超时');
  }
  await waitUntil(async()=>{try{return (await api('health')).ready;}catch{return false;}});
  const config = await api('config');
  assert.equal(config.updates.enabled,false);
  assert.equal((await fetch(base+'/api/updates/check',{method:'POST'})).status,403);
  const off=await fetch(base+'/api/updates/check',{method:'POST',headers:{'x-dot-check':'1'}});
  assert.equal((await off.json()).error,'disabled');
  for(const hidden of ['/config.local.json','/.git/config','/data/sessions','/logs/ui.log','/server.mjs']) {
    assert.equal((await fetch(base+hidden)).status,404);
  }
  const a=(await api('sessions',{agentName:'产品首页'},201)).session.id;
  const b=(await api('sessions',{agentName:'独立对话'},201)).session.id;
  const get=id=>api('sessions/'+id).then(x=>x.session);
  const post=(id,clientId,baseCount=0,status=202,images=[])=>api('sessions/'+id+'/messages',{text:'当前任务-'+id,clientId,baseCount,background:true,images},status);
  const lease = path.join(root,'logs','restart.lock');
  fs.writeFileSync(lease,'test');
  await post(a,'do-not-send',0,503);
  assert.equal((await get(a)).messages.length,0);
  fs.unlinkSync(lease);
  const image={dataUrl:'data:image/png;base64,'+'QUJD'.repeat(4096),name:'file.png'};
  await post(a,'client-A1',0,202,[image]);
  await waitUntil(()=>requests.length===1);
  assert.ok((await get(a)).pendingId);
  assert.equal((await get(a)).messages.length,1);
  assert.equal((await post(a,'client-A1')).duplicate,true);
  await post(a,'other-001',0,409);
  await api('sessions/'+a,undefined,409,'DELETE');
  await api('sessions/'+a,{model:'new'},409,'PATCH');
  await api('sessions/'+a,{agentName:'已重命名'},200,'PATCH');
  await post(b,'client-B1');
  const activity=await api('activity');
  assert.deepEqual(activity.jobs.map(j=>j.position),[0,1]);
  assert.equal(requests.length,1);
  assert.ok(JSON.stringify(activity).length<1024);
  function reply(i,text,mode='spawn',note='原始记录'){
    const {body,res}=requests[i];
    const k=body.handoff;
    res.end(JSON.stringify({ok:true,markersFound:true,agentKey:body.agentKey,answer:[
      'ROUTE_'+k+' 1 '+mode,text,'MEM_'+k,note,'DONE_'+k
    ].join('\n')}));
  }
  reply(0,'正文里的关键字 Delta728');
  await waitUntil(()=>requests.length===2);
  assert.doesNotMatch(requests[1].body.prompt,/原始记录/);
  requests[1].res.end(JSON.stringify({answer:'来自别的房间消息',markersFound:false}));
  await waitUntil(async()=>!(await api('activity')).jobs.length);
  const saved=await get(a);
  assert.equal(saved.agentName,'已重命名');
  assert.equal(saved.memory.agents[0].mode,'created');
  assert.equal(saved.messages.length,2);
  assert.equal((await get(b)).failure,'unconfirmed');
  assert.equal((await get(b)).messages.length,1);
  const hits=await api('search',{query:'delta728'});
  assert.equal(hits.hits[0].index,1);
  assert.equal(hits.hits[0].id,a);
  assert.doesNotMatch(JSON.stringify(hits),/base64|原始记录/);
  assert.doesNotMatch(await (await fetch(base+'/api/sessions/'+a+'/export')).text(),/ROUTE_|MEM_|原始记录/);
  assert.ok((await post(a,'client-A1')).duplicate);
  await post(a,'client-A2',0,409);
  await post(a,'client-A2',2);
  await waitUntil(()=>requests.length===3);
  assert.match(requests[2].body.prompt,/原始记录/);
  assert.equal(requests[2].body.agentKey,requests[0].body.agentKey);
  reply(2,'下一轮','reuse');
  await waitUntil(async()=>!(await api('activity')).jobs.length);
  assert.equal((await get(a)).memory.agents[0].mode,'continued');
  assert.equal((await api('search',{query:'下一轮'})).hits[0].index,3);
  await post(a,'client-A3',4);
  await waitUntil(()=>requests.length===4);
  reply(3,'已恢复','spawn');
  await waitUntil(async()=>!(await api('activity')).jobs.length);
  assert.equal((await get(a)).memory.agents[0].mode,'rebuilt');
  await post(a,'client-A4',6,400,[{dataUrl:'not-an-image'}]);
  await api('sessions/'+a,undefined,200,'DELETE');
  assert.equal((await api('search',{query:'下一轮'})).hits.length,0);
  assert.equal((await api('sessions')).sessions.length,1);
  assert.equal((await fetch(base+'/api/sessions',{method:'POST',headers:{Origin:'https://example.invalid'},body:'{}'})).status,403);
});
