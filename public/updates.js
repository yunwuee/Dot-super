// Notifications only. Updates are always reviewed and installed by the user.
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const prefix = 'dot.release.';
  const read = name => { try { return localStorage.getItem(prefix+name); } catch { return null; } };
  const write = (name,value) => {
    try { localStorage.setItem(prefix+name,value); } catch { /* optional cache */ }
  };
  const errors = {
    'network':'暂时无法访问 GitHub，请稍后重试。聊天不受影响。',
    'rate-limit':'GitHub 暂时限制了检查频率，请稍后重试。',
    'invalid-release':'没有可识别的稳定版本，请查看发布记录。',
    'no-release':'暂未找到稳定版，请查看发布记录。',
    'disabled':'服务端已关闭版本检查。'
  };
  let info, result, busy=false, automatic=false;
  const dialog=$('updatesDialog');
  const skipped = () => result?.available && read('skip')===result.latest;
  const isRecent = () => {
    const age = Date.now()-result?.checkedAt;
    return age>=0 && age<info.interval;
  };
  function render() {
    const latest = result?.latest;
    const available=!!(info.enabled && result?.available && /^v?\d+\.\d+\.\d+$/.test(result.tag) && /^\d+\.\d+\.\d+$/.test(latest));
    const label='v'+info.version;
    const showNotice=available && automatic && !skipped() && !dialog.open && Number(read('later'))<=Date.now();
    $('releaseNotice').hidden=!showNotice;
    $('releaseLabel').textContent=available ? '发现新版本 v'+latest : '';
    $('versionBtn').classList.toggle('has-update',available && !skipped());
    $('versionNumber').textContent=available && !skipped() ? '有更新' : label;
    $('versionBtn').title=available ? '查看新版本 v'+latest : '版本与更新';
    $('currentVersion').textContent='当前版本 '+label;
    $('autoCheck').checked=automatic;
    $('autoCheck').disabled=!info.enabled;
    $('manualCheck').disabled=busy || !info.enabled;
    $('manualCheck').textContent=busy ? '检查中…' : '检查更新';
    $('releaseLink').href=info.releasePage+(available ? '/tag/'+result.tag : '');
    $('releaseLink').textContent=available ? '查看新版与下载 ↗' : '查看发布记录 ↗';
    $('skipVersion').hidden=!available;
    $('skipVersion').textContent=skipped()?'恢复提醒':'跳过此版本';
    $('checkTime').textContent=result?.checkedAt ? '上次检查 '+new Date(result.checkedAt).toLocaleString('zh-CN',{hour12:false}) : '';
    $('checkStatus').textContent=!info.enabled ? errors.disabled : busy ? '正在查询 GitHub Releases…'
      : !result ? '尚未检查新版本。'
      : result.error ? errors[result.error] || errors.network
      : available ? '新版本 v'+latest+(skipped()?' · 已跳过':' 已发布')
      : latest===info.version ? '已是最新稳定版。' : '当前版本高于已发布的稳定版。';
  }
  async function check(manual) {
    if (!info.enabled || busy) return;
    if (!manual && (!automatic || document.hidden || !navigator.onLine || isRecent())) return;
    busy=true;
    render();
    try {
      const response=await fetch('/api/updates/check'+(manual?'?manual=1':''),{
        method:'POST',headers:{'X-Dot-Check':'1'},signal:AbortSignal.timeout(12000)
      });
      if (!response.ok) throw new Error();
      result=await response.json();
      write('cache',JSON.stringify({version:info.version,result}));
    } catch {
      result={error:'network',checkedAt:Date.now()};
    } finally {
      busy=false;
      render();
    }
  }
  function openPanel() {
    if (!info) return;
    dialog.showModal();
    render();
  }
  function init(config) {
    if (!config || info) return;
    info=config;
    automatic=info.enabled && read('auto')!=='off';
    try {
      const cache=JSON.parse(read('cache'));
      if (cache?.version===info.version && Number.isFinite(cache.result?.checkedAt)) result=cache.result;
    } catch {}
    $('versionBtn').onclick=openPanel;
    $('releaseOpen').onclick=openPanel;
    $('manualCheck').onclick=()=>check(true);
    $('skipVersion').onclick=()=>{
      write('skip',skipped()?'':result.latest);
      render();
    };
    $('autoCheck').onchange=e=>{
      automatic=e.target.checked;
      write('auto',automatic?'on':'off');
      render();
      if (automatic) check(false);
    };
    function later() {
      if (result?.available) write('later',String(Date.now()+info.interval));
      render();
    }
    $('releaseLater').onclick=later;
    dialog.addEventListener('close',later);
    const onVisible=()=>{if (!document.hidden) { render(); check(false); }};
    document.addEventListener('visibilitychange',onVisible);
    window.addEventListener('online',onVisible);
    window.addEventListener('storage',e=>{
      if (!e.key?.startsWith(prefix)) return;
      automatic=info.enabled && read('auto')!=='off';
      render();
    });
    render();
    if (info.enabled) {
      setTimeout(()=>check(false),1800);
      setInterval(onVisible,60*60*1000);
    }
  }
  window.DotUpdates={init};
})();
