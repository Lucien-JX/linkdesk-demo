(() => {
  const $ = (id) => document.getElementById(id);
  const U = window.UIDesk;
  const rawApi = U.api;
  let redirecting = false;
  U.api = (url, opts = {}) => {
    const p = rawApi(url, opts);
    p.catch((e) => {
      if (e && e.status === 401 && !redirecting && !location.pathname.startsWith('/login')) {
        redirecting = true;
        U.toast('登录已失效，请重新登录', 'error');
        setTimeout(() => { location.href = '/login.html?role=agent'; }, 800);
      }
    });
    return p;
  };
  const CANNED = [
    '收到，我看一下。',
    '我在排查，稍后同步结论。',
    '已经转给对应模块 owner。',
    '问题已记录，预计今天 18:00 前给结论。',
    '麻烦补充一下请求 ID / 商户号 / 发生时间。',
  ];
  const MAX_FILES = 3;
  const MAX_SIZE = 10 * 1024 * 1024;
  const ACCEPT_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'txt', 'log', 'md', 'csv', 'json', 'zip'];

  let me = null;
  let current = null;
  let tools = { tickets: [], releases: [] };
  let labelFields = [];
  let statusFilter = 'open';
  let scopeFilter = 'all';
  let searchQ = '';
  let sortFilter = 'default';
  let filterFrom = '';
  let filterTo = '';
  let filterTag = '';
  let filtersOpen = false;
  let es = null;
  let seen = new Set();
  let botTyping = false;
  let pending = [];
  let sending = false;
  let pollTimer = null;
  let detailCache = new Map();
  let openSeq = 0;
  let openingId = null;
  let lastListKey = '';
  let listSeq = 0;
  let bound = false;
  let actionBusy = false;
  let flashTimer = null;
  let audioCtx = null;
  const baseTitle = document.title;

  async function boot() {
    try {
      const data = await U.api('/api/agent/me');
      me = data;
      labelFields = (data.labels || []).filter((x) => x.status);
      renderTop();
      renderDuty(data.duty);
      renderToolList();
    } catch (e) {
      if (e.status === 401) { location.href = '/login.html?role=agent'; return; }
      U.toast(e.message, 'error');
      $('convList').innerHTML = `<div class="empty">加载失败：${U.esc(e.message)}<div style="margin-top:10px"><button class="btn sm" id="bootRetry">重试</button></div></div>`;
      $('bootRetry').addEventListener('click', () => {
        $('convList').innerHTML = U.loadingBlock('正在加载…');
        boot();
      });
      return;
    }
    if (bound) return;
    bound = true;
    bind();
    loadList().catch(() => {});
    pollTimer = setInterval(() => {
      loadList().catch(() => {});
      syncCurrent().catch(() => {});
    }, 8000);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) { loadList().catch(() => {}); syncCurrent().catch(() => {}); }
    });
  }

  // 个人设置里的“新消息提醒”三项：声音 / 页签闪烁 / 浏览器通知
  function beep() {
    try {
      audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
      const osc = audioCtx.createOscillator();
      const gain = audioCtx.createGain();
      osc.type = 'sine';
      osc.frequency.value = 880;
      gain.gain.value = 0.05;
      osc.connect(gain).connect(audioCtx.destination);
      osc.start();
      osc.stop(audioCtx.currentTime + 0.18);
    } catch { /* 浏览器不支持或未解锁音频时忽略 */ }
  }

  function startFlash(label) {
    stopFlash();
    let on = false;
    flashTimer = setInterval(() => {
      on = !on;
      document.title = on ? `【新消息】${label}` : baseTitle;
    }, 1000);
  }

  function stopFlash() {
    if (flashTimer) { clearInterval(flashTimer); flashTimer = null; }
    document.title = baseTitle;
  }

  function notifyVisitorMessage(conv, text) {
    const p = (me && me.profile) || {};
    if (p.sound !== false) beep();
    if (p.flash !== false && document.hidden) startFlash(conv.visitorName || '访客');
    if (p.browserNotify && 'Notification' in window && Notification.permission === 'granted') {
      try { new Notification(`访客 ${conv.visitorName || ''}`.trim(), { body: String(text || '').slice(0, 60) }); } catch { /* 忽略 */ }
    }
  }

  function renderTop() {
    $('topTenant').textContent = me.tenant.name;
    const nick = (me.profile && me.profile.nickname) || me.agent.name;
    $('topAgent').textContent = `${nick} · ${me.agent.team}`;
    $('onlineToggle').checked = !!me.agent.online;
    const adminLink = $('adminLink');
    if (adminLink) adminLink.style.display = (me.agent.role === 'tenantAdmin' || me.viaPlatform) ? '' : 'none';
    renderTenantSwitch();
    const d = me.duty;
    if (d.covered) {
      const names = (d.agents || []).map((a) => a.name + (a.online ? '(在线)' : '(离线)')).join('、');
      $('topDuty').textContent = `值班 ${d.window} · ${names || '无值班人'}`;
    } else {
      $('topDuty').textContent = `非值班时间${d.next ? ' · 下次 ' + d.next : ''}`;
    }
  }

  // 平台管理员以巡视身份进工作台时，会话过滤器里给一个租户下拉：
  // 切换租户＝重新签发该租户的巡视会话并刷新，租户隔离仍然由服务端保证。
  function renderTenantSwitch() {
    const sel = $('tenantFilter');
    if (!sel) return;
    if (!me.viaPlatform) { sel.style.display = 'none'; sel.innerHTML = ''; return; }
    sel.innerHTML = (me.tenants || []).map((t) => `<option value="${U.esc(t.id)}"${t.id === me.tenant.id ? ' selected' : ''}>租户：${U.esc(t.name)}</option>`).join('');
    sel.value = me.tenant.id;
    sel.style.display = '';
    const onlineBox = document.querySelector('.online-toggle');
    if (onlineBox) onlineBox.style.display = 'none';
    const pill = $('topAgent');
    pill.removeAttribute('href');
    pill.title = '巡视身份没有个人设置';
    const adminLink = $('adminLink');
    if (adminLink) adminLink.title = '返回平台后台';
  }

  function renderDuty(d) {
    const el = $('dutyInfo');
    if (!d) { el.innerHTML = '<div class="muted small">暂无值班信息</div>'; return; }
    const head = d.covered
      ? `<div class="kv"><span class="k">当前时段</span><span class="v">${U.esc(d.window)}</span></div>`
      : `<div class="kv"><span class="k">当前</span><span class="v">非值班时间</span></div>`;
    const next = !d.covered && d.next ? `<div class="kv"><span class="k">下一次</span><span class="v">${U.esc(d.next)}</span></div>` : '';
    const rows = (d.agents || []).map((a) => `
      <div class="duty-line">
        ${U.avatar(a.name, a.avatarColor, 'sm')}
        <span>${U.esc(a.name)} <span class="muted tiny">${U.esc(a.team)}</span></span>
        <span style="margin-left:auto" class="${a.online ? 'online' : 'offline'}">${a.online ? '在线' : '离线'}</span>
      </div>`).join('') || '<div class="muted small">当前时段没有配置值班人</div>';
    el.innerHTML = head + next + `<div style="margin-top:6px">${rows}</div>`;
  }

  function bind() {
    $('statusFilter').addEventListener('change', (e) => {
      statusFilter = e.target.value;
      loadList().catch(() => {});
    });
    $('scopeFilter').addEventListener('change', (e) => {
      scopeFilter = e.target.value;
      loadList().catch(() => {});
    });
    $('sortFilter').addEventListener('change', (e) => {
      sortFilter = e.target.value;
      loadList().catch(() => {});
    });
    const tenantSel = $('tenantFilter');
    if (tenantSel) tenantSel.addEventListener('change', async (e) => {
      const next = e.target.value;
      try {
        await U.api('/api/agent/enter', { method: 'POST', body: { tenantId: next } });
        location.reload();
      } catch (err) {
        e.target.value = me.tenant.id;
        U.toast(err.message, 'error');
      }
    });
    $('moreFilterBtn').addEventListener('click', () => {
      filtersOpen = !filtersOpen;
      $('filterPanel').style.display = filtersOpen ? '' : 'none';
      $('moreFilterBtn').textContent = filtersOpen ? '收起筛选' : '更多筛选';
    });
    const applyFilters = () => {
      const from = $('filterFrom').value;
      const to = $('filterTo').value;
      if (from && to && from > to) { $('filterHint').textContent = '开始日期不能晚于结束日期'; return; }
      filterFrom = from;
      filterTo = to;
      filterTag = $('filterTag').value.trim();
      $('filterHint').textContent = '';
      loadList().catch(() => {});
    };
    ['filterFrom', 'filterTo', 'filterTag'].forEach((id) => {
      $(id).addEventListener('change', applyFilters);
    });
    $('filterTag').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); applyFilters(); } });
    $('resetFilterBtn').addEventListener('click', () => {
      filterFrom = '';
      filterTo = '';
      filterTag = '';
      $('filterFrom').value = '';
      $('filterTo').value = '';
      $('filterTag').value = '';
      $('filterHint').textContent = '';
      statusFilter = 'open';
      scopeFilter = 'all';
      sortFilter = 'default';
      $('statusFilter').value = 'open';
      $('scopeFilter').value = 'all';
      $('sortFilter').value = 'default';
      searchQ = '';
      $('listSearch').value = '';
      loadList().catch(() => {});
    });
    const applySearch = () => {
      searchQ = $('listSearch').value.trim();
      loadList().catch(() => {});
    };
    $('listSearchBtn').addEventListener('click', applySearch);
    $('listSearch').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); applySearch(); }
    });
    $('listSearch').addEventListener('input', (e) => {
      if (!e.target.value.trim() && searchQ) {
        searchQ = '';
        loadList().catch(() => {});
      }
    });
    $('onlineToggle').addEventListener('change', async (e) => {
      const next = e.target.checked;
      try {
        await U.api('/api/agent/status', { method: 'PUT', body: { online: next } });
      } catch (err) {
        e.target.checked = !next;
        U.toast(err.message, 'error');
        return;
      }
      me.agent.online = next;
      U.toast(next ? '已上线接待' : '已切换为离线', 'ok');
      try {
        me = await U.api('/api/agent/me');
        renderTop();
        renderDuty(me.duty);
      } catch {}
    });
    $('logoutBtn').addEventListener('click', async () => {
      try {
        await U.api('/api/logout', { method: 'POST', body: { role: 'agent' } });
      } catch (err) {
        U.toast('退出失败：' + err.message, 'error');
        return;
      }
      location.href = '/login.html?role=agent';
    });
    $('adminLink').addEventListener('click', async (e) => {
      e.preventDefault();
      if (!me) return;
      // 巡视身份本来就是平台管理员，后台 Cookie 还在，直接回后台
      if (me.viaPlatform) { location.href = '/admin.html'; return; }
      if (!(me.agent && me.agent.role === 'tenantAdmin')) { U.toast('仅租户管理员可进入后台', 'error'); return; }
      try {
        await U.api('/api/agent/enter-admin', { method: 'POST' });
        location.href = '/admin.html';
      } catch (err) { U.toast(err.message, 'error'); }
    });
    $('backBtn').addEventListener('click', () => {
      toggleInfo(false);
      document.querySelector('.agent-page').classList.remove('show-thread');
      // 回到列表后不再持有会话：关掉 SSE、停止已读上报，避免“没看过的消息被标成已读”
      if (es) { es.close(); es = null; }
      current = null;
      openingId = null;
      openSeq++;
      lastListKey = '';
      markActiveItem();
    });
    $('infoBtn').addEventListener('click', () => toggleInfo(true));
    $('infoClose').addEventListener('click', () => toggleInfo(false));
    $('sheetBackdrop').addEventListener('click', () => toggleInfo(false));
    $('claimBtn').addEventListener('click', claim);
    $('transferBtn').addEventListener('click', openTransfer);
    $('closeBtn').addEventListener('click', openClose);
    $('supportBtn').addEventListener('click', openSupport);
    $('suspendBtn').addEventListener('click', () => confirmState('suspend', '挂起会话', '挂起后输入区会关闭，恢复处理后可继续回复。'));
    $('resolveBtn').addEventListener('click', () => confirmState('resolve', '标记已解决', '提交后访客会进入确认或评价流程。'));
    $('invalidBtn').addEventListener('click', () => confirmState('invalid', '标记无效', '会话会关闭并记录无效原因，不能继续回复。'));
    $('replyBtn').addEventListener('click', reply);
    $('replyInput').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); reply(); }
    });
    $('attachBtn').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
    document.addEventListener('paste', (e) => {
      const files = U.pasteFiles(e.clipboardData);
      if (!files.length) return;
      const inComposer = e.target === $('replyInput') || (e.target.closest && e.target.closest('#composer'));
      if (!inComposer) return;
      e.preventDefault();
      if (!current || !['ASSIGNED', 'QUEUED', 'BOT'].includes(current.status)) {
        U.toast(current ? '当前会话不可发送消息' : '先选择一个会话再粘贴图片', 'error');
        return;
      }
      addFiles(files);
      U.toast(`已添加 ${files.length} 张图片`, 'ok');
      $('replyInput').focus();
    });
    $('lookupBtn').addEventListener('click', lookup);
    $('lookupInput').addEventListener('keydown', (e) => { if (e.key === 'Enter') lookup(); });
    // 列表与会话区用事件委托，重绘不会丢点击、也不会重复绑定
    $('convList').addEventListener('click', (e) => {
      const item = e.target.closest('.conv-item');
      if (item) openConv(item.dataset.id);
    });
    $('threadBody').addEventListener('click', (e) => {
      const cite = e.target.closest('.citation');
      if (cite && cite.dataset.doc) openDoc(cite.dataset.doc);
    });
    window.addEventListener('focus', stopFlash);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) stopFlash(); });
    $('canned').innerHTML = CANNED.map((c) => `<button data-text="${U.esc(c)}">${U.esc(c)}</button>`).join('');
    $('canned').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
      $('replyInput').value = b.dataset.text;
      $('replyInput').focus();
    }));
  }

  async function loadList() {
    const seq = ++listSeq;
    const q = new URLSearchParams({ status: statusFilter, assignment: scopeFilter, sort: sortFilter });
    if (searchQ) q.set('q', searchQ);
    if (filterFrom) q.set('from', filterFrom);
    if (filterTo) q.set('to', filterTo);
    if (filterTag) q.set('tag', filterTag);
    const data = await U.api(`/api/agent/conversations?${q.toString()}`);
    if (seq !== listSeq) return; // 更新的筛选请求已经发出，丢弃这次旧响应
    const list = data.conversations || [];
    $('convCount').textContent = String(list.length);
    const el = $('convList');
    const key = JSON.stringify([statusFilter, scopeFilter, sortFilter, searchQ, filterFrom, filterTo, filterTag, list.map((c) => [
      c.id, c.status, c.priority, c.businessRank, c.closeReason, c.updatedAt, c.unread ? 1 : 0,
      (c.flags || []).map((f) => f.key).join(','), c.assignee ? c.assignee.id : '', c.lastMessage ? c.lastMessage.id : '',
      (c.tags || []).join(','), c.messageCount || 0,
    ])]);
    const same = key === lastListKey;
    lastListKey = key;
    if (!list.length) {
      if (!same) {
        const statusText = { open: '进行中', queued: '留言/待接入', assigned: '进行中', suspended: '已挂起', pending: '待确认', resolved: '已解决', closed: '已关闭', all: '' }[statusFilter] || '';
        const scopeText = { mine: '指派给我的', involved: '我参与的', all: '' }[scopeFilter] || '';
        el.innerHTML = `<div class="empty">${searchQ ? `没有匹配「${U.esc(searchQ)}」的` : `暂无${scopeText}${statusText}`}会话</div>`;
      }
      return;
    }
    if (same && el.querySelectorAll('.conv-item').length === list.length) {
      markActiveItem();
      return;
    }
    el.innerHTML = list.map((c) => `
      <div class="conv-item ${current && current.id === c.id ? 'active' : ''}" data-id="${U.esc(c.id)}">
        <div class="line1">
          ${U.avatar(c.visitorName, '#64748b', 'sm')}
          <span class="name">${U.esc(c.visitorName)}</span>
          <span class="time">${U.timeShort(c.updatedAt)}</span>
          ${c.unread ? '<span class="unread"></span>' : ''}
        </div>
        <div class="line2">
          ${U.statusBadge(c.status)}
          <span class="badge p${U.esc((c.priority || 'P3').slice(1))}">${U.esc(c.priority || 'P3')}</span>
          ${(c.flags || []).slice(0, 2).map((f) => `<span class="badge flag ${U.esc(f.key)}">${U.esc(f.label)}</span>`).join('')}
          ${c.closeReason === 'invalid' ? '<span class="badge bad">无效</span>' : ''}
          <span class="preview">${U.esc(c.lastMessage ? c.lastMessage.text : '')}</span>
        </div>
        <div class="line3 muted tiny">
          <span>${c.assignee ? U.esc(c.assignee.name) : '未分配'}</span>
          <span>${c.messageCount || 0} 条消息</span>
          ${(c.tags || []).slice(0, 2).map((t) => `<span class="tag">${U.esc(t)}</span>`).join('')}
        </div>
      </div>`).join('');
  }

  function markActiveItem() {
    $('convList').querySelectorAll('.conv-item').forEach((el) => {
      el.classList.toggle('active', !!current && el.dataset.id === current.id);
    });
  }

  function toggleInfo(open) {
    document.querySelector('.agent-page').classList.toggle('show-info', open);
  }

  async function openConv(id, force = false) {
    if (!id) return;
    if (openingId === id && !force) return;
    const seq = ++openSeq;
    openingId = id;
    if (es) { es.close(); es = null; }
    toggleInfo(false);
    clearPending();
    $('replyInput').value = ''; // 草稿不跨会话，避免误发给另一位访客
    const page = document.querySelector('.agent-page');
    page.classList.add('show-thread');
    const cached = detailCache.get(id);
    if (cached) {
      current = cached;
      seen = new Set(current.messages.map((m) => m.id));
      botTyping = false;
      renderThread(true);
      renderRight();
      markActiveItem();
    } else {
      current = null;
      const item = document.querySelector(`#convList .conv-item[data-id="${CSS.escape(id)}"]`);
      const name = item ? item.querySelector('.name').textContent : '—';
      $('threadHead').style.display = '';
      $('threadAvatar').textContent = Array.from(String(name || '?'))[0] || '?';
      $('threadAvatar').style.background = '#5f7fbf';
      $('threadName').textContent = name;
      $('threadSub').textContent = '加载中…';
      $('threadBody').innerHTML = U.loadingBlock('正在加载会话…');
      $('composer').style.display = 'none';
      $('claimBtn').style.display = 'none';
      $('transferBtn').style.display = 'none';
      $('closeBtn').style.display = 'none';
      $('threadState').style.display = 'none';
      $('threadState').innerHTML = '';
    }
    try {
      const data = await U.api(`/api/agent/conversations/${encodeURIComponent(id)}`);
      if (seq !== openSeq) return;
      const fetched = data.conversation;
      if (current && current.id === fetched.id && current.messages.length) {
        const ids = new Set(fetched.messages.map((m) => m.id));
        for (const m of current.messages) if (!ids.has(m.id)) fetched.messages.push(m);
        fetched.messages.sort((a, b) => String(a.at).localeCompare(String(b.at)));
      }
      current = fetched;
      tools = data.tools || tools;
      detailCache.set(id, current);
      if (detailCache.size > 12) detailCache.delete(detailCache.keys().next().value);
      seen = new Set(current.messages.map((m) => m.id));
      botTyping = false;
      renderThread(true);
      renderRight();
      markActiveItem();
      const rr = await U.api(`/api/agent/conversations/${encodeURIComponent(id)}/read`, { method: 'POST' }).catch(() => null);
      if (seq !== openSeq) return;
      if (rr && rr.readAt) { current.agentReadAt = rr.readAt; renderThread(); }
      connectSSE(id);
      loadList().catch(() => {});
    } catch (e) {
      if (seq === openSeq) {
        $('threadBody').innerHTML = `<div class="empty">加载失败：${U.esc(e.message)}</div>`;
        U.toast(e.message, 'error');
      }
    } finally {
      if (openingId === id) openingId = null;
    }
  }

  function renderThread(forceBottom = false) {
    if (!current) return;
    const wb = (me && me.workbench) || {};
    const inputOpen = ['ASSIGNED', 'QUEUED', 'BOT'].includes(current.status);
    $('threadHead').style.display = '';
    $('composer').style.display = inputOpen ? '' : 'none';
    $('threadState').style.display = inputOpen ? 'none' : '';
    renderStateNotice();
    const a = current.assignee;
    const color = a ? a.avatarColor : '#5f7fbf';
    $('threadAvatar').textContent = Array.from(String(current.visitorName || '?'))[0] || '?';
    $('threadAvatar').style.background = color;
    $('threadName').textContent = current.visitorName;
    const tags = (current.tags || []).map((t) => `<span class="tag">${U.esc(t)}</span>`).join(' ');
    const flags = (current.flags || []).map((f) => `<span class="badge flag ${U.esc(f.key)}">${U.esc(f.label)}</span>`).join(' ');
    $('threadSub').innerHTML = `${U.statusBadge(current.status)} <span class="badge p${U.esc((current.priority || 'P3').slice(1))}">${U.esc(current.priority || 'P3')}</span> ${flags} ${tags}`;
    $('claimBtn').style.display = current.status === 'QUEUED' ? '' : 'none';
    $('transferBtn').style.display = (current.status === 'ASSIGNED' || current.status === 'QUEUED') ? '' : 'none';
    $('closeBtn').style.display = current.status === 'CLOSED' ? 'none' : '';
    $('supportBtn').style.display = current.status === 'ASSIGNED' ? '' : 'none';
    $('suspendBtn').style.display = current.status === 'ASSIGNED' ? '' : 'none';
    $('resolveBtn').style.display = ['ASSIGNED', 'SUSPENDED'].includes(current.status) ? '' : 'none';
    $('invalidBtn').style.display = wb.invalidEnabled !== false && ['ASSIGNED', 'SUSPENDED', 'PENDING'].includes(current.status) ? '' : 'none';

    const body = $('threadBody');
    const prevTop = body.scrollTop;
    const nearBottom = forceBottom || body.scrollHeight === 0
      || prevTop + body.clientHeight >= body.scrollHeight - 60;
    body.innerHTML = current.messages.map((m) => U.renderMessage(m, {
      visitorName: current.visitorName,
      tenantId: current.tenantId,
      agentName: current.assignee ? current.assignee.name : me.agent.name,
      view: 'agent',
      readAt: current.visitorReadAt,
      lazy: false,
    })).join('');
    if (botTyping) {
      body.insertAdjacentHTML('beforeend', `<div class="typing" id="botTyping"><span>AI 正在回复访客</span><span class="orbs"><i></i><i></i><i></i></span></div>`);
    }
    // 重绘会改变内容高度：贴近底部时滚到底，否则保持原来的阅读位置
    body.scrollTop = nearBottom ? body.scrollHeight : prevTop;
    body.querySelectorAll('img').forEach((img) => {
      if (!img.complete) img.addEventListener('load', () => {
        if (nearBottom) body.scrollTop = body.scrollHeight;
      }, { once: true });
    });
  }

  function renderStateNotice() {
    const box = $('threadState');
    if (!current || ['ASSIGNED', 'QUEUED', 'BOT'].includes(current.status)) {
      box.innerHTML = '';
      return;
    }
    const wb = (me && me.workbench) || {};
    let title = '';
    let desc = '';
    let actions = '';
    if (current.status === 'SUSPENDED') {
      title = '会话已挂起';
      desc = '输入区已关闭，恢复处理后可继续回复。';
      actions = '<button class="btn sm primary" data-state-action="resume">恢复处理</button>';
      if (wb.invalidEnabled !== false) actions += '<button class="btn sm" data-state-action="invalid">标记无效</button>';
    } else if (current.status === 'PENDING') {
      title = '等待访客确认';
      desc = '已提交解决，等待访客确认；演示环境可模拟确认，或重新开启继续跟进。';
      actions = '<button class="btn sm primary" data-state-action="confirm">模拟访客确认</button>';
      if (wb.reopenEnabled !== false) actions += '<button class="btn sm" data-state-action="reopen">重新开启</button>';
      if (wb.invalidEnabled !== false) actions += '<button class="btn sm" data-state-action="invalid">标记无效</button>';
    } else if (current.status === 'RESOLVED') {
      title = '问题已解决';
      desc = '访客可提交服务评价，也可重新开启会话。';
      if (wb.reopenEnabled !== false) actions = '<button class="btn sm" data-state-action="reopen">重新开启</button>';
    } else if (current.status === 'CLOSED') {
      title = current.closeReason === 'invalid' ? '会话已标记无效并关闭' : '会话已关闭';
      desc = current.closeReason === 'visitor' ? '访客主动结束了会话。' : '如需继续跟进，可重新开启。';
      if (wb.reopenEnabled !== false) actions = '<button class="btn sm" data-state-action="reopen">重新开启</button>';
    }
    box.innerHTML = `
      <div class="state-main">
        <div class="state-title">${U.esc(title)}</div>
        <div class="state-desc muted small">${U.esc(desc)}</div>
      </div>
      <div class="state-actions">${actions}</div>
    `;
    box.querySelectorAll('[data-state-action]').forEach((b) => {
      b.addEventListener('click', () => {
        const action = b.dataset.stateAction;
        if (action === 'suspend') confirmState('suspend', '挂起会话', '挂起后输入区会关闭，恢复处理后可继续回复。');
        else if (action === 'invalid') confirmState('invalid', '标记无效', '会话会关闭并记录无效原因，不能继续回复。');
        else stateAction(action);
      });
    });
  }

  async function stateAction(action) {
    if (!current || actionBusy) return;
    const id = current.id;
    actionBusy = true;
    try {
      await U.api(`/api/agent/conversations/${encodeURIComponent(id)}/state`, { method: 'POST', body: { action } });
      await openConv(id, true);
      U.toast({ suspend: '会话已挂起', resume: '已恢复处理', resolve: '已提交解决', confirm: '已模拟访客确认', invalid: '已标记无效', reopen: '会话已重新开启' }[action] || '状态已更新', 'ok');
    } catch (e) {
      U.toast(e.message, 'error');
    } finally {
      actionBusy = false;
    }
  }

  function confirmState(action, title, desc) {
    if (!current) return;
    const modal = U.openModal(`
      <div class="modal-head"><h3>${U.esc(title)}</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body"><p class="muted small" style="margin:0">${U.esc(desc)}</p></div>
      <div class="modal-foot"><button class="btn" data-close>取消</button><button class="btn ${action === 'invalid' ? 'danger' : 'primary'}" id="stateGo">确认</button></div>
    `);
    modal.wrap.querySelector('#stateGo').addEventListener('click', async () => {
      modal.close();
      await stateAction(action);
    });
  }


  function renderRight() {
    if (!current) { $('visitorInfo').innerHTML = '<div class="empty">未选择会话</div>'; return; }
    // 右侧面板会被状态变更重绘；正在输入的标签草稿要保留
    const prevTags = $('tagsInput');
    const draft = prevTags && prevTags.dataset.conv === current.id && document.activeElement === prevTags ? prevTags.value : null;
    const created = U.timeFull(current.createdAt);
    const handoff = current.handoffAt ? U.timeFull(current.handoffAt) : '尚未转人工';
    const savedFields = {};
    ((current.meta && current.meta.fields) || []).forEach((f) => { savedFields[f.id] = f.value; });
    const fieldRows = labelFields.map((f) => {
      const v = savedFields[f.id] || '';
      const input = f.type === 'select' && f.options.length
        ? `<select class="select lf-input" data-lf="${U.esc(f.id)}" style="height:28px;padding:2px 8px;font-size:11px;max-width:150px"><option value="">${f.required ? '请选择' : '未设置'}</option>${f.options.map((o) => `<option ${o === v ? 'selected' : ''}>${U.esc(o)}</option>`).join('')}</select>`
        : `<input class="input lf-input" data-lf="${U.esc(f.id)}" type="${f.type === 'number' ? 'number' : f.type === 'date' ? 'date' : 'text'}" value="${U.esc(v)}" style="height:28px;font-size:11px;width:130px" />`;
      return `<div class="kv"><span class="k">${U.esc(f.name)}${f.required ? ' *' : ''}</span><span class="v">${input}</span></div>`;
    }).join('');
    $('visitorInfo').innerHTML = `
      <div class="kv"><span class="k">访客</span><span class="v">${U.esc(current.visitorName)}</span></div>
      <div class="kv"><span class="k">状态</span><span class="v">${U.statusBadge(current.status)}</span></div>
      <div class="kv"><span class="k">客服</span><span class="v">${U.esc(current.assignee ? current.assignee.name + ' · ' + current.assignee.team : '未分配')}</span></div>
      ${current.meta && current.meta.module ? `<div class="kv"><span class="k">转接模块</span><span class="v">${U.esc(current.meta.module)}</span></div>` : ''}
      <div class="kv"><span class="k">优先级</span><span class="v">
        <select class="select" id="prioritySelect" style="height:28px;padding:2px 8px;font-size:11px;width:80px">
          ${['P0', 'P1', 'P2', 'P3'].map((p) => `<option ${p === (current.priority || 'P3') ? 'selected' : ''}>${p}</option>`).join('')}
        </select>
      </span></div>
      <div class="kv"><span class="k">创建</span><span class="v">${U.esc(created)}</span></div>
      <div class="kv"><span class="k">转人工</span><span class="v">${U.esc(handoff)}</span></div>
      <div class="kv"><span class="k">会话 ID</span><span class="v mono tiny">${U.esc(current.id.slice(-10))}</span></div>
      <div class="kv"><span class="k">标签</span><span class="v">${(current.tags || []).map((t) => `<span class="tag">${U.esc(t)}</span>`).join(' ') || '<span class="muted">无</span>'}</span></div>
      ${fieldRows}
      <div class="kv"><span class="k">评价</span><span class="v">${
        current.ratings
          ? [['service', '服务'], ['product', '产品'], ['document', '文档']]
            .filter(([k]) => current.ratings[k])
            .map(([k, label]) => `${label} ${current.ratings[k]}/${current.ratings.mode}`).join(' · ')
          : '<span class="muted">未评价</span>'
      }</span></div>
      <div class="lookup-box" style="margin-top:10px">
        <input id="tagsInput" data-conv="${U.esc(current.id)}" placeholder="添加标签，逗号分隔" value="${U.esc((current.tags || []).join(','))}" />
        <button class="btn sm" id="tagsBtn">保存</button>
      </div>
    `;
    if (draft !== null) $('tagsInput').value = draft;
    $('prioritySelect').addEventListener('change', async (e) => {
      const id = current.id;
      try {
        const r = await U.api(`/api/agent/conversations/${encodeURIComponent(id)}/tags`, { method: 'POST', body: { tags: current.tags || [], priority: e.target.value } });
        current.priority = r.priority;
        renderThread();
        renderRight();
        loadList().catch(() => {});
        U.toast('优先级已更新', 'ok');
      } catch (err) { U.toast(err.message, 'error'); }
    });
    $('tagsBtn').addEventListener('click', async () => {
      const tags = $('tagsInput').value.split(/[,，]/).map((s) => s.trim()).filter(Boolean).slice(0, 10);
      const fields = {};
      $('visitorInfo').querySelectorAll('[data-lf]').forEach((el) => {
        const v = el.value.trim();
        if (v) fields[el.dataset.lf] = v;
      });
      for (const f of labelFields) {
        if (f.required && !fields[f.id]) return U.toast(`请填写${f.name}`, 'error');
      }
      const id = current.id;
      try {
        const r = await U.api(`/api/agent/conversations/${encodeURIComponent(id)}/tags`, { method: 'POST', body: { tags, priority: current.priority || 'P3', fields } });
        current.tags = r.tags;
        current.meta = { ...(current.meta || {}), fields: r.fields || [] };
        renderThread();
        renderRight();
        loadList().catch(() => {});
        U.toast('标签已保存', 'ok');
      } catch (err) { U.toast(err.message, 'error'); }
    });
    renderToolList();
  }

  function renderToolList() {
    const el = $('toolList');
    if (!el) return;
    const t = (tools.tickets || []).slice(0, 4);
    const r = (tools.releases || []).slice(0, 4);
    el.innerHTML = `
      <div class="tiny muted" style="font-weight:700;margin-bottom:4px">最近工单</div>
      ${t.map((x) => `<div class="mt-row"><span class="key">${U.esc(x.key)}</span><span class="title">${U.esc(x.title)}</span><span class="badge">${U.esc(x.status)}</span></div>`).join('') || '<div class="muted tiny">无</div>'}
      <div class="tiny muted" style="font-weight:700;margin:10px 0 4px">最近发布</div>
      ${r.map((x) => `<div class="mt-row"><span class="key">${U.esc(x.service)}</span><span class="title">${U.esc(x.version)} · ${U.esc(x.env)}</span><span class="rel-status ${U.esc(x.status)}">${U.esc(x.status)}</span></div>`).join('') || '<div class="muted tiny">无</div>'}
    `;
  }

  async function syncCurrent() {
    if (!current) return;
    const id = current.id;
    try {
      const data = await U.api(`/api/agent/conversations/${encodeURIComponent(id)}`);
      if (!current || current.id !== id || !data || !data.conversation) return;
      const fresh = data.conversation;
      const ids = new Set(current.messages.map((m) => m.id));
      let added = 0;
      let visitorAdded = 0;
      for (const m of fresh.messages) {
        if (ids.has(m.id)) continue;
        current.messages.push(m);
        seen.add(m.id);
        added++;
        if (m.role === 'visitor') visitorAdded++;
      }
      current.messages.sort((a, b) => String(a.at).localeCompare(String(b.at)));
      const statusChanged = current.status !== fresh.status
        || (current.assignee ? current.assignee.id : '') !== (fresh.assignee ? fresh.assignee.id : '');
      current.status = fresh.status;
      current.assignee = fresh.assignee;
      current.flags = fresh.flags || current.flags;
      current.closeReason = fresh.closeReason || '';
      current.ratings = fresh.ratings || current.ratings;
      current.agentReadAt = fresh.agentReadAt || current.agentReadAt;
      current.visitorReadAt = fresh.visitorReadAt || current.visitorReadAt;
      current.handoffAt = fresh.handoffAt || current.handoffAt;
      current.closedAt = fresh.closedAt || current.closedAt;
      current.tags = fresh.tags || current.tags;
      current.priority = fresh.priority || current.priority;
      current.meta = fresh.meta || current.meta;
      current.csat = fresh.csat || current.csat;
      if (added || statusChanged) renderThread();
      if (statusChanged) renderRight();
      if (added) loadList().catch(() => {});
      if (visitorAdded) {
        const last = current.messages[current.messages.length - 1];
        notifyVisitorMessage(current, last ? last.text : '');
        markAgentRead();
      }
    } catch {}
  }

  function connectSSE(convId) {
    if (!current) return;
    if (es) es.close();
    const active = () => current && current.id === convId;
    let opened = false;
    es = new EventSource(`/api/conversations/${encodeURIComponent(convId)}/stream`);
    es.addEventListener('message', (ev) => {
      try {
        if (!active()) return;
        const m = JSON.parse(ev.data);
        if (seen.has(m.id)) return;
        seen.add(m.id);
        current.messages.push(m);
        renderThread();
        if (m.role === 'visitor') {
          U.toast(`访客 ${current.visitorName} 发来新消息`, '');
          notifyVisitorMessage(current, m.text);
          loadList().catch(() => {});
          markAgentRead();
        }
      } catch {}
    });
    es.addEventListener('state', (ev) => {
      try {
        if (!active()) return;
        const s = JSON.parse(ev.data);
        current.status = s.status;
        current.assignee = s.assignee;
        current.csat = s.csat;
        current.ratings = s.ratings || null;
        current.closeReason = s.closeReason || '';
        current.handoffAt = s.handoffAt || current.handoffAt;
        current.closedAt = s.closedAt || current.closedAt;
        if (s.agentReadAt) current.agentReadAt = s.agentReadAt;
        if (s.visitorReadAt) current.visitorReadAt = s.visitorReadAt;
        renderThread();
        renderRight();
        loadList().catch(() => {});
      } catch {}
    });
    es.addEventListener('read', (ev) => {
      try {
        if (!active()) return;
        const d = JSON.parse(ev.data);
        if (d.agentReadAt) current.agentReadAt = d.agentReadAt;
        if (d.visitorReadAt) current.visitorReadAt = d.visitorReadAt;
        renderThread();
      } catch {}
    });
    es.addEventListener('bot_start', () => {
      if (!active()) return;
      botTyping = true;
      renderThread();
    });
    es.addEventListener('bot_end', (ev) => {
      try {
        if (!active()) return;
        const d = JSON.parse(ev.data);
        botTyping = false;
        if (d.message && !seen.has(d.message.id)) {
          seen.add(d.message.id);
          current.messages.push(d.message);
        }
        renderThread();
      } catch {}
    });
    es.onopen = () => { if (opened && active()) syncCurrent(); opened = true; };
    es.onerror = () => {
      if (!active()) return;
      setTimeout(() => { if (active()) { syncCurrent(); loadList().catch(() => {}); } }, 3000);
    };
  }

  async function markAgentRead() {
    if (!current) return;
    const lastVisitor = [...current.messages].reverse().find((m) => m.role === 'visitor');
    if (!lastVisitor) return;
    if (current.agentReadAt && new Date(lastVisitor.at) <= new Date(current.agentReadAt)) return;
    try {
      const r = await U.api(`/api/agent/conversations/${encodeURIComponent(current.id)}/read`, { method: 'POST' });
      if (r && r.readAt) {
        current.agentReadAt = r.readAt;
        renderThread();
        loadList().catch(() => {});
      }
    } catch {}
  }

  async function claim() {
    if (!current || actionBusy) return;
    const id = current.id;
    actionBusy = true;
    try {
      await U.api(`/api/agent/conversations/${encodeURIComponent(id)}/claim`, { method: 'POST' });
      await openConv(id, true);
      U.toast('已接入会话', 'ok');
    } catch (e) { U.toast(e.message, 'error'); }
    finally { actionBusy = false; }
  }

  function renderPending() {
    const el = $('attachPreview');
    el.innerHTML = pending.map((p, i) => {
      if (p.url) {
        return `<div class="attach-thumb"><img src="${p.url}" alt="" /><button class="rm" data-i="${i}" title="移除">×</button></div>`;
      }
      return `<div class="attach-thumb file"><span class="af-name">${U.esc(p.file.name)}</span><button class="rm" data-i="${i}" title="移除">×</button></div>`;
    }).join('');
    el.querySelectorAll('.rm').forEach((b) => b.addEventListener('click', () => {
      const i = Number(b.dataset.i);
      if (pending[i] && pending[i].url) URL.revokeObjectURL(pending[i].url);
      pending.splice(i, 1);
      renderPending();
    }));
  }

  function addFiles(list) {
    for (const file of Array.from(list || [])) {
      if (pending.length >= MAX_FILES) { U.toast(`最多 ${MAX_FILES} 个附件`, 'error'); break; }
      const ext = String(file.name || '').split('.').pop().toLowerCase();
      if (!ACCEPT_EXT.includes(ext)) { U.toast(`不支持 ${file.name} 的类型`, 'error'); continue; }
      if (file.size > MAX_SIZE) { U.toast(`${file.name} 超过 10MB`, 'error'); continue; }
      pending.push({ file, url: file.type.startsWith('image/') ? URL.createObjectURL(file) : '' });
    }
    renderPending();
  }

  function clearPending() {
    pending.forEach((p) => { if (p.url) URL.revokeObjectURL(p.url); });
    pending = [];
    renderPending();
  }

  async function reply() {
    if (!current || sending) return;
    const text = $('replyInput').value.trim();
    if (!text && !pending.length) return;
    const files = pending.slice();
    const convId = current.id;
    sending = true;
    U.busy($('replyBtn'), true, '发送中');
    try {
      const attachments = [];
      for (const p of files) {
        if (!p.attachment) p.attachment = await U.upload(convId, p.file);
        attachments.push(p.attachment.id);
      }
      const r = await U.api(`/api/agent/conversations/${encodeURIComponent(convId)}/reply`, {
        method: 'POST',
        body: { text, attachments },
      });
      if (current && current.id === convId && !seen.has(r.message.id)) {
        seen.add(r.message.id);
        current.messages.push(r.message);
        renderThread(true);
      }
      loadList().catch(() => {});
      if (current && current.id === convId) {
        clearPending();
        $('replyInput').value = '';
        $('replyInput').focus();
      }
    } catch (e) {
      U.toast(e.message, 'error');
    } finally {
      sending = false;
      U.busy($('replyBtn'), false);
    }
  }

  function openTransfer() {
    if (!current) return;
    const others = (me.agents || []).filter((a) => a.id !== current.assignee?.id);
    if (!others.length) { U.toast('当前租户暂无其他客服可转交', 'error'); return; }
    const modal = U.openModal(`
      <div class="modal-head"><h3>转交会话</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">
        <label class="field"><span>转交给</span>
          <select class="select" id="transferTarget">
            ${others.map((a) => `<option value="${U.esc(a.id)}">${U.esc(a.name)} · ${U.esc(a.team)}${a.online ? '' : '（离线）'}</option>`).join('')}
          </select>
        </label>
        <p class="muted small">转交后当前会话会出现在目标客服的进行中列表。</p>
      </div>
      <div class="modal-foot"><button class="btn" data-close>取消</button><button class="btn primary" id="transferGo">确认转交</button></div>
    `);
    modal.wrap.querySelector('#transferGo').addEventListener('click', async () => {
      const go = modal.wrap.querySelector('#transferGo');
      const id = current.id;
      if (go.disabled) return;
      go.disabled = true;
      U.busy(go, true, '转交中');
      try {
        await U.api(`/api/agent/conversations/${encodeURIComponent(id)}/transfer`, { method: 'POST', body: { agentId: modal.wrap.querySelector('#transferTarget').value } });
        modal.close();
        await openConv(id, true);
        U.toast('已转交', 'ok');
      } catch (e) {
        U.busy(go, false);
        go.disabled = false;
        U.toast(e.message, 'error');
      }
    });
  }

  function openSupport() {
    if (!current) return;
    const others = (me.agents || []).filter((a) => a.id !== me.agent.id);
    if (!others.length) { U.toast('当前租户暂无其他客服', 'error'); return; }
    const modal = U.openModal(`
      <div class="modal-head"><h3>呼叫支援</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">
        <div class="field"><span>选择支援客服</span>
          <div class="support-list">
            ${others.map((a) => `<label class="support-row"><input type="checkbox" value="${U.esc(a.id)}" /> <span>${U.esc(a.name)} · ${U.esc(a.team)}</span><span class="${a.online ? 'online' : 'offline'}">${a.online ? '在线' : '离线'}</span></label>`).join('')}
          </div>
        </div>
        <p class="muted small">支援客服会加入会话参与人，不会改变当前责任人。</p>
      </div>
      <div class="modal-foot"><button class="btn" data-close>取消</button><button class="btn primary" id="supportGo">确认呼叫</button></div>
    `);
    modal.wrap.querySelector('#supportGo').addEventListener('click', async () => {
      const ids = [...modal.wrap.querySelectorAll('.support-row input:checked')].map((x) => x.value);
      if (!ids.length) { U.toast('请选择至少一名支援客服', 'error'); return; }
      const go = modal.wrap.querySelector('#supportGo');
      const id = current.id;
      if (go.disabled) return;
      go.disabled = true;
      U.busy(go, true, '呼叫中');
      try {
        await U.api(`/api/agent/conversations/${encodeURIComponent(id)}/support`, { method: 'POST', body: { agentIds: ids } });
        modal.close();
        await openConv(id, true);
        U.toast('已呼叫支援', 'ok');
      } catch (e) {
        U.busy(go, false);
        go.disabled = false;
        U.toast(e.message, 'error');
      }
    });
  }


  function openClose() {
    if (!current) return;
    const modal = U.openModal(`
      <div class="modal-head"><h3>结束会话</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">
        <label class="field"><span>结案备注（可选）</span>
          <textarea class="textarea" id="closeNote" placeholder="例如：已定位为线程池打满，待下个版本修复"></textarea>
        </label>
        <p class="muted small">结束后访客会收到满意度评分入口。</p>
      </div>
      <div class="modal-foot"><button class="btn" data-close>取消</button><button class="btn danger" id="closeGo">结束会话</button></div>
    `);
    modal.wrap.querySelector('#closeGo').addEventListener('click', async () => {
      const go = modal.wrap.querySelector('#closeGo');
      const id = current.id;
      go.disabled = true;
      U.busy(go, true, '结束中');
      try {
        const r = await U.api(`/api/agent/conversations/${encodeURIComponent(id)}/close`, { method: 'POST', body: { note: modal.wrap.querySelector('#closeNote').value } });
        modal.close();
        await openConv(id);
        U.toast(r && r.alreadyClosed ? '会话已经是结束状态' : '会话已结束', 'ok');
      } catch (e) {
        U.toast(e.message, 'error');
        go.disabled = false;
        U.busy(go, false);
      }
    });
  }

  async function lookup() {
    const q = $('lookupInput').value.trim();
    if (!q) return;
    const out = $('lookupResult');
    try {
      const data = await U.api(`/api/agent/lookup?q=${encodeURIComponent(q)}`);
      const docs = data.docs || [];
      const t = data.tickets || [];
      const r = data.releases || [];
      out.innerHTML = `
        ${docs.length ? `<div class="tiny muted" style="font-weight:700;margin:4px 0">知识库 ${docs.length}</div>` : ''}
        ${docs.map((d) => `<div class="mt-row doc-hit" data-doc="${U.esc(d.id)}" style="cursor:pointer"><span class="key">文档</span><span class="title">${U.esc(d.title)}</span><span class="badge">查看</span></div>`).join('')}
        ${t.length ? `<div class="tiny muted" style="font-weight:700;margin:8px 0 4px">工单 ${t.length}</div>` : ''}
        ${t.map((x) => `<div class="mt-row"><span class="key">${U.esc(x.key)}</span><span class="title">${U.esc(x.title)}</span><span class="badge">${U.esc(x.status)}</span></div>`).join('')}
        ${r.length ? `<div class="tiny muted" style="font-weight:700;margin:8px 0 4px">发布 ${r.length}</div>` : ''}
        ${r.map((x) => `<div class="mt-row"><span class="key">${U.esc(x.service)}</span><span class="title">${U.esc(x.version)} · ${U.esc(x.env)}</span><span class="rel-status ${U.esc(x.status)}">${U.esc(x.status)}</span></div>`).join('')}
        ${(!docs.length && !t.length && !r.length) ? '<div class="muted tiny" style="padding:6px 0">没有匹配结果</div>' : ''}
      `;
      out.querySelectorAll('.doc-hit').forEach((el) => el.addEventListener('click', () => openDoc(el.dataset.doc)));
    } catch (e) { U.toast(e.message, 'error'); }
  }

  async function openDoc(id) {
    try {
      const data = await U.api(`/api/public/doc?tenant=${encodeURIComponent(me.tenant.id)}&id=${encodeURIComponent(id)}`);
      U.openModal(`
        <div class="modal-head"><h3>${U.esc(data.doc.title)}</h3><button class="close-x" data-close>×</button></div>
        <div class="modal-body"><div class="pre" style="font-size:13px;white-space:pre-wrap">${U.esc(data.doc.body)}</div></div>
        <div class="modal-foot"><button class="btn" data-close>关闭</button></div>
      `);
    } catch (e) { U.toast(e.message, 'error'); }
  }

  boot();
})();
