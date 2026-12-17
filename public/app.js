(() => {
  'use strict';

  const { historyEntries, extractNotes } = window.DotContext;
  const MAX_IMAGES = 8;
  const MAX_IMAGE_EDGE = 1600;
  const $ = (id) => document.getElementById(id);

  const state = {
    config: null,
    sessions: [],
    current: null,
    pending: false,
    pendingSessionId: null,
    attachments: [],
    health: { ready: false },
    error: '',
    loading: true,
    creatingAgent: false,
    submitting: false,
    patching: false,
    preparing: false,
    jobs: new Map(),
    unread: new Set(),
    revision: null,
    skipped: 0,
    sidebarOpen: false,
  };

  const els = {
    sidebar: $('sidebar'),
    scrim: $('scrim'),
    sidebarClose: $('sidebarClose'),
    menuBtn: $('menuBtn'),
    newAgentBtn: $('newAgentBtn'),
    agentList: $('agentList'),
    agentCount: $('agentCount'),
    topbarControls: $('topbarControls'),
    activeName: $('activeName'),
    modelSelect: $('modelSelect'),
    effortSelect: $('effortSelect'),
    countSelect: $('countSelect'),
    moreMenu: $('moreMenu'),
    exportBtn: $('exportBtn'),
    deleteBtn: $('deleteBtn'),
    thread: $('thread'),
    threadInner: $('threadInner'),
    attachStrip: $('attachStrip'),
    composer: $('composer'),
    input: $('input'),
    attachBtn: $('attachBtn'),
    sendBtn: $('sendBtn'),
    sendLabel: $('sendLabel'),
    composerError: $('composerError'),
    fileInput: $('fileInput'),
    lightbox: $('lightbox'),
    lightboxImg: $('lightboxImg'),
    lightboxClose: $('lightboxClose'),
  };

  /* ------------------------------------------------------------------------ */
  /* Utilities                                                                */
  /* ------------------------------------------------------------------------ */

  const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
  function esc(v) {
    return String(v ?? '').replace(/[&<>"']/g, (c) => ESC[c]);
  }
  function uid() {
    if (globalThis.crypto?.randomUUID) return crypto.randomUUID();
    return 'id-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
  }
  function shortTime(iso) {
    const d = iso ? new Date(iso) : new Date();
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`;
  }
  function findImage(session, imageId) {
    for (const m of session?.messages || []) {
      for (const img of m.images || []) {
        if (img.id === imageId) return img;
      }
    }
    return null;
  }

  async function api(path, options = {}) {
    const res = await fetch(path, {
      signal: options.signal || AbortSignal.timeout(options.method === 'POST' ? 60000 : 20000),
      ...options,
      headers: { 'Content-Type': 'application/json', ...(options.headers || {}) },
    });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok || (data && data.ok === false)) {
      const msg = data && data.error ? data.error : `请求失败 (${res.status})`;
      throw Object.assign(new Error(msg), { status: res.status });
    }
    if (!data) throw new Error('服务返回格式有误，请稍后重试。');
    return data;
  }

  /* ------------------------------------------------------------------------ */
  /* Markdown (safe, small, enough for conversation answers)                  */
  /* ------------------------------------------------------------------------ */

  // Inline markup is applied to raw text once. Never run substitutions inside generated HTML.
  function renderInline(text) {
    const tokens = /`([^`\n]+)`|\[([^\]\n]{1,500})\]\((https?:\/\/[^\s<>"')]+)\)|\*\*([^*\n]+)\*\*|(?:^|(?<=\s))\*([^*\n]+)\*/g;
    let start = 0, out = '';
    for (const match of text.matchAll(tokens)) {
      out += esc(text.slice(start,match.index));
      const [,code,label,href,strong,em] = match;
      if (code) out += '<code>'+esc(code)+'</code>';
      else if (href) out += '<a href="'+esc(href)+'" target="_blank" rel="noopener noreferrer">'+esc(label)+'</a>';
      else if (strong) out += '<strong>'+esc(strong)+'</strong>';
      else out += '<em>'+esc(em)+'</em>';
      start = match.index+match[0].length;
    }
    return out + esc(text.slice(start));
  }

  function renderMarkdown(raw) {
    const lines = String(raw ?? '').replace(/\r\n?/g,'\n').split('\n');
    const out = [];
    let paragraph = [], list = '';
    function close() {
      if (paragraph.length) out.push('<p>'+paragraph.map(renderInline).join('<br>')+'</p>');
      if (list) out.push('</'+list+'>');
      list = '';
      paragraph = [];
    }
    const cells = line => line.trim().replace(/^\||\|$/g,'').split(/(?<!\\)\|/).map(v=>v.trim().replace(/\\\|/g,'|'));
    for (let i=0; i<lines.length; i++) {
      const line = lines[i], trimmed = line.trim();
      let m;
      if ((m = /^(`{3,}|~{3,})(.*)$/.exec(trimmed))) {
        close();
        const code = [], lang = m[2].trim().split(/\s+/)[0].slice(0,32);
        const end = new RegExp('^'+m[1][0]+'{'+m[1].length+',}$');
        while (++i < lines.length && !end.test(lines[i].trim())) code.push(lines[i]);
        out.push('<div class="snippet"><div class="snippet-bar"><span>'+esc(lang||'代码')+
          '</span><button type="button" class="copy-code" aria-label="复制代码">复制代码</button></div>'+
          '<pre tabindex="0"><code>'+esc(code.join('\n'))+'</code></pre></div>');
      } else if (trimmed.includes('|') && lines[i+1]?.includes('|') &&
          cells(lines[i+1]).every(c=>/^:?-{3,}:?$/.test(c)) && cells(trimmed).length===cells(lines[i+1]).length) {
        close();
        const headers = cells(trimmed);
        const row = (values,tag) => '<tr>'+headers.map((_,j)=>'<'+tag+'>'+renderInline(values[j]||'')+'</'+tag+'>').join('')+'</tr>';
        out.push('<div class="table-wrap" tabindex="0"><table><thead>'+row(headers,'th')+'</thead><tbody>');
        i++;
        while (i+1<lines.length && lines[i+1].includes('|') && !lines[i+1].trim().startsWith('```')) {
          out.push(row(cells(lines[++i]),'td'));
        }
        out.push('</tbody></table></div>');
      } else if (!trimmed) close();
      else if ((m=/^(#{1,5})\s+(.+)$/.exec(trimmed))) {
        close();
        const level=m[1].length+1;
        out.push('<h'+level+'>'+renderInline(m[2])+'</h'+level+'>');
      } else if ((m=/^(?:([-*+])|(\d{1,9})[.)])\s+(.+)$/.exec(trimmed))) {
        const tag=m[1]?'ul':'ol';
        if (list!==tag) {
          close();
          list=tag;
          out.push(tag==='ul'?'<ul>':'<ol start="'+Number(m[2])+'">');
        }
        out.push('<li>'+renderInline(m[3])+'</li>');
      } else if ((m=/^>\s?(.*)$/.exec(trimmed))) {
        close(); out.push('<blockquote>'+renderInline(m[1])+'</blockquote>');
      } else if (/^---+$/.test(trimmed)) {
        close(); out.push('<hr>');
      } else {
        if (list) close();
        paragraph.push(line);
      }
    }
    close();
    return out.join('\n');
  }

  /* ------------------------------------------------------------------------ */
  /* Rendering                                                                */
  /* ------------------------------------------------------------------------ */

  function imageButtonHtml(img) {
    return `<button type="button" class="msg-image" data-img-id="${esc(img.id)}" aria-label="查看图片 ${esc(img.name || '')}">
      <img src="${esc(img.dataUrl)}" alt="${esc(img.name || '图片')}" loading="lazy">
    </button>`;
  }

  async function copyMessage(button) {
    const isCode = button.classList.contains('copy-code');
    const text = isCode ? button.closest('.snippet').querySelector('code').textContent
      : state.current?.messages[Number(button.dataset.copy)]?.content;
    if (!text || button.disabled) return;
    button.disabled = true;
    const status = button.querySelector('[role=status]');
    try {
      await navigator.clipboard.writeText(text);
      button.classList.add('copied');
      button.removeAttribute('title');
      if (isCode) { button.textContent = '✓'; button.setAttribute('aria-label','已复制'); }
      else status.textContent = '已复制';
    } catch {
      toast('复制失败，请手动复制');
    }
    setTimeout(() => {
      button.classList.remove('copied');
      button.title = button.getAttribute('aria-label');
      if (isCode) { button.textContent = '复制代码'; button.setAttribute('aria-label','复制代码'); }
      else status.textContent = '';
      button.disabled = false;
    }, 1600);
  }

  function messageHtml(m, index) {
    const label = m.role === 'user' ? '复制提问' : '复制回复';
    const copy = m.content ? `<button type="button" class="copy-message" data-copy="${index}" aria-label="${label}" title="${label}">
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round">
        <rect x="3" y="8" width="13" height="13" rx="4"/><path d="M8 5a4 4 0 0 1 3.5-2H17a4 4 0 0 1 4 4v5.5a4 4 0 0 1-2 3.5"/>
      </svg>
      <svg class="copy-check" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m3.5 12.5 6 6 11-13"/></svg>
      <span role="status"></span>
    </button>` : '';
    if (m.role === 'user') {
      const images = (m.images || []).map(imageButtonHtml).join('');
      return `
        <article class="msg msg-user">
          <div class="user-bubble">
            ${images ? `<div class="user-images">${images}</div>` : ''}
            ${m.content ? `<div class="user-text">${esc(m.content)}</div>` : ''}
          </div>
          <div class="message-actions"><time>${esc(shortTime(m.createdAt))}</time>${copy}</div>
        </article>`;
    }
    return `
      <article class="msg msg-assistant">
        <div class="assistant-body">
          <div class="assistant-content">${renderMarkdown(m.content || '')}</div>
          <div class="message-actions">${copy}<time>${esc(shortTime(m.createdAt))}</time></div>
        </div>
      </article>`;
  }

  function pendingHtml() {
    const s = state.current;
    if (!s) return '';
    const position = state.jobs.get(s.id)?.position;
    const progress = state.submitting ? '正在提交' : position > 0 ? '排队中，前面还有 '+position+' 个任务' : '正在思考';
    return `
      <article class="msg msg-assistant msg-pending">
        <div class="assistant-body">
          <div class="assistant-content">
            <span class="typing-line"><span class="typing-dots"><i></i><i></i><i></i></span><span id="progressText">${progress}</span></span>
          </div>
        </div>
      </article>`;
  }

  const failures = {
    timeout:'等待回复超时，请检查任务是否已完成再决定是否重发。',
    login:'Dot 登录状态可能已过期，请重新登录并重启服务。',
    interrupted:'服务重启中断了此次等待，任务可能仍在远端运行。',
    unconfirmed:'未能确认回复属于本轮，未写入对话。'
  };
  let renderedId, renderedMessages = [];
  function renderThread() {
    if (state.loading) {
      els.threadInner.innerHTML = '<div class="thread-loading">正在载入…</div>';
      renderedId = null;
      renderedMessages = [];
      return;
    }
    const messages = state.current?.messages || [];
    const root = els.threadInner;
    let kept = 0;
    if (renderedId === state.current?.id) {
      while (kept < messages.length && kept < renderedMessages.length && messages[kept].id &&
             renderedMessages[kept] === messages[kept].id) kept++;
    }
    while (root.childElementCount > kept) root.lastElementChild.remove();
    const parts = messages.slice(kept).map((m,i)=>messageHtml(m,i+kept));
    if (state.pending) parts.push(pendingHtml());
    if (state.current?.failedId && !state.pending) {
      const reason = failures[state.current.failure] || '回复未完成，提问已保留。';
      parts.push('<div class="failed-turn" role="status">'+esc(reason)+'<button type="button" data-restore>恢复到输入框</button></div>');
    }
    if (parts.length) root.insertAdjacentHTML('beforeend',parts.join(''));
    renderedMessages = messages.map(m=>m.id);
    renderedId = state.current?.id;
    requestAnimationFrame(updateJump);
  }

  const query = $('historyQuery');
  const searchBox = $('historySearch');
  const mobile = matchMedia('(max-width:900px)');
  const searchResults = new Map();
  let searchTimer, searchRequest, searching = false, partial = false;

  function setSearch(show) {
    searchBox.hidden = !show;
    $('searchBtn').setAttribute('aria-expanded', String(show));
    if (show) {
      openSidebar();
      query.focus();
      query.select();
    } else {
      query.value = '';
      filterHistory();
      searchResults.clear();
    }
  }

  function filterHistory({reset=true}={}) {
    clearTimeout(searchTimer);
    searchRequest?.abort();
    searchRequest = null;
    partial = false;
    if (batch && reset) batchMode(false);
    const term = query.value.trim();
    searching = !!term && !!state.sessions.length;
    if (reset) {
      searchResults.clear();
      els.agentList.scrollTop = 0;
    }
    renderSidebar();
    if (!searching) return;
    searchTimer = setTimeout(async () => {
      searchRequest = new AbortController();
      const controller = searchRequest;
      const {signal} = controller;
      const timeLimit = setTimeout(()=>controller.abort(), 20000);
      try {
        const data = await api('/api/search', {method:'POST',body:JSON.stringify({query:term}),signal});
        if (signal.aborted) return;
        searchResults.clear();
        for (const hit of data.hits) searchResults.set(hit.id,hit);
        partial = !!data.skipped;
      } catch {
        if (controller === searchRequest) partial = true;
      } finally {
        clearTimeout(timeLimit);
        if (signal === searchRequest?.signal && term === query.value.trim()) {
          searching = false;
          renderSidebar();
        }
      }
    }, 180);
  }

  const rowMenu = $('rowMenu');
  let pinned = new Set(), batch = false, menuId, toastTimer;
  const picked = new Set();
  try { pinned = new Set(JSON.parse(localStorage.getItem('dot.pinned') || '[]')); } catch {}
  function persistPins() {
    try { localStorage.setItem('dot.pinned',JSON.stringify([...pinned])); } catch {}
  }
  function toast(text) {
    clearTimeout(toastTimer);
    $('historyToast').textContent = text;
    $('historyToast').hidden = false;
    toastTimer = setTimeout(() => $('historyToast').hidden = true, 2500);
  }
  function batchMode(on) {
    picked.clear();
    batch = on;
    renderSidebar();
  }
  function togglePick(id) {
    if (picked.has(id)) picked.delete(id);
    else picked.add(id);
    renderSidebar();
  }
  function busy() {
    return state.creatingAgent || state.submitting || state.preparing || state.loading;
  }
  async function removeRows(ids) {
    if (!ids.length || busy()) return;
    if (ids.some(id=>state.jobs.has(id) || id === state.pendingSessionId)) return toast('所选对话仍有任务正在处理，请等待完成');
    const label = ids.length === 1 ? '「' + state.sessions.find(s => s.id === ids[0])?.agentName + '」' : ids.length+' 条对话';
    if (!confirm('确定删除'+label+'及其本地记录？此操作无法撤销。')) return;
    let failed = 0;
    for (const id of ids) {
      try {
        const result = await api('/api/sessions/'+id, {method:'DELETE'});
        if (result.cleanupWarning) toast('对话已删除，部分附件或记录文件未能清除。');
        if (state.current?.id === id) switchDraft(null);
        eraseDraft(id);
        clearSending(id);
        state.unread.delete(id);
        pinned.delete(id);
      } catch { failed++; }
    }
    persistPins();
    batchMode(false);
    await refreshSessions();
    renderAll();
    if (failed) toast(failed+' 条对话未删除，请稍后重试');
  }
  function showRowMenu(button) {
    menuId = button.dataset.menu;
    $('rowMenu').querySelector('[data-task=pin] span').textContent = pinned.has(menuId) ? '取消置顶' : '置顶';
    const rect = button.getBoundingClientRect();
    rowMenu.showPopover();
    rowMenu.style.left = Math.max(8,Math.min(rect.left-5,innerWidth-rowMenu.offsetWidth-8))+'px';
    rowMenu.style.top = Math.max(8,Math.min(rect.bottom+4,innerHeight-rowMenu.offsetHeight-8))+'px';
    rowMenu.querySelector('button').focus({preventScroll:true});
  }
  async function rowAction(task) {
    const id = menuId;
    rowMenu.hidePopover();
    const item = state.sessions.find(s => s.id === id);
    if (!item) return;
    if (task === 'multi') { batchMode(true); togglePick(id); }
    if (task === 'pin') {
      if (pinned.has(id)) pinned.delete(id); else pinned.add(id);
      persistPins();
      renderSidebar();
      els.agentList.scrollTop = 0;
    }
    if (task === 'rename') {
      const name = prompt('对话名称（最多 48 个字符）',item.agentName)?.trim();
      if (!name || name === item.agentName) return;
      const data = await api('/api/sessions/'+id,{method:'PATCH',body:JSON.stringify({agentName:name.slice(0,48)})});
      if (state.current?.id === id) state.current.agentName = data.session.agentName;
      await refreshSessions();
      renderTopbar();
    }
    if (task === 'share') {
      const response = await fetch('/api/sessions/'+id+'/export');
      if (!response.ok) throw new Error('导出失败');
      const text = await response.text();
      if (navigator.share) {
        try { await navigator.share({title:item.agentName,text}); return; }
        catch (err) { if (err.name === 'AbortError') return; }
      }
      await navigator.clipboard.writeText(text);
      toast('对话已复制，可粘贴分享');
    }
    if (task === 'delete') await removeRows([id]);
  }

  function renderSidebar() {
    const focused = document.activeElement?.closest('.agent-item');
    const term = query.value.trim().toLowerCase();
    const today = new Date();
    const day = d => Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000;
    const highlight = value => {
      const i = term ? value.toLowerCase().indexOf(term) : -1;
      if (i < 0) return esc(value);
      return esc(value.slice(0,i)) + '<mark>' + esc(value.slice(i,i+term.length)) + '</mark>' + esc(value.slice(i+term.length));
    };
    let count = 0, previous = '';
    const rows = [];
    for (const s of [...state.sessions].sort((a,b) => Number(pinned.has(b.id))-Number(pinned.has(a.id)))) {
      const title = s.agentName || '未命名对话';
      let preview = s.lastPreview || (s.hasImages ? '图片消息' : '');
      let match = -1;
      if (term) {
        const hit = searchResults.get(s.id);
        if (hit) { match = hit.index; preview = hit.preview; }
        else if (!title.toLowerCase().includes(term)) continue;
      }
      count++;
      const date = new Date(s.updatedAt || s.createdAt);
      const age = day(today) - day(date);
      const group = pinned.has(s.id) ? '置顶' : age <= 0 ? '今天' : age < 7 ? '7 天内' : age < 30 ? '30 天内' : '更早';
      if (previous !== group && !term) rows.push(`<div class="history-period">${group}${!previous && !batch ? '<button class="batch-start" aria-label="多选" title="多选">'+rowMenu.querySelector('[data-task=multi] svg').outerHTML+'</button>' : ''}</div>`);
      previous = group;
      const active = s.id === state.current?.id;
      const job = state.jobs.get(s.id);
      const status = job ? (job.position ? '排队中' : '正在生成') : s.failed ? '回复未完成' : state.unread.has(s.id) ? '有新回复' : '';
      const kind = job ? (job.position ? 'queued' : 'working') : s.failed ? 'failed' : 'unread';
      rows.push(`<div class="history-row${active ? ' active' : ''}">
        <button type="button" class="agent-item${active?' active':''}" data-id="${esc(s.id)}" data-match="${match}" title="${esc(title)}" ${active?'aria-current="true"':''} ${batch?'aria-pressed="'+picked.has(s.id)+'"':''}>
          ${batch ? '<span class="pick-box">'+(picked.has(s.id)?'✓':'')+'</span>' : ''}
          <span class="agent-copy"><span class="agent-name">${highlight(title)}</span>
          ${term && preview ? '<span class="agent-preview">'+highlight(preview)+'</span>' : ''}</span>
          ${status ? '<span class="job-dot '+kind+'" aria-label="'+status+'" title="'+status+'"></span>' : ''}
        </button>
        ${batch ? '' : '<button class="row-more" data-menu="'+esc(s.id)+'" aria-label="更多操作 '+esc(title)+'" title="更多操作">•••</button>'}
      </div>`);
    }
    document.querySelector('.side-label').hidden = !term;
    els.agentCount.textContent = String(count);
    $('batchBar').hidden = !batch;
    $('pickedCount').textContent = '已选 '+picked.size;
    $('deletePicked').disabled = !picked.size;
    $('toggleAll').textContent = count && count === picked.size ? '清空' : '全选';
    if (searching || partial || !count) {
      const note = searching ? '正在搜索消息…' : partial ? '部分对话未能读取' : term ? '没有找到匹配的对话，试试其他关键词' : '发送消息后，对话会保存在这里。';
      rows.push(`<div class="agent-empty" role="status">${note}</div>`);
    }
    if (!term && state.skipped) rows.push('<div class="agent-empty">'+state.skipped+' 条记录无法读取，原文件已保留</div>');
    els.agentList.innerHTML = rows.join('');
    if (focused) els.agentList.querySelector('[data-id="'+CSS.escape(focused.dataset.id)+'"]')?.focus({preventScroll:true});
  }

  const modes = {created:'首次创建',continued:'原代理续聊',rebuilt:'重建 · 已传入上下文',unknown:'接续未确认'};
  function showMemory() {
    els.moreMenu.open = false;
    const session = state.current;
    const memory = session?.memory;
    const root = $('summaryText');
    root.replaceChildren();
    function line(tag, text, parent=root) {
      const el = document.createElement(tag);
      el.textContent = text;
      parent.appendChild(el);
      return el;
    }
    if (memory?.agents?.length) {
      const prefix = state.pending ? '当前任务处理中，上轮更新于 ' : session.failedId ? '本轮未完成，上轮更新于 ' : '更新于 ';
      line('small', prefix+new Date(memory.updatedAt).toLocaleString());
      memory.agents.forEach((a,i)=>{
        const block = line('section','');
        const heading = line('h3','代理 '+(i+1)+' · '+(modes[a.mode] || modes.unknown),block);
        line('span',a.source==='agent'?'子代理总结':'本地补录',heading);
        line('div',a.note || '暂无摘要',block);
      });
    } else {
      line('small','本地摘录 · 暂无子代理总结');
      line('section',extractNotes(historyEntries(session?.messages || [])) || '暂无消息');
    }
    if (!$('summaryDialog').open) $('summaryDialog').showModal();
    $('summaryDialog').scrollTop = 0;
  }

  function renderTopbar() {
    const current = state.current;
    els.topbarControls.hidden = !current;
    const home = !current?.messages?.length;
    document.querySelector('.main').classList.toggle('home', home);
    document.title = 'Dot-super';
    const agents = current?.memory?.agents || [];
    const states = [...new Set(agents.map(a=>a.mode))];
    const badge = $('memoryBadge');
    badge.hidden = home;
    badge.textContent = state.pending ? (state.jobs.get(current?.id)?.position ? '排队中' : '等待回报') : current?.failedId ? '本轮未完成' :
      states.length > 1 ? states.map(mode=>agents.filter(a=>a.mode===mode).length+({continued:'续聊',created:'新建',rebuilt:'重建',unknown:'未确认'})[mode]).join(' · ') :
      modes[states[0]] || '本地摘录';
    if (!current) {
      els.activeName.textContent = 'Dot-super';
      const saved = drafts.get(undefined)?.settings || readSettings();
      const defaults = saved ? {model:saved[0], effort:saved[1], count:saved[2]} : state.config?.defaults || {};
      for (const key of ['model','effort','count']) {
        const select = els[key + 'Select'];
        select.value = defaults[key] ?? '';
        if (!select.value && state.config) select.value = state.config.defaults[key];
        select.disabled = false;
        select.title = select.getAttribute("aria-label");
      }
      return;
    }
    els.activeName.textContent = current.agentName;
    els.modelSelect.value = current.model;
    els.effortSelect.value = current.effort;
    els.countSelect.value = String(current.count);
    const locked = (current.messages || []).length > 0;
    const lockNote = locked ? '这个子代理已经开始对话，模型、等级和子代理数已固定；如需更换请启动新的子代理。' : '';
    els.modelSelect.disabled = locked || state.pending;
    els.effortSelect.disabled = locked || state.pending;
    els.countSelect.disabled = locked || state.pending;
    els.modelSelect.title = lockNote;
    els.effortSelect.title = lockNote;
    els.countSelect.title = lockNote;

  }

  function renderAttachments() {
    if (!state.attachments.length) {
      els.attachStrip.hidden = true;
      els.attachStrip.innerHTML = '';
      return;
    }
    els.attachStrip.hidden = false;
    els.attachStrip.innerHTML = state.attachments.map((img, i) => `
      <div class="attach-item" title="${esc(img.name || '图片')}">
        <img src="${esc(img.dataUrl)}" alt="${esc(img.name || '图片')}">
        <button type="button" class="attach-remove" data-remove="${i}" aria-label="移除图片 ${esc(img.name || '')}">×</button>
      </div>`).join('');
  }

  function renderComposerError() {
    const msg = state.error;
    els.composerError.hidden = !msg;
    els.composerError.textContent = msg || '';
  }

  function updateComposerState() {
    const hasSession = !!state.config && !state.creatingAgent && !state.loading;
    const hasContent = els.input.value.trim().length > 0 || state.attachments.length > 0;
    const ready = !!state.health.ready;
    els.input.disabled = !hasSession;
    els.input.readOnly = !!state.submitting;
    for (const key of ['model', 'effort', 'count']) {
      const el = els[key + 'Select'];
      el.closest('.choice').classList.toggle('chosen', !!state.config && el.value !== String(state.config.defaults[key]));
    }
    els.input.placeholder = '给 Dot-super 发送消息';
    els.attachBtn.disabled = !hasSession || state.preparing || state.submitting;
    els.sendBtn.disabled = !hasSession || state.patching || state.pending || state.preparing || state.submitting || !hasContent || !ready;
    els.sendBtn.title = state.preparing ? '图片处理中' : state.pending ? '等待当前回复完成' : '发送 (Enter)';
    els.deleteBtn.disabled = busy() || state.pending;
    $('renameBtn').disabled = busy();
    els.sendLabel.textContent = state.pending ? '思考中' : '发送';
    els.sendBtn.setAttribute('aria-label',els.sendBtn.title);
    renderComposerError();
  }

  function updateHealthUi() {
    els.newAgentBtn.disabled = busy() || !state.config;
    if (state.config && !state.config.features?.activity) {
      state.health.ready = false;
      state.health.reason = '请用 start.cmd 启动新版服务，再刷新此页。';
    }
    const ready = !!state.health.ready;
    $('notice').textContent = state.preparing ? '正在处理图片…' : !ready && !state.loading && state.config
      ? (state.health.reason || '暂时无法连接 Dot，可继续查看对话和编辑草稿。正在重连…') : '';
    $('notice').hidden = !$('notice').textContent;
    updateComposerState();
  }

  function renderAll({ scroll = false } = {}) {
    renderSidebar();
    renderTopbar();
    renderThread();
    renderAttachments();
    updateHealthUi();
    if (scroll) scrollThreadBottom();
  }

  function updateJump() {
    const gap = els.thread.scrollHeight - els.thread.clientHeight - els.thread.scrollTop;
    $('jumpLatest').hidden = !state.current || gap < 180;
  }
  function scrollThreadBottom(smooth = false) {
    requestAnimationFrame(() => {
      els.thread.scrollTo({ top: els.thread.scrollHeight, behavior: smooth && !matchMedia('(prefers-reduced-motion:reduce)').matches ? 'smooth' : 'auto' });
      updateJump();
    });
  }

  /* ------------------------------------------------------------------------ */
  /* Data / sessions                                                          */
  /* ------------------------------------------------------------------------ */

  function populateSelects() {
    const cfg = state.config;
    if (!cfg) return;
    const fill = (select, items, valueKey = 'id', labelKey = 'label') => {
      select.innerHTML = items.map((it) => `<option value="${esc(it[valueKey])}">${esc(it[labelKey])}</option>`).join('');
    };
    fill(els.modelSelect, cfg.models);
    fill(els.effortSelect, cfg.efforts.map(e => ({ ...e, label: ({low:'轻度', medium:'中等', high:'高度'})[e.id] || e.label.split(' · ').pop() })));
    fill(els.countSelect, cfg.counts.map((n) => ({ id: String(n), label: `并行 ${n}` })));
  }

  // Activity carries only job IDs and a revision, even for threads with large images.
  let watchTimer, watchRunning = false, listGeneration = 0;
  function installList(data) {
    state.sessions = data.sessions || [];
    state.skipped = data.skipped || 0;
    state.jobs = new Map((data.jobs || []).map(job => [job.id,job]));
    state.revision = data.revision;
  }
  async function refreshSessions() {
    const generation = ++listGeneration;
    const data = await api('/api/sessions');
    if (generation !== listGeneration) return;
    const previous = state.sessions;
    installList(data);
    for (const old of previous) {
      if (old.pending && old.id !== state.current?.id && !state.jobs.has(old.id)) state.unread.add(old.id);
    }
    if (query.value.trim()) filterHistory({reset:false});
    else renderSidebar();
  }

  function watchSoon(delay) {
    clearTimeout(watchTimer);
    const active = state.pending || state.jobs.size;
    watchTimer = setTimeout(watch, delay ?? (document.hidden ? 6000 : active ? 1250 : 12000));
  }

  let lastHealth = 0;
  async function watch() {
    if (!state.config) return;
    if (watchRunning || busy()) { watchSoon(900); return; }
    watchRunning = true;
    const current = state.current;
    try {
      const checkHealth = !state.health.ready || Date.now()-lastHealth >= 11000;
      const data = await api(checkHealth ? '/api/health' : '/api/activity');
      if (checkHealth) { state.health = data; lastHealth = Date.now(); }
      if (state.revision !== data.revision) await refreshSessions();
      if (state.revision !== data.revision) return;
      if (current && current === state.current && !busy()) {
        const row = state.sessions.find(item=>item.id === current.id);
        const job = state.jobs.get(current.id);
        if (!row) {
          switchDraft(null);
          eraseDraft(current.id);
          toast('这条对话已在其他页面删除');
          renderAll();
        } else if (row.messageCount !== current.messages.length || !!job !== state.pending ||
                   (state.pending && current.pendingId !== job?.pendingId) || !!row.failed !== !!current.failedId) {
          const { session } = await api('/api/sessions/'+current.id);
          if (current !== state.current || busy()) return;
          const follow = els.thread.scrollHeight - els.thread.scrollTop - els.thread.clientHeight < 120;
          const restored = restoreSending(session);
          if (restored !== session && restored.pendingId === current.pendingId) return;
          trackReply(restored);
          if ($('summaryDialog').open) showMemory();
          renderAll({scroll:follow});
        } else {
          const status = $('progressText');
          if (status) status.textContent = job?.position ? '排队中，前面还有 '+job.position+' 个任务' : '正在思考';
          if (row.agentName !== current.agentName || state.pending) {
            current.agentName = row.agentName;
            renderTopbar();
          }
        }
      }
    } catch {
      state.health.ready = false;
    } finally {
      watchRunning = false;
      updateHealthUi();
      watchSoon(state.health.ready ? undefined : 3500);
    }
  }

  async function openSession(id, { initial = false, match = -1 } = {}) {
    if (busy() && !initial) return;
    state.loading = true;
    updateHealthUi();
    try {
      const data = await api(`/api/sessions/${id}`);
      state.error = '';
      switchDraft(restoreSending(data.session));
      state.unread.delete(id);
      state.loading = false;
      setSearch(false);
      closeSidebar();
      renderAll();
      const hit = els.threadInner.children[match];
      if (hit) {
        hit.scrollIntoView({block:'center'});
        hit.classList.add('search-hit');
        setTimeout(() => hit.classList.remove('search-hit'), 2200);
      } else if (scrollPositions.has(id)) {
        const top = scrollPositions.get(id);
        requestAnimationFrame(() => { if (state.current?.id === id) { els.thread.scrollTop = top; updateJump(); } });
      } else scrollThreadBottom();
      els.agentList.querySelector('.history-row.active')?.scrollIntoView({block:'nearest'});
    } catch (e) {
      state.loading = false;
      state.error = '读取会话失败，请重试。';
      renderAll();
    }
  }

  // Hold unacknowledged sends by conversation, independently of the next draft.
  const unsent = new Map();
  function sendingKey(id) { return 'dot.sending.'+id; }
  function cacheSending(session) {
    const message = session.messages.at(-1);
    const entry = {message,started:Date.now()};
    unsent.set(session.id,entry);
    try { sessionStorage.setItem(sendingKey(session.id), JSON.stringify(entry)); }
    catch {
      try {
        const compact = {...message, images:[]};
        sessionStorage.setItem(sendingKey(session.id), JSON.stringify({...entry,message:compact,missingImages:true}));
      } catch {}
    }
  }
  function clearSending(id) {
    unsent.delete(id);
    try { sessionStorage.removeItem(sendingKey(id)); } catch {}
  }
  function restoreSending(session) {
    const id = session.id;
    let cached = unsent.get(id);
    if (!cached) {
      try { cached = JSON.parse(sessionStorage.getItem(sendingKey(id))); } catch {}
    }
    if (!cached?.message?.id) return session;
    if (session.messages.some(m=>m.clientId===cached.message.id)) {
      clearSending(id);
      return session;
    }
    if (Date.now()-cached.started < 12000 && !session.pendingId) {
      return {...session,pendingId:cached.message.id,messages:[...session.messages,cached.message]};
    }
    // Do not retry an action automatically or overwrite any draft typed while waiting.
    const visible = state.current?.id === id;
    const draft = visible ? {text:els.input.value,images:state.attachments} : readDraft(id);
    const text = [cached.message.content,draft.text].filter(Boolean).join('\n');
    const images = [...(cached.message.images||[]),...(draft.images||[])];
    if (visible) {
      els.input.value = text;
      state.attachments = images;
      saveTextDraft();
      autoGrow();
    } else {
      drafts.set(id,{text,images});
      try { sessionStorage.setItem(draftKey(id),text); } catch {}
    }
    clearSending(id);
    state.error = '未收到提交确认，内容已恢复。请核实后再发送。'+(cached.missingImages?'请重新选择附件。':'');
    return session;
  }

  function remember(id) {
    try { id ? sessionStorage.setItem('dot.active', id) : sessionStorage.removeItem('dot.active'); } catch {}
  }

  function trackReply(session) {
    state.current = session;
    remember(session?.id);
    state.pending = !!session?.pendingId;
    state.pendingSessionId = state.pending ? session.id : null;
    watchSoon();
  }

  const scrollPositions = new Map();
  const drafts = new Map();
  function draftKey(id) { return 'dot.draft.'+(id || 'new'); }
  function readSettings() {
    try { return JSON.parse(sessionStorage.getItem('dot.choices')); } catch { return null; }
  }
  function saveSettings() {
    if (!state.current) {
      try { sessionStorage.setItem('dot.choices',JSON.stringify([els.modelSelect.value,els.effortSelect.value,els.countSelect.value])); } catch {}
    }
    updateComposerState();
  }
  function saveTextDraft() {
    const key = draftKey(state.current?.id);
    try {
      if (els.input.value) sessionStorage.setItem(key,els.input.value);
      else sessionStorage.removeItem(key);
    } catch { /* In-memory drafts still work when storage is full. */ }
  }
  function eraseDraft(id) {
    drafts.delete(id);
    if (!id) { try { sessionStorage.removeItem('dot.choices'); } catch {} }
    scrollPositions.delete(id);
    try { sessionStorage.removeItem(draftKey(id)); } catch {}
  }
  function readDraft(id) {
    if (drafts.has(id)) return drafts.get(id);
    try { return { text:sessionStorage.getItem(draftKey(id)) || '' }; } catch { return {}; }
  }
  function switchDraft(next) {
    if (state.current) {
      const distance = els.thread.scrollHeight - els.thread.clientHeight - els.thread.scrollTop;
      if (distance > 120) scrollPositions.set(state.current.id,els.thread.scrollTop);
      else scrollPositions.delete(state.current.id);
    }
    drafts.set(state.current?.id, { text: els.input.value, images: state.attachments });
    if (!state.current) {
      drafts.get(undefined).settings = [els.modelSelect.value, els.effortSelect.value, els.countSelect.value];
    }
    trackReply(next);
    const draft = readDraft(next?.id);
    if (next?.id) drafts.delete(next.id);
    els.input.value = draft?.text || '';
    state.attachments = draft?.images || [];
    autoGrow();
  }

  function startChat() {
    if (busy()) return;
    setSearch(false);
    switchDraft(null);
    state.error = '';
    closeSidebar();
    renderAll();
    els.input.focus();
  }

  let lastPatch = 0;
  async function patchCurrent(patch) {
    if (!state.current || busy() || (state.pending && !patch.agentName)) return;
    const id = state.current.id;
    const patchNumber = ++lastPatch;
    state.patching = true;
    updateComposerState();
    try {
      const data = await api(`/api/sessions/${id}`, { method: 'PATCH', body: JSON.stringify(patch) });
      if (patchNumber !== lastPatch) return;
      if (state.current?.id === id) {
        if (patch.agentName) state.current.agentName = data.session.agentName;
        else if (!state.pending && !state.submitting && !state.current.messages.length) trackReply(data.session);
      }
      await refreshSessions();
      if (state.current?.id !== id) return;
      state.error = '';
      renderTopbar();
      renderSidebar();
    } catch (e) {
      if (state.current?.id !== id || patchNumber !== lastPatch) return;
      state.error = '设置没有保存成功，请再试一次。';
      renderTopbar();
      renderComposerError();
    } finally {
      if (patchNumber === lastPatch) { state.patching = false; updateComposerState(); }
    }
  }

  function deleteCurrentAgent() {
    els.moreMenu.open = false;
    if (state.current) removeRows([state.current.id]).catch(()=>toast('删除失败，请稍后重试'));
  }

  /* ------------------------------------------------------------------------ */
  /* Send message                                                             */
  /* ------------------------------------------------------------------------ */

  function autoGrow() {
    els.input.style.height = 'auto';
    const max = window.innerWidth <= 900 ? 160 : 220;
    els.input.style.height = `${Math.min(els.input.scrollHeight, max)}px`;
  }

  async function sendMessage(e) {
    e?.preventDefault();
    if (state.pending || state.patching || busy() || !state.config) return;
    const text = els.input.value.trim();
    const images = state.attachments.slice();
    if (!text && !images.length) return;
    if (images.length > MAX_IMAGES || images.reduce((sum,x)=>sum+x.dataUrl.length,0)+new Blob([text]).size > 39*1024*1024) {
      state.error = '本次最多 8 张图片，总大小请控制在 39 MB 内。';
      renderComposerError();
      return;
    }
    if (!state.health.ready) return;
    if (!state.current) {
      state.creatingAgent = true;
      updateHealthUi();
      const options = { agentName: text.replace(/\s+/g, ' ').slice(0, 32) || '图片对话', model: els.modelSelect.value,
        effort: els.effortSelect.value, count: Number(els.countSelect.value) };
      for (const el of [els.modelSelect, els.effortSelect, els.countSelect]) el.disabled = true;
      try {
        const result = await api('/api/sessions', { method: 'POST', body: JSON.stringify(options) });
        trackReply(result.session);
        eraseDraft(undefined);
      } catch (err) {
        state.error = err.message || '创建对话失败';
        for (const el of [els.modelSelect, els.effortSelect, els.countSelect]) el.disabled = false;
        return;
      } finally {
        state.creatingAgent = false;
        updateHealthUi();
      }
    }
    const sid = state.current.id;
    remember(sid);
    const optimisticId = uid();
    state.current.messages.push({
      id: optimisticId,
      role: 'user',
      content: text,
      images: images.map((i) => ({ id: i.id, name: i.name, mime: i.mime, dataUrl: i.dataUrl, width: i.width, height: i.height })),
      createdAt: new Date().toISOString(),
    });
    cacheSending(state.current);
    state.submitting = true;
    state.pending = true;
    state.pendingSessionId = sid;
    state.error = '';
    state.attachments = [];
    els.input.value = '';
    saveTextDraft();
    autoGrow();
    renderAll({ scroll: true });
    scrollThreadBottom(true);

    try {
      const data = await api(`/api/sessions/${sid}/messages`, {
        method: 'POST',
        keepalive: !images.length && text.length < 9000,
        body: JSON.stringify({
          background: true, text, clientId:optimisticId, baseCount:state.current.messages.length-1,
          images: images.map((i) => ({ name: i.name, dataUrl: i.dataUrl, mime: i.mime, width: i.width, height: i.height })),
        }),
      });
      state.submitting = false;
      clearSending(sid);
      trackReply(data.session);
      renderAll({scroll:true});
      refreshSessions().catch(() => {});
    } catch (err) {
      if (!err.status) {
        state.submitting = false;
        // A navigation can reject fetch before the old document is discarded.
        // Keep the pending snapshot available to the new document.
        state.health.ready = false;
        trackReply({...state.current,pendingId:optimisticId});
        renderAll();
        return;
      }
      clearSending(sid);
      // A disconnected POST may already have been committed. Never replay it.
      try {
        const saved = (await api('/api/sessions/' + sid)).session;
        state.submitting = false;
        if (saved.messages.some(m=>m.clientId===optimisticId)) {
          trackReply(saved);
          renderAll({scroll:true});
          return;
        }
        if (err.status === 409) {
          trackReply(saved);
          state.attachments = [...images,...state.attachments];
          els.input.value = [text,els.input.value].filter(Boolean).join('\n');
          saveTextDraft();
          state.error = '其他页面已更新对话，本次内容未发送，已保留在输入框。';
          autoGrow();
          renderAll({scroll:true});
          refreshSessions().catch(()=>{});
          return;
        }
      } catch {}
      state.submitting = false;
      const cur = state.current;
      if (cur) cur.messages = cur.messages.filter((m) => m.id !== optimisticId);
      state.pending = false;
      state.pendingSessionId = null;
      state.attachments = [...images,...state.attachments];
      els.input.value = [text,els.input.value].filter(Boolean).join('\n');
      saveTextDraft();
      autoGrow();
      state.error = typeof err.message === 'string' && /[\u4e00-\u9fff]/.test(err.message)
        ? err.message
        : '子代理暂时没有回复，请再试一次。';
      renderAll();
      setTimeout(() => els.input.focus(), 30);
    }
  }

  /* ------------------------------------------------------------------------ */
  /* Image attachments                                                        */
  /* ------------------------------------------------------------------------ */

  function readAsDataUrl(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(new Error('图片读取失败'));
      reader.readAsDataURL(file);
    });
  }

  function loadImage(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = () => reject(new Error('图片格式无法读取'));
      img.src = dataUrl;
    });
  }

  async function prepareImage(file) {
    if (!file || !file.type || !file.type.startsWith('image/')) throw new Error('只能添加图片');
    const original = await readAsDataUrl(file);
    const img = await loadImage(original);
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    let dataUrl = original;
    let mime = file.type;
    let width = w;
    let height = h;

    const isSmallPng = file.type === 'image/png' && file.size <= 1.3 * 1024 * 1024;
    if (!isSmallPng || w > MAX_IMAGE_EDGE || h > MAX_IMAGE_EDGE) {
      const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(w, h));
      width = Math.max(1, Math.round(w * scale));
      height = Math.max(1, Math.round(h * scale));
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = '#ffffff';
      ctx.fillRect(0, 0, width, height);
      ctx.drawImage(img, 0, 0, width, height);
      dataUrl = canvas.toDataURL('image/jpeg', 0.88);
      mime = 'image/jpeg';
    }
    if (dataUrl.length > 9.5 * 1024 * 1024) throw new Error('图片太大了');
    return { id: uid(), name: file.name || '图片', dataUrl, mime, width, height };
  }

  async function addFiles(fileList) {
    if (busy()) return;
    const files = [...(fileList || [])].filter((f) => f && f.type && f.type.startsWith('image/'));
    if (!files.length) return;
    const slots = MAX_IMAGES - state.attachments.length;
    if (slots <= 0) {
      state.error = `最多添加 ${MAX_IMAGES} 张图片。`;
      renderComposerError();
      return;
    }
    state.preparing = true;
    updateHealthUi();
    const chosen = files.slice(0, slots);
    const added = [];
    for (const file of chosen) {
      try { added.push(await prepareImage(file)); }
      catch (e) { state.error = e.message || '这张图片无法添加。'; }
    }
    if (files.length > chosen.length) state.error = `最多添加 ${MAX_IMAGES} 张图片。`;
    state.attachments.push(...added);
    state.preparing = false;
    renderAttachments();
    updateHealthUi();
  }

  let lastImageFocus;
  function openLightbox(imageId) {
    const img = findImage(state.current, imageId);
    if (!img) return;
    lastImageFocus = document.activeElement;
    els.lightboxImg.src = img.dataUrl;
    els.lightboxImg.alt = img.name || '图片';
    els.lightbox.hidden = false;
    $('app').inert = true;
    setTimeout(() => els.lightboxClose.focus(), 20);
  }
  function closeLightbox() {
    els.lightbox.hidden = true;
    $('app').inert = false;
    els.lightboxImg.removeAttribute('src');
    lastImageFocus?.focus({preventScroll:true});
  }

  /* ------------------------------------------------------------------------ */
  /* Sidebar / overlay                                                        */
  /* ------------------------------------------------------------------------ */

  function collapseDesktop(value) {
    $('app').classList.toggle('collapsed', value);
    try { localStorage.setItem('dot.sidebar.collapsed', String(value)); } catch {}
  }
  function openSidebar() {
    if (!mobile.matches) {
      collapseDesktop(false);
      return;
    }
    state.sidebarOpen = true;
    els.menuBtn.setAttribute('aria-expanded','true');
    document.querySelector('.main').inert = true;
    els.sidebar.setAttribute('role','dialog');
    els.sidebar.setAttribute('aria-modal','true');
    els.sidebar.classList.add('open');
    els.scrim.classList.add('open');
    els.sidebarClose.focus();
  }
  function closeSidebar() {
    if (mobile.matches && !searchBox.hidden) setSearch(false);
    const wasOpen = state.sidebarOpen;
    state.sidebarOpen = false;
    els.sidebar.removeAttribute('role');
    els.sidebar.removeAttribute('aria-modal');
    document.querySelector('.main').inert = false;
    els.menuBtn.setAttribute('aria-expanded','false');
    if (wasOpen) els.menuBtn.focus();
    els.sidebar.classList.remove('open');
    els.scrim.classList.remove('open');
  }

  /* ------------------------------------------------------------------------ */
  /* Events                                                                   */
  /* ------------------------------------------------------------------------ */

  function bindEvents() {
    els.thread.addEventListener('scroll',updateJump,{passive:true});
    $('jumpLatest').onclick = () => scrollThreadBottom(true);
    window.addEventListener('resize',updateJump);
    window.addEventListener('online',()=>{ lastHealth=0; watchSoon(0); });
    document.addEventListener('visibilitychange',()=>{ if (!document.hidden && state.config) watchSoon(0); });
    els.newAgentBtn.addEventListener('click', startChat);
    els.menuBtn.addEventListener('click', openSidebar);
    try { $('app').classList.toggle('collapsed', localStorage.getItem('dot.sidebar.collapsed') === 'true'); } catch {}
    mobile.addEventListener('change', closeSidebar);
    els.sidebarClose.addEventListener('click', () => {
      if (mobile.matches) closeSidebar();
      else { setSearch(false); collapseDesktop(true); }
      els.menuBtn.focus();
    });
    $('searchBtn').addEventListener('click', () => setSearch(searchBox.hidden));
    $('endSearch').addEventListener('click', () => {
      setSearch(false);
      $('searchBtn').focus();
    });
    query.addEventListener('input', filterHistory);
    query.addEventListener('keydown', e => {
      if (e.isComposing) return;
      const first = els.agentList.querySelector('.agent-item');
      if (e.key === 'Enter') first?.click();
      if (e.key === 'ArrowDown') { e.preventDefault(); first?.focus(); }
    });
    els.agentList.addEventListener('keydown', e => {
      if (!['ArrowDown','ArrowUp'].includes(e.key)) return;
      e.preventDefault();
      const items = [...els.agentList.querySelectorAll('.agent-item')];
      const index = items.indexOf(e.target) + (e.key === 'ArrowDown' ? 1 : -1);
      if (index < 0 && !searchBox.hidden) query.focus();
      else items[index]?.focus();
    });
    els.scrim.addEventListener('click', closeSidebar);

    $('footMore').addEventListener('click', () => batchMode(!batch));
    $('cancelBatch').onclick = () => batchMode(false);
    $('deletePicked').onclick = () => removeRows([...picked]).catch(() => toast('删除失败'));
    $('toggleAll').onclick = () => {
      const ids = [...els.agentList.querySelectorAll('.agent-item')].map(el => el.dataset.id);
      const all = ids.every(id => picked.has(id));
      picked.clear();
      if (!all) ids.forEach(id => picked.add(id));
      renderSidebar();
    };
    rowMenu.onclick = e => {
      const button = e.target.closest('[data-task]');
      if (button) rowAction(button.dataset.task).catch(() => toast('操作未完成，请稍后重试'));
    };
    els.agentList.onscroll = () => rowMenu.hidePopover();
    window.addEventListener('resize', () => rowMenu.hidePopover());
    els.agentList.addEventListener('click', (e) => {
      if (e.target.closest('.batch-start')) return batchMode(true);
      const more = e.target.closest('.row-more');
      if (more) return showRowMenu(more);
      const item = e.target.closest('.agent-item');
      if (!item) return;
      if (batch) return togglePick(item.dataset.id);
      openSession(item.dataset.id, { match: Number(item.dataset.match) });
    });

    els.threadInner.addEventListener('click', (e) => {
      if (e.target.closest('[data-restore]')) {
        const m = state.current?.messages.find(item=>item.id===state.current.failedId);
        if (!m || busy()) return;
        if (els.input.value || state.attachments.length) return toast('请先保留或清空当前草稿');
        els.input.value = m.content || '';
        state.attachments = [...(m.images || [])];
        saveTextDraft();
        renderAttachments();
        autoGrow();
        updateComposerState();
        els.input.focus();
        return;
      }
      const button = e.target.closest('[data-copy],.copy-code');
      if (button) return copyMessage(button);
      const imgBtn = e.target.closest('.msg-image');
      if (imgBtn) {
        const img = findImage(state.current, imgBtn.dataset.imgId);
        if (img) openLightbox(imgBtn.dataset.imgId);
        return;
      }
    });

    els.composer.addEventListener('submit', sendMessage);
    els.input.addEventListener('input', () => {
      saveTextDraft();
      if (state.error) {
        state.error = '';
      }
      autoGrow();
      updateComposerState();
    });
    els.input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
        e.preventDefault();
        sendMessage();
      }
    });
    els.input.addEventListener('paste', (e) => {
      const items = [...(e.clipboardData?.items || [])];
      const files = items.filter((it) => it.type && it.type.startsWith('image/')).map((it) => it.getAsFile()).filter(Boolean);
      if (files.length) {
        e.preventDefault();
        addFiles(files);
      }
    });
    els.attachBtn.addEventListener('click', () => els.fileInput.click());
    els.fileInput.addEventListener('change', async () => {
      const files = [...(els.fileInput.files || [])];
      els.fileInput.value = '';
      await addFiles(files);
    });
    els.attachStrip.addEventListener('click', (e) => {
      const btn = e.target.closest('[data-remove]');
      if (!btn) return;
      const idx = Number(btn.dataset.remove);
      if (Number.isFinite(idx)) {
        state.attachments.splice(idx, 1);
        renderAttachments();
        updateComposerState();
      }
    });

    const dropZone = document.querySelector('.composer-wrap');
    ['dragenter', 'dragover'].forEach((ev) => dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      if (!busy()) els.composer.classList.add('is-dragover');
    }));
    ['dragleave', 'drop'].forEach((ev) => dropZone.addEventListener(ev, (e) => {
      e.preventDefault();
      els.composer.classList.remove('is-dragover');
    }));
    dropZone.addEventListener('drop', async (e) => {
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) await addFiles(files);
    });

    document.querySelector('.composer-tools').addEventListener('change', saveSettings);
    els.modelSelect.addEventListener('change', () => patchCurrent({ model: els.modelSelect.value }));
    els.effortSelect.addEventListener('change', () => patchCurrent({ effort: els.effortSelect.value }));
    els.countSelect.addEventListener('change', () => patchCurrent({ count: Number(els.countSelect.value) }));

    els.exportBtn.addEventListener('click', () => {
      if (!state.current) return;
      els.moreMenu.open = false;
      const a = document.createElement('a');
      a.href = `/api/sessions/${encodeURIComponent(state.current.id)}/export`;
      a.download = '';
      document.body.appendChild(a);
      a.click();
      a.remove();
    });
    $('summaryBtn').onclick = showMemory;
    $('memoryBadge').onclick = showMemory;
    $('renameBtn').addEventListener('click', () => {
      els.moreMenu.open = false;
      if (!state.current || busy()) return;
      const name = prompt('对话名称（最多 48 个字符）', state.current.agentName)?.trim();
      if (name && name !== state.current.agentName) patchCurrent({ agentName: name.slice(0, 48) });
    });
    els.deleteBtn.addEventListener('click', deleteCurrentAgent);

    els.lightbox.addEventListener('click', (e) => {
      if (e.target === els.lightbox || e.target === els.lightboxClose) closeLightbox();
    });
    els.lightboxClose.addEventListener('click', closeLightbox);

    document.addEventListener('click', (e) => {
      if (els.moreMenu.open && !els.moreMenu.contains(e.target)) els.moreMenu.open = false;
    });
    document.addEventListener('keydown', (e) => {
      if (e.isComposing || $('summaryDialog').open || $('updatesDialog').open) return;
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k' && els.lightbox.hidden) {
        e.preventDefault();
        setSearch(true);
        return;
      }
      if (e.key !== 'Escape') return;
      if (els.moreMenu.open) { els.moreMenu.open = false; els.moreMenu.querySelector('summary').focus(); return; }
      if (rowMenu.matches(':popover-open')) return;
      if (batch) return batchMode(false);
      if (!els.lightbox.hidden) { closeLightbox(); return; }
      if (!searchBox.hidden && els.sidebar.contains(document.activeElement)) {
        setSearch(false);
        $('searchBtn').focus();
      } else if (state.sidebarOpen) closeSidebar();
    });
  }

  async function init() {
    updateHealthUi();
    renderThread();
    try {
      const [config, health, sessionsData] = await Promise.all([
        api('/api/config'),
        api('/api/health'),
        api('/api/sessions'),
      ]);
      state.config = config;
      window.DotUpdates?.init(config.updates);
      state.error = '';
      state.health = health;
      lastHealth = Date.now();
      installList(sessionsData);
      populateSelects();
      if (query.value.trim()) filterHistory();
      state.loading = false;
      let last;
      try { last = sessionStorage.getItem('dot.active'); } catch {}
      els.input.value = readDraft(undefined).text || '';
      autoGrow();
      if (last && state.sessions.some(item => item.id === last)) await openSession(last, {initial:true});
      else renderAll();
      watchSoon();
    } catch (e) {
      state.loading = false;
      state.error = '连接本地服务失败，正在重试…';
      renderAll();
      setTimeout(init,4000);
    }
  }

  bindEvents();
  init();
})();
