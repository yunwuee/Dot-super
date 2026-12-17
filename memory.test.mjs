import test from 'node:test';
import assert from 'node:assert/strict';
import {plan,finish} from './memory.mjs';
import tools from './public/context.js';

function turn(session,actions) {
  const {key} = plan(session,'新请求');
  const answer = actions.map((a,i)=>[
    'ROUTE_'+key+' '+(i+1)+' '+a, '回答'+i,'MEM_'+key,'进度'+i,'DONE_'+key
  ].join('\n')).join('\r\n');
  return finish(session,{answer},key,'');
}
test('并行代理单独记录创建、续聊、重建与前次摘要', () => {
  const s={count:2,messages:[{role:'user',content:'测试'}]};
  const first=turn(s,['spawn','spawn']);
  assert.deepEqual(first.memory.agents.map(a=>a.mode),['created','created']);
  assert.equal(first.answer,'回答0\n\n回答1');
  assert.deepEqual(first.memory.agents.map(a=>a.note),['进度0','进度1']);
  s.memory=first.memory;
  s.messages.push({role:'assistant',content:first.answer},{role:'user',content:'继续'});
  assert.match(plan(s,'本轮').prompt,/进度1/);
  assert.deepEqual(turn(s,['reuse','spawn']).memory.agents.map(a=>a.mode),['continued','rebuilt']);
  assert.deepEqual(turn(s,['reuse','reuse']).memory.agents.map(a=>a.mode),['continued','continued']);
  assert.doesNotMatch(plan({count:1},'独立').prompt,/进度1/);
});

test('缺少总结时保留上次完整记忆，其他代理的回答不会混入补录', () => {
  const s={count:2,messages:[{role:'user',content:'继续'}]};
  const long='重要约束'.repeat(230);
  s.memory={agents:[{source:'agent',note:long},{source:'agent',note:'二号文件'}]};
  for(let i=0;i<4;i++) {
    const {key}=plan(s,'继续');
    const answer='ROUTE_'+key+' 1 reuse\n一号说完成了\nROUTE_'+key+' 2 unknown\n二号还要修订';
    s.memory=finish(s,{answer},key,'').memory;
    assert.ok(s.memory.agents[0].note.startsWith(long));
    assert.doesNotMatch(s.memory.agents[0].note,/二号/);
    assert.equal(s.memory.agents[1].mode,'unknown');
    assert.equal(s.memory.agents[0].source,'extract');
  }
});

test('截断、重复标记和正文中的相似文字',()=>{
  const s={count:1,messages:[{role:'user',content:'测试'}]};
  const {key}=plan(s,'');
  const answer=['ROUTE_'+key+' 1 spawn','ROUTE_'+key+' 1 reuse',
    '例子是 MEM_'+key+'。','MEM_'+key,'不要在正文里显示'].join('\n');
  const r=finish(s,{answer},key,'');
  assert.equal(r.answer,'例子是 MEM_'+key+'。');
  assert.equal(r.memory.agents[0].mode,'unknown');
  assert.equal(r.memory.agents[0].source,'extract');
  assert.throws(()=>finish(s,{answer:'MEM_'+key+'\n没有正文\nDONE_'+key},key,''));
});
test('自动记忆去除明显凭据，正文原样保留',()=>{
  const s={count:1,messages:[]};
  const {key}=plan(s,'');
  const answer=['示例内容','MEM_'+key,'路径 A，password=sample_phrase api_key:demo123\nBearer 12345678abcdef','DONE_'+key].join('\n');
  const r=finish(s,{answer},key,'');
  assert.equal(r.answer,'示例内容');
  assert.doesNotMatch(r.memory.agents[0].note,/sample_phrase|demo123|12345678abcdef/);
  assert.match(r.memory.agents[0].note,/路径 A/);
});
test('长会话保留首条要求和超长末条的首尾，限制历史预算',()=>{
  const messages=Array.from({length:1000},(_,i)=>({role:i%2?'assistant':'user',content:'第'+i+'次记录 '+'进度'.repeat(300)}));
  messages.at(-1).content='最新起点'+'长'.repeat(50000)+'最新终点';
  const history=tools.historyContext(messages);
  assert.ok(history.length<=18000);
  for (const term of ['第0次记录','最新起点','最新终点']) assert.ok(history.includes(term));
  assert.deepEqual(tools.historyEntries([{role:'user',images:[{name:'a.png',dataUrl:'secret-image'}]}]),['用户： [附件名：a.png]']);
});
