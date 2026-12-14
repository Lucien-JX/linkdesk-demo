window.UIDesk = (() => {
  const STATUS = {
    BOT: { label: 'AI 接待', cls: 'bot' },
    QUEUED: { label: '留言', cls: 'queued' },
    ASSIGNED: { label: '进行中', cls: 'assigned' },
    SUSPENDED: { label: '已挂起', cls: 'suspended' },
    PENDING: { label: '待确认', cls: 'pending' },
    RESOLVED: { label: '已解决', cls: 'resolved' },
    CLOSED: { label: '已关闭', cls: 'closed' },
  };

  function esc(s) {
    return String(s == null ? '' : s)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  async function api(path, opts = {}) {
    const options = { headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', ...opts };
    if (options.body && typeof options.body !== 'string') options.body = JSON.stringify(options.body);
    const res = await fetch(path, options);
    let data = null;
    try { data = await res.json(); } catch { data = null; }
    if (!res.ok) {
      const err = new Error((data && data.error) || `请求失败 (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  async function upload(convId, file, token) {
    const q = new URLSearchParams({ name: file.name || 'file' });
    if (token) q.set('token', token);
    const res = await fetch(`/api/conversations/${encodeURIComponent(convId)}/uploads?${q.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': file.type || 'application/octet-stream' },
      body: file,
      credentials: 'same-origin',
    });
    let data = null;
    try { data = await res.json(); } catch {}
    if (!res.ok) {
      const err = new Error((data && data.error) || `上传失败 (${res.status})`);
      err.status = res.status;
      throw err;
    }
    return data.attachment;
  }

  function fileSize(n) {
    const size = Number(n) || 0;
    if (size < 1024) return size + ' B';
    if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KB';
    return (size / 1024 / 1024).toFixed(1) + ' MB';
  }

  // 附件是需要鉴权的（服务端按会话 token 或客服/后台 Cookie 放行）。
  // 客服台与后台有 Cookie，直接用原始 URL；访客端没有 Cookie，渲染时补上自己的会话 token。
  function attachUrl(a, opts = {}) {
    const base = String(a && a.url || '');
    if (!opts.attachToken || base.includes('token=')) return esc(base);
    const join = base.includes('?') ? '&' : '?';
    return esc(base + join + 'token=' + encodeURIComponent(opts.attachToken));
  }

  function attachmentsHtml(m, opts = {}) {
    const lazy = opts.lazy === false ? '' : ' loading="lazy"';
    const items = (m.attachments || []).map((a) => {
      const href = attachUrl(a, opts);
      if (a.kind === 'image') {
        return `<a class="attach-img" href="${href}" target="_blank" rel="noopener"><img src="${href}" alt="${esc(a.name)}"${lazy} /></a>`;
      }
      const tag = String(a.name || '').split('.').pop().slice(0, 4).toUpperCase() || 'FILE';
      return `<a class="attach-file" href="${href}" download="${esc(a.name)}" target="_blank" rel="noopener"><span class="af-ico">${esc(tag)}</span><span class="af-main"><span class="af-name">${esc(a.name)}</span><span class="af-size">${esc(fileSize(a.size))}</span></span></a>`;
    }).join('');
    return items ? `<div class="attachments">${items}</div>` : '';
  }

  function toast(msg, kind = '') {    let wrap = document.querySelector('.toast-wrap');
    if (!wrap) {
      wrap = document.createElement('div');
      wrap.className = 'toast-wrap';
      document.body.appendChild(wrap);
    }
    const el = document.createElement('div');
    el.className = 'toast ' + kind;
    el.textContent = msg;
    wrap.appendChild(el);
    setTimeout(() => el.remove(), 3200);
  }

  function statusBadge(status) {
    const s = STATUS[status] || { label: status, cls: 'closed' };
    return `<span class="badge has-dot ${s.cls}">${esc(s.label)}</span>`;
  }

  function timeShort(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    const now = new Date();
    const sameDay = d.toDateString() === now.toDateString();
    if (sameDay) return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    return `${d.getMonth() + 1}/${d.getDate()} ${d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })}`;
  }

  function timeFull(iso) {
    if (!iso) return '-';
    return new Date(iso).toLocaleString('zh-CN', { hour12: false });
  }

  function initial(name) {
    return esc(Array.from(String(name || '?').trim())[0] || '?');
  }

  function avatar(name, color, cls = '') {
    return `<span class="avatar ${cls}" style="background:${esc(color || '#5f7fbf')}">${initial(name)}</span>`;
  }

  function minuteLabel(sec) {
    if (!sec) return '0 秒';
    if (sec < 60) return `${sec} 秒`;
    const m = Math.floor(sec / 60);
    return `${m} 分 ${sec % 60} 秒`;
  }

  function renderTool(tool) {
    if (!tool || !tool.items || !tool.items.length) return '';
    if (tool.type === 'ticket') {
      const rows = tool.items.map((t) => `
        <div class="tool-row">
          <span class="key">${esc(t.key)}</span>
          <span class="t">${esc(t.title)}</span>
          <span class="m">
            <span class="badge ${t.priority === 'P1' ? 'p1' : t.priority === 'P0' ? 'p0' : 'p2'}">${esc(t.priority || '')}</span>
            <span class="badge ${/已解决|已通过/.test(t.status) ? 'ok' : /处理中|待执行/.test(t.status) ? 'warn' : ''}">${esc(t.status)}</span>
          </span>
        </div>
        <div class="tool-row" style="padding-top:0;border-top:none;color:var(--muted);font-size:11px">
          <span>${esc(t.type)} · ${esc(t.owner)} · ${esc(timeShort(t.updatedAt))}</span>
        </div>`).join('');
      return `<div class="tool-card"><div class="tc-head">工单 <span class="badge">${tool.items.length} 条</span></div>${rows}</div>`;
    }
    if (tool.type === 'release') {
      const rows = tool.items.map((r) => `
        <div class="tool-row">
          <span class="key">${esc(r.id)}</span>
          <span class="t">${esc(r.service)} <span class="muted">${esc(r.version)}</span></span>
          <span class="m"><span class="badge">${esc(r.env)}</span><span class="rel-status ${esc(r.status)}">${esc(r.status)}</span></span>
        </div>`).join('');
      return `<div class="tool-card"><div class="tc-head">发布记录 <span class="badge">${tool.items.length} 条</span></div>${rows}</div>`;
    }
    if (tool.type === 'duty') {
      const rows = tool.items.map((a) => `
        <div class="tool-row">
          <span class="key">${esc(a.name)}</span>
          <span class="t">${esc(a.team)}</span>
          <span class="m"><span class="${a.online ? 'rel-status 成功' : 'muted'}">${a.online ? '在线' : '离线'}</span><span class="badge">${esc(a.window)}</span></span>
        </div>`).join('');
      return `<div class="tool-card"><div class="tc-head">当前值班</div>${rows}</div>`;
    }
    return '';
  }

  function renderMessage(m, opts = {}) {
    if (m.role === 'system') {
      return `<div class="msg system"><div class="bubble">${esc(m.text)}</div></div>`;
    }
    const isVisitor = m.role === 'visitor';
    const isAgent = m.role === 'agent';
    const mine = opts.view === 'agent' ? isAgent : isVisitor;
    const who = isVisitor ? (opts.visitorName || '我') : isAgent ? (m.agentName || opts.agentName || '人工客服') : (opts.botName || '助手');
    const color = isVisitor ? '#64748b' : isAgent ? '#2e9e6b' : '#2f6fed';
    const citations = (m.citations || []).map((c) => `<button class="citation" data-doc="${esc(c.docId)}" data-tenant="${esc(opts.tenantId || '')}">${esc(c.title)}</button>`).join('');
    const tool = renderTool(m.tool);
    const atts = attachmentsHtml(m, opts);
    const showReceipt = mine && m.role !== 'bot' && m.role !== 'system' && opts.readAt !== undefined;
    const read = showReceipt && opts.readAt && new Date(m.at).getTime() <= new Date(opts.readAt).getTime();
    const receipt = showReceipt ? `<span class="receipt ${read ? 'read' : 'unread'}">${read ? '已读' : '未读'}</span>` : '';
    return `
      <div class="msg ${esc(m.role)}${mine ? ' mine' : ''}">
        ${avatar(who, color, 'sm')}
        <div>
          <div class="bubble">
            <div class="role">${esc(who)}</div>
            ${m.text ? `<div class="pre">${esc(m.text)}</div>` : ''}
            ${atts}
            ${citations ? `<div class="citations">${citations}</div>` : ''}
            ${tool}
          </div>
          <div class="meta">${esc(timeShort(m.at))}${isAgent ? ' · 人工' : ''}${m.role === 'bot' ? ' · AI' : ''}${receipt ? ' · ' + receipt : ''}</div>
        </div>
      </div>`;
  }

  function renderStreaming(id, text, opts = {}) {
    return `
      <div class="msg bot" data-stream="${esc(id)}">
        ${avatar(opts.botName || '助手', '#2f6fed', 'sm')}
        <div>
          <div class="bubble">
            <div class="role">${esc(opts.botName || '助手')}</div>
            <div class="pre stream-text">${esc(text)}</div>
          </div>
          <div class="meta"><span class="orbs sm"><i></i><i></i><i></i></span> 正在输入…</div>
        </div>
      </div>`;
  }

  const starIcon = '<svg class="mini-star" viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.8l2.55 5.17 5.7.83-4.12 4.02.97 5.68L12 16.83 6.9 19.5l.97-5.68L3.75 9.8l5.7-.83z"/></svg>';
  const orbs = '<span class="orbs sm"><i></i><i></i><i></i></span>';

  function busy(btn, active, label = '处理中') {
    if (!btn) return;
    if (active) {
      if (!btn.dataset.plain) btn.dataset.plain = btn.innerHTML;
      btn.disabled = true;
      btn.innerHTML = `${orbs} ${esc(label)}`;
    } else if (btn.dataset.plain) {
      btn.innerHTML = btn.dataset.plain;
      delete btn.dataset.plain;
      btn.disabled = false;
    }
  }

  function loadingBlock(label = '加载中…') {
    return `<div class="loading-block"><span class="orbs"><i></i><i></i><i></i></span><span>${esc(label)}</span><div class="skeleton"><i></i><i></i><i></i></div></div>`;
  }

  function initMagnetic() {
    if (!window.matchMedia('(hover: hover)').matches) return;
    const SEL = '.btn.primary, .btn.brand';
    document.addEventListener('pointermove', (e) => {
      const el = e.target.closest(SEL);
      if (!el || el.disabled) return;
      const r = el.getBoundingClientRect();
      const dx = Math.max(-4, Math.min(4, (e.clientX - (r.left + r.width / 2)) * .18));
      const dy = Math.max(-4, Math.min(4, (e.clientY - (r.top + r.height / 2)) * .18));
      el.style.setProperty('--mx', dx + 'px');
      el.style.setProperty('--my', dy + 'px');
    });
    document.addEventListener('pointerout', (e) => {
      const el = e.target.closest(SEL);
      if (el) { el.style.removeProperty('--mx'); el.style.removeProperty('--my'); }
    });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', initMagnetic);
  else initMagnetic();

  function openModal(html, onClose) {
    const wrap = document.createElement('div');
    wrap.className = 'modal-back';
    wrap.innerHTML = `<div class="modal">${html}</div>`;
    const close = () => { wrap.remove(); if (onClose) onClose(); };
    wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
    wrap.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', close));
    document.body.appendChild(wrap);
    return { wrap, close };
  }

  const PASTE_IMG = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif' };
  const pad2 = (n) => String(n).padStart(2, '0');

  function pasteFiles(dt) {
    if (!dt) return [];
    const now = new Date();
    const stamp = `${pad2(now.getHours())}${pad2(now.getMinutes())}${pad2(now.getSeconds())}`;
    const out = [];
    const add = (raw) => {
      if (!raw || !String(raw.type || '').startsWith('image/')) return;
      const type = raw.type || 'image/png';
      const ext = PASTE_IMG[type] || 'png';
      const name = /\.(png|jpe?g|webp|gif)$/i.test(raw.name || '')
        ? raw.name
        : `截图-${stamp}-${out.length + 1}.${ext}`;
      out.push(new File([raw], name, { type, lastModified: Date.now() }));
    };
    for (const item of Array.from(dt.items || [])) {
      if (item.kind !== 'file' || !String(item.type || '').startsWith('image/')) continue;
      add(item.getAsFile ? item.getAsFile() : null);
    }
    if (!out.length) for (const f of Array.from(dt.files || [])) add(f);
    return out;
  }

  return {
    api, upload, fileSize, esc, toast, statusBadge, timeShort, timeFull, avatar, minuteLabel, renderTool, renderMessage, renderStreaming, openModal, starIcon, busy, loadingBlock, pasteFiles,
    STATUS,
  };
})();
