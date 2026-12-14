(() => {
  const $ = (id) => document.getElementById(id);
  const U = window.UIDesk;
  const LS = { tenant: 'ld_tenant', conv: 'ld_conv', token: 'ld_token', name: 'ld_name' };
  const HIST_KEY = 'ld_hist_v1';
  const EMBED = new URLSearchParams(location.search).get('embed') === '1';
  if (EMBED) document.body.classList.add('vp-embed');
  const PLACEHOLDER = `
    <div class="chat-placeholder">
      <div class="ph-badge">AI</div>
      <div class="ph-title">先问一句，剩下的交给我</div>
      <div class="ph-sub">知识库问答 · 工单 / 发布查询 · 值班安排。需要真人时，随时转人工。</div>
    </div>`;
  const MAX_FILES = 3;
  const MAX_SIZE = 10 * 1024 * 1024;
  const ACCEPT_EXT = ['png', 'jpg', 'jpeg', 'webp', 'gif', 'pdf', 'txt', 'log', 'md', 'csv', 'json', 'zip'];

  let tenants = [];
  let tenant = null;
  let conv = null;
  let token = null;
  let es = null;
  let seen = new Set();
  let streaming = null;
  let readTimer = null;
  let syncTimer = null;
  let pending = [];
  let sending = false;
  let booted = false;
  let ratingDraft = null;

  function loadLocal() {
    return {
      tenantId: localStorage.getItem(LS.tenant),
      convId: localStorage.getItem(LS.conv),
      token: localStorage.getItem(LS.token),
      name: localStorage.getItem(LS.name) || '',
    };
  }

  function readHist() {
    try {
      const v = JSON.parse(localStorage.getItem(HIST_KEY) || '{}');
      return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
    } catch { return {}; }
  }

  function writeHist(h) {
    try { localStorage.setItem(HIST_KEY, JSON.stringify(h)); } catch {}
  }

  function rememberConv() {
    if (!conv || !token) return;
    const h = readHist();
    const list = Array.isArray(h[conv.tenantId]) ? h[conv.tenantId] : [];
    const last = conv.messages && conv.messages.length ? conv.messages[conv.messages.length - 1] : null;
    const firstVisitor = (conv.messages || []).find((m) => m.role === 'visitor');
    const preview = last
      ? (last.text || (last.attachments && last.attachments.length ? `[附件] ${last.attachments[0].name}` : '')).slice(0, 60)
      : '';
    const entry = {
      id: conv.id,
      token,
      tenantId: conv.tenantId,
      at: conv.createdAt || new Date().toISOString(),
      lastAt: (last && last.at) || conv.updatedAt || '',
      preview,
      title: String((firstVisitor && firstVisitor.text) || conv.visitorName || '会话').slice(0, 40),
      visitorName: conv.visitorName || '',
      status: conv.status,
    };
    const idx = list.findIndex((x) => x.id === conv.id);
    if (idx >= 0) list[idx] = { ...list[idx], ...entry };
    else list.unshift(entry);
    h[conv.tenantId] = list.slice(0, 20);
    writeHist(h);
  }

  function removeHist(tenantId, convId) {
    const h = readHist();
    h[tenantId] = (h[tenantId] || []).filter((x) => x.id !== convId);
    if (!h[tenantId].length) delete h[tenantId];
    writeHist(h);
  }

  function historyEntries() {
    const h = readHist();
    const out = [];
    for (const tid of Object.keys(h)) for (const e of h[tid] || []) out.push(e);
    return out.sort((a, b) => String(b.lastAt || b.at).localeCompare(String(a.lastAt || a.at)));
  }

  function clearConv() {
    clearPending();
    clearTimeout(readTimer);
    clearInterval(syncTimer);
    localStorage.removeItem(LS.conv);
    localStorage.removeItem(LS.token);
    conv = null;
    token = null;
    seen = new Set();
    streaming = null;
    if (es) { es.close(); es = null; }
    $('chatBody').innerHTML = PLACEHOLDER;
    $('startPanel').style.display = '';
    $('handoffBanner').style.display = 'none';
    $('csatBar').style.display = 'none';
    updateChrome();
  }

  function pickTenant(id) {
    const found = tenants.find((t) => t.id === id) || tenants[0];
    tenant = found || null;
    if (tenant) localStorage.setItem(LS.tenant, tenant.id);
    renderTenantSwitch();
    updateChrome();
  }

  function renderTenantSwitch() {
    const el = $('tenantSelect');
    if (!el) return;
    el.innerHTML = tenants.map((t) => `<option value="${U.esc(t.id)}" ${tenant && t.id === tenant.id ? 'selected' : ''}>${U.esc(t.brand)}</option>`).join('');
    if (tenant) el.value = tenant.id;
  }

  function statusLabel() {
    if (!conv) return { text: 'AI 在线', dot: '' };
    if (conv.status === 'BOT') return { text: 'AI 在线 · 可随时转人工', dot: '' };
    if (conv.status === 'QUEUED') return { text: '等待人工接入', dot: 'warn' };
    if (conv.status === 'ASSIGNED') return { text: `人工中 · ${conv.assignee ? conv.assignee.name : '客服'}`, dot: '' };
    if (conv.status === 'SUSPENDED') return { text: '客服已挂起，稍后继续', dot: 'warn' };
    if (conv.status === 'PENDING') return { text: '等待你确认是否解决', dot: 'warn' };
    if (conv.status === 'RESOLVED') return { text: '问题已解决', dot: 'ok' };
    return { text: conv.closeReason === 'invalid' ? '会话已关闭 · 无效' : '会话已结束', dot: 'muted' };
  }

  function updateChrome() {
    document.body.classList.toggle('vp-has-conv', !!conv);
    if (tenant) {
      const ut = tenant.userTerminal || {};
      const basic = ut.basic || {};
      const robot = ut.robot || {};
      $('brandName').textContent = `${tenant.brand} · 答疑助手`;
      $('brandSub').textContent = tenant.tagline || '研发支持 · 随时提问';
      if ($('tenantSelect')) $('tenantSelect').value = tenant.id;
      if (EMBED) $('expandBtn').style.display = '';
      $('tenantTitle').textContent = `${tenant.brand} · ${robot.nickname || '研发助手'}`;
      $('tenantSub').textContent = basic.guide || (tenant.tagline + ' · AI 先答，复杂问题转人工');
      $('headTitle').textContent = tenant.name;
      $('headAvatar').textContent = String(basic.logoText || tenant.brand || 'A').slice(0, 1).toUpperCase();
      $('headAvatar').style.setProperty('--tenant-color', basic.themeColor || tenant.color || '#2f6fed');
      const features = basic.features && basic.features.length ? basic.features
        : ['知识库引用', '工单 / 发布 / 值班', '值班路由转人工'];
      $('heroFeatures').innerHTML = features.map((f) => `<span>${U.esc(f)}</span>`).join('');
      const buttons = (ut.permanentButtons || []).filter((b) => b.enabled !== false);
      const btnBox = $('visitorButtons');
      btnBox.style.display = buttons.length ? '' : 'none';
      btnBox.innerHTML = buttons.map((b, i) => `<button class="visitor-quick-btn" data-qbtn="${i}" title="${U.esc(b.desc || '')}">${U.esc(b.name)}</button>`).join('');
      btnBox.querySelectorAll('[data-qbtn]').forEach((el) => el.addEventListener('click', () => {
        const b = buttons[Number(el.dataset.qbtn)];
        if (!b) return;
        if (b.clickType === 'handoff') {
          if (!conv) { U.toast('请先开始会话', 'warn'); return; }
          if (conv.status !== 'BOT') { U.toast('当前会话已转人工或已结束', 'warn'); return; }
          handoff();
        } else {
          $('input').value = b.target || b.name;
          $('input').focus();
        }
      }));
      const ann = tenant.announcement;
      const annBar = $('visitorAnnouncement');
      if (ann) {
        annBar.style.display = '';
        $('announcementText').textContent = `${ann.title}${ann.start || ann.end ? `（${ann.start || '即日'} ~ ${ann.end || '长期'}）` : ''}`;
      } else {
        annBar.style.display = 'none';
      }
    }
    const st = statusLabel();
    $('headStatus').textContent = st.text;
    $('headDot').className = 'dot ' + st.dot;

    const terminalConv = (tenant && tenant.userTerminal && tenant.userTerminal.conversation) || {};
    const visitorClose = terminalConv.visitorClose !== false;
    $('handoffBtn').style.display = conv && conv.status === 'BOT' ? '' : 'none';
    $('endBtn').style.display = conv && visitorClose && !['CLOSED', 'RESOLVED'].includes(conv.status) ? '' : 'none';
    $('newConvBtn').style.display = conv && ['CLOSED', 'RESOLVED'].includes(conv.status) ? '' : 'none';
    $('startPanel').style.display = conv ? 'none' : '';
    const closedInput = !conv || ['CLOSED', 'RESOLVED'].includes(conv.status);
    $('input').disabled = closedInput;
    $('sendBtn').disabled = closedInput;
    $('attachBtn').disabled = closedInput;
    $('convHint').textContent = conv ? (closedInput ? '会话已结束' : `会话 ${conv.id.slice(-6)}`) : '';

    const banner = $('handoffBanner');
    if (conv && conv.status === 'QUEUED') {
      banner.style.display = '';
      $('handoffText').textContent = conv.meta && conv.meta.offhours
        ? '当前非值班时间，问题已进入人工队列。'
        : '正在等待值班客服接入，接入后会在此会话继续沟通。';
      $('handoffStatus').textContent = '待接入';
      $('handoffStatus').className = 'badge queued';
    } else if (conv && conv.status === 'ASSIGNED') {
      banner.style.display = '';
      $('handoffText').textContent = `人工已接入：${conv.assignee ? conv.assignee.name : '客服'}，可以直接对话。`;
      $('handoffStatus').textContent = '人工中';
      $('handoffStatus').className = 'badge assigned';
    } else {
      banner.style.display = 'none';
    }

    const chips = $('chips');
    const suggested = (tenant && tenant.suggested) || [];
    if (chips.dataset.tenant !== (tenant && tenant.id)) {
      chips.dataset.tenant = tenant ? tenant.id : '';
      chips.innerHTML = suggested.map((s) => `<button class="chip" data-text="${U.esc(s)}">${U.esc(s)}</button>`).join('');
      chips.querySelectorAll('.chip').forEach((b) => b.addEventListener('click', () => {
        $('input').value = b.dataset.text;
        send();
      }));
    }
    chips.style.display = conv ? '' : 'none';

    updateCsat();
  }

  function resetRatingDraft(convId) {
    ratingDraft = { convId, resolved: true, service: 0, product: 0, document: 0, badTags: {}, comment: '' };
  }

  function ratingRowsHtml(cfg) {
    const rows = [];
    const labels = { service: '服务评价', product: '产品易用度', document: '文档评价' };
    for (const key of ['service', 'product', 'document']) {
      if (!cfg[key + 'Enabled']) continue;
      const score = ratingDraft[key] || 0;
      const stars = Array.from({ length: cfg.mode }, (_, i) => `
        <button class="star ${i < score ? 'on' : ''}" type="button" data-rating-key="${key}" data-rating-score="${i + 1}" aria-label="${U.esc(labels[key])} ${i + 1} 星">${U.starIcon}</button>`).join('');
      const tags = score && score <= cfg.badThreshold ? (cfg[key + 'BadTags'] || []) : [];
      rows.push(`<div class="rating-row"><div class="rating-label">${U.esc(labels[key])}</div><div class="stars">${stars}</div>
        ${tags.length ? `<div class="rating-tags">${tags.map((t) => `<label class="rating-tag"><input type="checkbox" data-rating-tag="${key}" value="${U.esc(t)}" ${(ratingDraft.badTags[key] || []).includes(t) ? 'checked' : ''} /> ${U.esc(t)}</label>`).join('')}</div>` : ''}
      </div>`);
    }
    return rows.join('');
  }

  function updateCsat() {
    const bar = $('csatBar');
    if (!conv || !['CLOSED', 'RESOLVED'].includes(conv.status)) { bar.style.display = 'none'; return; }
    bar.style.display = '';
    const cfg = conv.ratingConfig || { mode: 5, serviceEnabled: true, productEnabled: true, documentEnabled: false, badThreshold: 2 };
    if (conv.ratings) {
      const parts = [['service', '服务'], ['product', '产品'], ['document', '文档']]
        .filter(([k]) => conv.ratings[k]).map(([k, label]) => `${label} ${conv.ratings[k]}/${conv.ratings.mode}`);
      bar.innerHTML = `<div class="rating-head">本次服务评价</div><div class="muted small">已提交：${parts.join(' · ')}${conv.ratings.comment ? ` · ${U.esc(conv.ratings.comment)}` : ''}</div>`;
      return;
    }
    if (!ratingDraft || ratingDraft.convId !== conv.id) resetRatingDraft(conv.id);
    bar.innerHTML = `
      <div class="rating-head">本次服务评价 <span class="muted tiny">${cfg.mode} 星制</span></div>
      <div class="rating-resolve">
        <span class="muted small">问题是否已解决</span>
        <button class="btn xs ${ratingDraft.resolved ? 'primary' : ''}" type="button" data-resolved="1">已解决</button>
        <button class="btn xs ${ratingDraft.resolved ? '' : 'primary'}" type="button" data-resolved="0">未解决</button>
      </div>
      ${ratingRowsHtml(cfg)}
      <textarea class="textarea rating-comment" id="ratingComment" rows="2" placeholder="补充说明（可选）">${U.esc(ratingDraft.comment)}</textarea>
      <div class="rating-foot"><span class="muted tiny" id="ratingErr"></span><button class="btn primary sm" type="button" id="ratingSubmit">提交评价</button></div>
    `;
    bar.querySelectorAll('[data-rating-score]').forEach((b) => b.addEventListener('click', () => {
      ratingDraft[b.dataset.ratingKey] = Number(b.dataset.ratingScore);
      updateCsat();
    }));
    bar.querySelectorAll('[data-rating-tag]').forEach((b) => b.addEventListener('change', () => {
      const key = b.dataset.ratingTag;
      ratingDraft.badTags[key] = [...bar.querySelectorAll(`[data-rating-tag="${key}"]:checked`)].map((x) => x.value);
    }));
    bar.querySelectorAll('[data-resolved]').forEach((b) => b.addEventListener('click', () => {
      ratingDraft.resolved = b.dataset.resolved === '1';
      updateCsat();
    }));
    bar.querySelector('#ratingComment').addEventListener('input', (e) => { ratingDraft.comment = e.target.value; });
    bar.querySelector('#ratingSubmit').addEventListener('click', submitRating);
  }

  async function submitRating() {
    if (!conv || !token) return;
    const cfg = conv.ratingConfig || {};
    const missing = ['service', 'product', 'document'].filter((k) => cfg[k + 'Enabled'] && !ratingDraft[k]);
    if (missing.length) {
      const err = $('ratingErr');
      if (err) err.textContent = '请先完成所有启用的评分项';
      return;
    }
    const btn = $('ratingSubmit');
    btn.disabled = true;
    U.busy(btn, true, '提交中');
    try {
      const ratings = { service: ratingDraft.service || undefined, product: ratingDraft.product || undefined, document: ratingDraft.document || undefined, badTags: ratingDraft.badTags };
      const r = await U.api(`/api/conversations/${encodeURIComponent(conv.id)}/csat`, {
        method: 'POST',
        body: { token, ratings, resolved: ratingDraft.resolved, comment: ratingDraft.comment },
      });
      conv.ratings = r.ratings;
      conv.csat = { score: r.ratings.service || r.ratings.product || r.ratings.document, comment: r.ratings.comment, at: r.ratings.at };
      updateCsat();
      U.toast('感谢评价', 'ok');
    } catch (e) {
      const err = $('ratingErr');
      if (err) err.textContent = e.message;
      btn.disabled = false;
      U.busy(btn, false);
    }
  }

  function scrollBottom() {
    const el = $('chatBody');
    el.scrollTop = el.scrollHeight;
  }

  function renderAll(forceBottom = false) {
    const body = $('chatBody');
    if (!conv) { body.innerHTML = PLACEHOLDER; return; }
    const wasBottom = forceBottom || body.scrollHeight - body.scrollTop - body.clientHeight < 60;
    body.innerHTML = conv.messages.map((m) => U.renderMessage(m, {
      visitorName: conv.visitorName, tenantId: conv.tenantId,
      readAt: conv.handoffAt ? (conv.agentReadAt || null) : undefined,
      attachToken: token,
    })).join('');
    if (streaming) {
      body.insertAdjacentHTML('beforeend', U.renderStreaming(streaming.id, streaming.text, {}));
    }
    if (wasBottom) scrollBottom();
    body.querySelectorAll('img').forEach((img) => {
      if (!img.complete) img.addEventListener('load', () => {
        if (body.scrollHeight - body.scrollTop - body.clientHeight < 80) scrollBottom();
      }, { once: true });
    });
  }

  function appendMsg(m, forceBottom = false) {
    if (!m || !conv || seen.has(m.id)) return;
    seen.add(m.id);
    conv.messages.push(m);
    renderAll(forceBottom);
    updateChrome();
    rememberConv();
  }

  function applyState(s) {
    if (!conv) return;
    conv.status = s.status;
    conv.assignee = s.assignee;
    conv.csat = s.csat;
    conv.ratings = s.ratings || conv.ratings || null;
    conv.closeReason = s.closeReason || conv.closeReason;
    conv.handoffAt = s.handoffAt || conv.handoffAt;
    conv.closedAt = s.closedAt || conv.closedAt;
    conv.meta = s.meta || conv.meta;
    if (s.agentReadAt) conv.agentReadAt = s.agentReadAt;
    if (s.visitorReadAt) conv.visitorReadAt = s.visitorReadAt;
    updateChrome();
    renderAll();
    rememberConv();
  }

  function markRead() {
    if (!conv || !token || document.hidden) return;
    const lastAgent = [...conv.messages].reverse().find((m) => m.role === 'agent');
    if (!lastAgent) return;
    if (conv.visitorReadAt && new Date(lastAgent.at) <= new Date(conv.visitorReadAt)) return;
    clearTimeout(readTimer);
    readTimer = setTimeout(async () => {
      try {
        const r = await U.api(`/api/conversations/${encodeURIComponent(conv.id)}/read`, { method: 'POST', body: { token } });
        if (r && r.readAt) conv.visitorReadAt = r.readAt;
      } catch {}
    }, 350);
  }

  function mergeSnapshot(fresh) {
    if (!conv || !fresh || fresh.id !== conv.id) return false;
    const ids = new Set(conv.messages.map((m) => m.id));
    let added = 0;
    for (const m of fresh.messages || []) {
      if (!ids.has(m.id)) { conv.messages.push(m); seen.add(m.id); added++; }
    }
    conv.messages.sort((a, b) => String(a.at).localeCompare(String(b.at)));
    if (streaming && conv.messages.some((m) => m.id === streaming.id)) streaming = null;
    conv.status = fresh.status;
    conv.assignee = fresh.assignee;
    conv.csat = fresh.csat;
    conv.ratings = fresh.ratings || conv.ratings || null;
    conv.closeReason = fresh.closeReason || conv.closeReason;
    conv.ratingConfig = fresh.ratingConfig || conv.ratingConfig;
    conv.handoffAt = fresh.handoffAt || conv.handoffAt;
    conv.closedAt = fresh.closedAt || conv.closedAt;
    conv.agentReadAt = fresh.agentReadAt || conv.agentReadAt;
    conv.visitorReadAt = fresh.visitorReadAt || conv.visitorReadAt;
    conv.meta = fresh.meta || conv.meta;
    renderAll();
    updateChrome();
    return added > 0;
  }

  async function syncConv() {
    if (!conv || !token || document.hidden) return;
    const id = conv.id;
    try {
      const data = await U.api(`/api/conversations/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`);
      if (!conv || conv.id !== id || !data || !data.conversation) return;
      if (mergeSnapshot(data.conversation)) markRead();
    } catch {}
  }

  function startSync() {
    clearInterval(syncTimer);
    syncTimer = setInterval(syncConv, 6000);
  }

  function scheduleSync() {
    if (!conv || !token) return;
    [1200, 4000].forEach((ms) => setTimeout(() => syncConv().catch(() => {}), ms));
  }

  function connectSSE() {
    if (!conv || !token) return;
    if (es) es.close();
    let opened = false;
    es = new EventSource(`/api/conversations/${encodeURIComponent(conv.id)}/stream?token=${encodeURIComponent(token)}`);
    es.addEventListener('message', (ev) => {
      try {
        const m = JSON.parse(ev.data);
        appendMsg(m);
        if (m.role === 'agent') markRead();
      } catch {}
    });
    es.addEventListener('state', (ev) => {
      try { applyState(JSON.parse(ev.data)); } catch {}
    });
    es.addEventListener('read', (ev) => {
      if (!conv) return;
      try {
        const d = JSON.parse(ev.data);
        if (d.agentReadAt) conv.agentReadAt = d.agentReadAt;
        if (d.visitorReadAt) conv.visitorReadAt = d.visitorReadAt;
        renderAll();
      } catch {}
    });
    es.addEventListener('bot_start', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        streaming = { id: d.id, text: '' };
        renderAll();
      } catch {}
    });
    es.addEventListener('bot_delta', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        if (!streaming || streaming.id !== d.id) return;
        streaming.text += d.delta;
        const el = document.querySelector(`[data-stream="${streaming.id}"] .stream-text`);
        if (el) el.textContent = streaming.text;
        const body = $('chatBody');
        if (body.scrollHeight - body.scrollTop - body.clientHeight < 80) scrollBottom();
      } catch {}
    });
    es.addEventListener('bot_end', (ev) => {
      try {
        const d = JSON.parse(ev.data);
        streaming = null;
        appendMsg(d.message);
        renderAll();
        updateChrome();
      } catch {}
    });
    es.onerror = () => {
      $('headDot').className = 'dot muted';
      $('headStatus').textContent = '连接中断，正在重连…';
    };
    es.onopen = () => {
      updateChrome();
      if (opened) syncConv();
      opened = true;
    };
    startSync();
  }

  async function loadConversation(id, tok) {
    const data = await U.api(`/api/conversations/${encodeURIComponent(id)}?token=${encodeURIComponent(tok)}`);
    conv = data.conversation;
    token = tok;
    streaming = null;
    clearPending();
    if (!tenant || tenant.id !== conv.tenantId) {
      pickTenant(conv.tenantId);
      localStorage.setItem(LS.tenant, conv.tenantId);
    }
    clearTimeout(readTimer);
    seen = new Set(conv.messages.map((m) => m.id));
    renderAll(true);
    updateChrome();
    connectSSE();
    markRead();
    rememberConv();
  }

  async function startConversation() {
    if (!tenant) return U.toast('请选择租户', 'error');
    const name = ($('visitorName').value || localStorage.getItem(LS.name) || '').trim();
    if (name) localStorage.setItem(LS.name, name);
    try {
      const data = await U.api('/api/conversations', { method: 'POST', body: { tenantId: tenant.id, name } });
      conv = data.conversation;
      token = data.token;
      localStorage.setItem(LS.conv, conv.id);
      localStorage.setItem(LS.token, token);
      seen = new Set(conv.messages.map((m) => m.id));
      renderAll(true);
      updateChrome();
      connectSSE();
      markRead();
      rememberConv();
      $('input').focus();
    } catch (e) {
      U.toast(e.message, 'error');
    }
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

  async function send() {
    if (!conv || !token) { U.toast('先开始会话'); return; }
    if (sending) return;
    if (['CLOSED', 'RESOLVED'].includes(conv.status)) { U.toast('会话已结束，请开始新会话'); return; }
    const text = $('input').value.trim();
    if (!text && !pending.length) return;
    const files = pending.slice();
    const convId = conv.id;
    sending = true;
    U.busy($('sendBtn'), true, '发送中');
    try {
      const attachments = [];
      for (const p of files) {
        if (!p.attachment) p.attachment = await U.upload(convId, p.file, token);
        attachments.push(p.attachment.id);
      }
      const r = await U.api(`/api/conversations/${encodeURIComponent(convId)}/messages`, {
        method: 'POST',
        body: { token, text, attachments },
      });
      if (conv && conv.id === convId) appendMsg(r.message, true);
      clearPending();
      $('input').value = '';
      resizeInput();
      scheduleSync();
      if (r.needHandoffForm && r.handoffForm) openHandoffForm(r.handoffForm);
    } catch (e) {
      U.toast(e.message, 'error');
    } finally {
      sending = false;
      U.busy($('sendBtn'), false);
      $('sendBtn').disabled = !conv || ['CLOSED', 'RESOLVED'].includes(conv.status);
    }
  }

  function handoffToast() {
    if (conv.status === 'QUEUED') {
      U.toast(conv.meta && conv.meta.offhours ? '当前非值班时间，已进入人工队列' : '已进入人工队列，值班客服上线后接手', 'ok');
    } else if (conv.assignee) {
      U.toast(`已转接给 ${conv.assignee.name}`, 'ok');
    } else {
      U.toast('已转人工', 'ok');
    }
  }

  function applyHandoff(r) {
    if (r && r.conversation) {
      conv = r.conversation;
      seen = new Set(conv.messages.map((m) => m.id));
      streaming = null;
      renderAll(true);
      updateChrome();
    }
  }

  async function postHandoff(domainId) {
    const r = await U.api(`/api/conversations/${encodeURIComponent(conv.id)}/handoff`, {
      method: 'POST',
      body: domainId ? { token, domainId } : { token },
    });
    applyHandoff(r);
    handoffToast();
    return r;
  }

  function handoffFieldHtml(field, i) {
    const id = `hfField${i}`;
    const required = field.required ? 'required' : '';
    const star = field.required ? '<b style="color:var(--red);font-weight:700"> *</b>' : '';
    let control = '';
    if (field.type === 'textarea') {
      control = `<textarea class="textarea" id="${id}" data-hf-name="${U.esc(field.name)}" placeholder="${U.esc(field.placeholder || '')}" ${required} style="min-height:84px"></textarea>`;
    } else if (field.type === 'select') {
      control = `<select class="select" id="${id}" data-hf-name="${U.esc(field.name)}" ${required}>
        <option value="">${U.esc(field.placeholder || '请选择…')}</option>
        ${(field.options || []).map((o) => `<option value="${U.esc(o.value)}">${U.esc(o.label)}${o.agentName ? ' · ' + U.esc(o.agentName) : ''}</option>`).join('')}
      </select>`;
    } else {
      const type = field.type === 'url' ? 'url' : field.type === 'number' ? 'number' : 'text';
      control = `<input class="input" id="${id}" type="${type}" data-hf-name="${U.esc(field.name)}" placeholder="${U.esc(field.placeholder || '')}" ${required} />`;
    }
    return `<label class="field" style="margin-bottom:13px"><span>${U.esc(field.label)}${star}</span>${control}</label>`;
  }

  function openHandoffForm(form) {
    const fields = (form && form.fields) || [];
    if (!fields.length) return postHandoff().catch((e) => U.toast(e.message, 'error'));
    const modal = U.openModal(`
      <div class="modal-head"><h3>${U.esc(form.title || '转人工前请补充信息')}</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">
        <p class="muted small" style="margin:0 0 14px">${U.esc(form.description || form.help || '请补充信息，方便对应负责人快速接手。')}</p>
        ${fields.map(handoffFieldHtml).join('')}
      </div>
      <div class="modal-foot equal"><button class="btn" data-close>取消</button><button class="btn primary" id="handoffGo">提交并转人工</button></div>
    `);
    const go = modal.wrap.querySelector('#handoffGo');
    const first = modal.wrap.querySelector('[data-hf-name]');
    if (first) first.focus();
    go.addEventListener('click', async () => {
      const values = {};
      let firstBad = null;
      for (const field of fields) {
        const el = modal.wrap.querySelector(`[data-hf-name="${CSS.escape(field.name)}"]`);
        const v = el ? String(el.value || '').trim() : '';
        if (field.required && !v) {
          firstBad = firstBad || { el, msg: `请填写「${field.label}」` };
          continue;
        }
        if (field.type === 'url' && v && !/^[a-z][a-z0-9+.-]*:\/\//i.test(v)) {
          firstBad = firstBad || { el, msg: `「${field.label}」请填写完整链接（含 http:// 或 https://）` };
          continue;
        }
        if (v) values[field.name] = v;
      }
      if (firstBad) {
        U.toast(firstBad.msg, 'error');
        if (firstBad.el) firstBad.el.focus();
        return;
      }
      go.disabled = true;
      U.busy(go, true, '提交中');
      try {
        const r = await U.api(`/api/conversations/${encodeURIComponent(conv.id)}/handoff`, {
          method: 'POST',
          body: { token, formData: values },
        });
        applyHandoff(r);
        handoffToast();
        modal.close();
      } catch (e) {
        U.toast(e.message, 'error');
        go.disabled = false;
        U.busy(go, false);
      }
    });
  }

  async function handoff() {
    if (!conv || !token) { U.toast('先开始会话'); return; }
    if (conv.status !== 'BOT') { updateChrome(); return; }
    const form = tenant && tenant.handoffForm && tenant.handoffForm.enabled && tenant.handoffForm.fields && tenant.handoffForm.fields.length
      ? tenant.handoffForm : null;
    if (form) { openHandoffForm(form); return; }
    const btn = $('handoffBtn');
    btn.disabled = true;
    try {
      await postHandoff();
    } catch (e) {
      if (e.status === 428 && e.data && e.data.handoffForm) openHandoffForm(e.data.handoffForm);
      else U.toast(e.message, 'error');
    } finally {
      btn.disabled = false;
      updateChrome();
    }
  }

  async function endConv() {
    if (!conv || !token || ['CLOSED', 'RESOLVED'].includes(conv.status)) { updateChrome(); return; }
    const modal = U.openModal(`
      <div class="modal-head"><h3>结束本次会话</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">
        <p class="muted small" style="margin:0">结束后将不能继续发送消息，可以对本次服务进行评分。若问题还没解决，建议先转人工。</p>
      </div>
      <div class="modal-foot equal"><button class="btn" data-close>再等等</button><button class="btn danger" id="endGo">结束会话</button></div>
    `);
    const go = modal.wrap.querySelector('#endGo');
    go.addEventListener('click', async () => {
      go.disabled = true;
      U.busy(go, true, '结束中');
      try {
        const r = await U.api(`/api/conversations/${encodeURIComponent(conv.id)}/close`, { method: 'POST', body: { token } });
        if (r && r.conversation) {
          conv = r.conversation;
          seen = new Set(conv.messages.map((m) => m.id));
          streaming = null;
          renderAll(true);
          updateChrome();
        }
        modal.close();
        U.toast('会话已结束，可对本次服务评分', 'ok');
      } catch (e) {
        U.toast(e.message, 'error');
        go.disabled = false;
        U.busy(go, false);
      }
    });
  }

  function resizeInput() {
    const el = $('input');
    el.style.height = 'auto';
    el.style.height = Math.min(120, el.scrollHeight) + 'px';
  }

  function showDrawer(id) {
    const back = $(id);
    if (!back) return;
    back.hidden = false;
    requestAnimationFrame(() => back.classList.add('open'));
    document.body.classList.add('vp-lock');
  }

  function closeDrawer(id) {
    const back = $(id);
    if (!back || back.hidden) return;
    back.classList.remove('open');
    setTimeout(() => { if (!back.classList.contains('open')) back.hidden = true; }, 200);
    if (!document.querySelector('.vp-drawer-back.open')) document.body.classList.remove('vp-lock');
  }

  function openHistory() {
    closeDrawer('ticketDrawer');
    rememberConv();
    const el = $('historyList');
    const list = historyEntries();
    el.innerHTML = list.length ? list.map((e) => {
      const brand = ((tenants.find((t) => t.id === e.tenantId) || {}).brand) || e.tenantId;
      return `<button class="vp-hist-row" data-hist="${U.esc(e.id)}" data-hist-tenant="${U.esc(e.tenantId)}">
        <span class="vp-hist-top"><b>${U.esc(e.title || '会话')}</b><span class="vp-hist-time">${U.timeShort(e.lastAt || e.at)}</span></span>
        <span class="vp-hist-mid"><span class="vp-hist-brand">${U.esc(brand)}</span>${U.statusBadge(e.status || 'BOT')}</span>
        <span class="vp-hist-preview">${U.esc(e.preview || e.visitorName || '')}</span>
      </button>`;
    }).join('') : '<div class="vp-empty">暂无历史会话，开始提问后会自动记录在本机。</div>';
    el.querySelectorAll('[data-hist]').forEach((b) => b.addEventListener('click', () => {
      const h = readHist();
      const tid = b.dataset.histTenant;
      const entry = (h[tid] || []).find((x) => x.id === b.dataset.hist);
      if (!entry) return;
      closeDrawer('historyDrawer');
      loadConversation(entry.id, entry.token).catch((e) => {
        if (e.status === 401 || e.status === 404) {
          removeHist(tid, entry.id);
          openHistory();
          U.toast('该会话已失效，已从历史中移除', 'error');
        } else {
          U.toast(e.message, 'error');
        }
      });
    }));
    showDrawer('historyDrawer');
  }

  async function loadTickets() {
    const el = $('ticketList');
    const tenantId = (tenant || tenants[0] || {}).id;
    if (!tenantId) { el.innerHTML = '<div class="vp-empty">暂无可用租户</div>'; return; }
    const q = $('ticketSearch').value.trim();
    el.innerHTML = U.loadingBlock('检索中…');
    try {
      const data = await U.api(`/api/public/tickets?tenant=${encodeURIComponent(tenantId)}&q=${encodeURIComponent(q)}`);
      const rows = data.tickets || [];
      el.innerHTML = rows.length ? rows.map((t) => `<button class="vp-ticket-row" data-ticket="${U.esc(t.key)}">
        <span class="vp-ticket-top"><span class="vp-ticket-key">${U.esc(t.key)}</span><span class="badge ${/已解决|已通过/.test(t.status) ? 'ok' : /处理中|待执行|待评审|待审批|排期中/.test(t.status) ? 'warn' : ''}">${U.esc(t.status)}</span></span>
        <span class="vp-ticket-title">${U.esc(t.title)}</span>
        <span class="vp-ticket-sub">${U.esc(t.type || '')} · ${U.esc(t.owner || '')} · ${U.timeShort(t.updatedAt)}</span>
      </button>`).join('') : '<div class="vp-empty">没有匹配的工单，换个关键词试试。</div>';
      el.querySelectorAll('[data-ticket]').forEach((b) => b.addEventListener('click', () => {
        closeDrawer('ticketDrawer');
        if (!conv) { U.toast('请先开始会话，再把工单问题发给助手', 'error'); return; }
        $('input').value = `${b.dataset.ticket} 这个工单什么状态？`;
        $('input').focus();
        U.toast('已填入输入框，回车即可提问', 'ok');
      }));
    } catch (e) {
      el.innerHTML = `<div class="vp-empty">检索失败：${U.esc(e.message)}</div>`;
    }
  }

  function openTickets() {
    closeDrawer('historyDrawer');
    showDrawer('ticketDrawer');
    $('ticketSearch').value = '';
    loadTickets();
    $('ticketSearch').focus();
  }

  function openFeedback() {
    const m = U.openModal(`
      <div class="modal-head"><h3>产品反馈</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">
        <p class="small" style="margin:0 0 10px">提交使用建议、缺陷或功能需求，会进入产品工作项池。</p>
        <div class="vp-todo">演示环境：反馈入口暂为占位，正式接入后将跳转产品工作项平台。</div>
      </div>
      <div class="modal-foot equal"><button class="btn ghost" data-close>关闭</button><button class="btn primary" id="feedbackGo">去提交反馈</button></div>
    `);
    m.wrap.querySelector('#feedbackGo').addEventListener('click', () => {
      U.toast('演示环境暂未接入工作项平台');
    });
  }

  function openFullPage() {
    const q = tenant ? `?tenant=${encodeURIComponent(tenant.id)}` : '';
    window.open('/index.html' + q, '_blank', 'noopener');
  }

  function bind() {
    $('tenantSelect').addEventListener('change', (e) => {
      const id = e.target.value;
      if (tenant && id === tenant.id) return;
      rememberConv();
      closeDrawer('historyDrawer');
      closeDrawer('ticketDrawer');
      clearConv();
      pickTenant(id);
    });
    $('historyBtn').addEventListener('click', openHistory);
    $('ticketBtn').addEventListener('click', openTickets);
    $('feedbackBtn').addEventListener('click', openFeedback);
    $('expandBtn').addEventListener('click', openFullPage);
    document.querySelectorAll('[data-drawer-close]').forEach((b) => b.addEventListener('click', () => closeDrawer(b.dataset.drawerClose)));
    ['historyDrawer', 'ticketDrawer'].forEach((id) => {
      const back = $(id);
      back.addEventListener('click', (e) => { if (e.target === back) closeDrawer(id); });
    });
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') { closeDrawer('historyDrawer'); closeDrawer('ticketDrawer'); }
    });
    $('ticketSearchBtn').addEventListener('click', loadTickets);
    $('ticketSearch').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); loadTickets(); }
    });
    $('startBtn').addEventListener('click', startConversation);
    $('visitorName').addEventListener('keydown', (e) => { if (e.key === 'Enter') startConversation(); });
    $('sendBtn').addEventListener('click', send);
    $('attachBtn').addEventListener('click', () => $('fileInput').click());
    $('fileInput').addEventListener('change', (e) => { addFiles(e.target.files); e.target.value = ''; });
    $('handoffBtn').addEventListener('click', handoff);
    $('endBtn').addEventListener('click', endConv);
    $('newConvBtn').addEventListener('click', () => {
      clearConv();
      $('startPanel').style.display = '';
    });
    $('input').addEventListener('input', resizeInput);
    $('input').addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); send(); }
    });
    document.addEventListener('paste', (e) => {
      const files = U.pasteFiles(e.clipboardData);
      if (!files.length) return;
      e.preventDefault();
      if (!conv || ['CLOSED', 'RESOLVED'].includes(conv.status)) {
        U.toast(conv ? '会话已结束，请开始新会话' : '请先开始会话再粘贴图片', 'error');
        return;
      }
      addFiles(files);
      U.toast(`已添加 ${files.length} 张图片`, 'ok');
      $('input').focus();
    });
    document.addEventListener('visibilitychange', () => { if (!document.hidden) { markRead(); syncConv(); } });
    $('chatBody').addEventListener('click', async (e) => {
      const c = e.target.closest('.citation');
      if (!c) return;
      try {
        const data = await U.api(`/api/public/doc?tenant=${encodeURIComponent(conv.tenantId)}&id=${encodeURIComponent(c.dataset.doc)}`);
        U.openModal(`
          <div class="modal-head"><h3>${U.esc(data.doc.title)}</h3><button class="close-x" data-close>×</button></div>
          <div class="modal-body"><div class="pre" style="font-size:13px">${U.esc(data.doc.body)}</div></div>
          <div class="modal-foot"><button class="btn" data-close>关闭</button></div>
        `);
      } catch (err) { U.toast('引用读取失败', 'error'); }
    });
  }

  async function boot() {
    if (booted) return;
    booted = true;
    bind();
    if (window.matchMedia('(max-width: 480px)').matches) $('input').placeholder = '输入你的问题…';
    try {
      const data = await U.api('/api/public/tenants');
      tenants = data.tenants || [];
    } catch (e) {
      U.toast('无法加载租户：' + e.message, 'error');
      return;
    }
    renderTenantSwitch();
    const local = loadLocal();
    const query = new URLSearchParams(location.search);
    const urlTenant = query.get('tenant');
    const urlConv = query.get('conv');
    const urlToken = query.get('token');
    pickTenant(urlTenant || local.tenantId || (tenants[0] && tenants[0].id));
    $('visitorName').value = local.name;
    if (urlConv && urlToken) {
      try {
        await loadConversation(urlConv, urlToken);
      } catch (e) {
        if (e.status === 401 || e.status === 404) clearConv();
        else { U.toast('会话加载失败：' + e.message, 'error'); updateChrome(); }
      }
    } else if (local.convId && local.token && (!urlTenant || urlTenant === local.tenantId)) {
      try {
        await loadConversation(local.convId, local.token);
      } catch (e) {
        if (e.status === 401 || e.status === 404) clearConv();
        else { U.toast('会话加载失败：' + e.message, 'error'); updateChrome(); }
      }
    } else {
      updateChrome();
    }
  }

  boot();
})();
