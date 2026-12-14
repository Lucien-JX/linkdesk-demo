(() => {
  const $ = (id) => document.getElementById(id);
  const U = window.UIDesk;
  const rawApi = U.api;
  U.api = (url, opts = {}) => {
    const p = rawApi(url, opts);
    p.catch((e) => {
      if (e && e.status === 401 && !location.pathname.startsWith('/login')) {
        U.toast('登录已失效，请重新登录', 'error');
        setTimeout(() => { location.href = '/login.html?role=agent'; }, 800);
      }
    });
    return p;
  };

  const PAGE_SIZE = 6;
  let me = null;
  let rows = [];
  let counts = { total: 0, 处理中: 0, 观察中: 0, 已恢复: 0, 已关闭: 0 };
  let page = 1;
  let loadSeq = 0;

  const levelClass = (level) => ({ P1: 'p0', P2: 'p1', P3: 'p2', P4: 'p3' }[level] || 'p3');
  const statusClass = (status) => ({ 处理中: 'warn', 观察中: 'p2', 已恢复: 'ok', 已关闭: '' }[status] || '');

  async function boot() {
    try {
      me = await U.api('/api/agent/me');
      $('topTenant').textContent = `${me.tenant.name} · 异常事件`;
      const nick = (me.profile && me.profile.nickname) || me.agent.name;
      $('topAgent').textContent = `${nick} · ${me.agent.team}`;
    } catch (e) {
      if (e.status === 401) { location.href = '/login.html?role=agent'; return; }
      U.toast(e.message, 'error');
      return;
    }
    bind();
    await load();
  }

  function bind() {
    $('newIncident').addEventListener('click', () => openForm(null, false));
    $('applyFilter').addEventListener('click', () => { page = 1; load(); });
    $('resetFilter').addEventListener('click', resetAndLoad);
    $('fKeyword').addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); page = 1; load(); }
    });
    ['fLevel', 'fStatus', 'fFrom', 'fTo'].forEach((id) => {
      $(id).addEventListener('change', () => { page = 1; load(); });
    });
    $('logoutBtn').addEventListener('click', async () => {
      await U.api('/api/logout', { method: 'POST', body: { role: 'agent' } }).catch(() => {});
      location.href = '/login.html?role=agent';
    });
  }

  function resetAndLoad() {
    $('fKeyword').value = '';
    $('fLevel').value = 'all';
    $('fStatus').value = 'all';
    $('fFrom').value = '';
    $('fTo').value = '';
    page = 1;
    load();
  }

  function query() {
    const q = new URLSearchParams();
    const keyword = $('fKeyword').value.trim();
    if (keyword) q.set('q', keyword);
    if ($('fLevel').value !== 'all') q.set('level', $('fLevel').value);
    if ($('fStatus').value !== 'all') q.set('status', $('fStatus').value);
    if ($('fFrom').value) q.set('from', $('fFrom').value);
    if ($('fTo').value) q.set('to', $('fTo').value);
    return q;
  }

  async function load() {
    const from = $('fFrom').value;
    const to = $('fTo').value;
    if (from && to && from > to) { U.toast('开始日期不能晚于结束日期', 'error'); return; }
    const seq = ++loadSeq;
    $('listMeta').textContent = '加载中…';
    try {
      const data = await U.api(`/api/agent/incidents?${query().toString()}`);
      if (seq !== loadSeq) return;
      rows = data.incidents || [];
      counts = data.counts || counts;
      renderCounts();
      renderList();
    } catch (e) {
      if (seq !== loadSeq) return;
      $('incList').innerHTML = `<div class="empty">加载失败：${U.esc(e.message)}</div>`;
      $('listMeta').textContent = '加载失败';
      U.toast(e.message, 'error');
    }
  }

  function renderCounts() {
    const chip = (label, n, cls) => `
      <div class="ops-count ${cls || ''}"><b>${Number(n) || 0}</b><span>${U.esc(label)}</span></div>`;
    $('counts').innerHTML = chip('全部事件', counts.total, 'all') +
      chip('处理中', counts.处理中, 'warn') +
      chip('观察中', counts.观察中, 'watch') +
      chip('已恢复', counts.已恢复, 'ok') +
      chip('已关闭', counts.已关闭, 'closed');
  }

  function renderList() {
    const total = rows.length;
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    page = Math.min(page, pages);
    const slice = rows.slice((page - 1) * PAGE_SIZE, page * PAGE_SIZE);
    $('listMeta').textContent = `${total} 条筛选结果 · 第 ${page} / ${pages} 页`;

    if (!slice.length) {
      $('incList').innerHTML = '<div class="empty">没有符合条件的异常事件</div>';
      $('pager').innerHTML = '';
      return;
    }

    const body = slice.map((x) => `
      <tr data-inc="${U.esc(x.id)}">
        <td class="ops-title-cell">
          <div class="strong">${U.esc(x.title)}</div>
          <div class="sub">${U.esc(x.category)} · ${U.esc(String(x.description || '').slice(0, 68))}${String(x.description || '').length > 68 ? '…' : ''}</div>
        </td>
        <td><span class="badge ${levelClass(x.level)}">${U.esc(x.level)}</span></td>
        <td><span class="badge">${U.esc(x.env)}</span></td>
        <td><span class="badge ${statusClass(x.status)}">${U.esc(x.status)}</span></td>
        <td><span class="strong">${U.esc(x.reporter || '—')}</span><div class="sub">处理人 ${U.esc(x.responder || '未指定')}</div></td>
        <td>${x.ticketKey ? `<span class="mono">${U.esc(x.ticketKey)}</span>` : '<span class="muted">—</span>'}</td>
        <td>${x.roomUrl ? '<span class="badge ok">已建群</span>' : '<span class="muted small">未建群</span>'}</td>
        <td>${U.esc(U.timeShort(x.updatedAt))}</td>
        <td class="cell-actions">
          <button class="btn xs" data-view="${U.esc(x.id)}">查看</button>
          <button class="btn xs" data-edit="${U.esc(x.id)}">编辑</button>
          ${x.roomUrl ? '' : `<button class="btn xs" data-group="${U.esc(x.id)}">拉群</button>`}
        </td>
      </tr>`).join('');

    $('incList').innerHTML = `
      <table class="ops-table">
        <thead><tr>
          <th>事件</th><th>级别</th><th>环境</th><th>状态</th><th>上报 / 处理</th>
          <th>关联工单</th><th>协作群</th><th>更新</th><th></th>
        </tr></thead>
        <tbody>${body}</tbody>
      </table>`;

    $('pager').innerHTML = `
      <button class="btn xs" data-page="${page - 1}" ${page <= 1 ? 'disabled' : ''}>上一页</button>
      <span class="muted small">第 ${page} / ${pages} 页</span>
      <button class="btn xs" data-page="${page + 1}" ${page >= pages ? 'disabled' : ''}>下一页</button>`;

    $('pager').querySelectorAll('[data-page]').forEach((b) => b.addEventListener('click', () => {
      page = Number(b.dataset.page);
      renderList();
    }));
    $('incList').querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => {
      const x = rows.find((r) => r.id === b.dataset.view);
      if (x) openForm(x, true);
    }));
    $('incList').querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => {
      const x = rows.find((r) => r.id === b.dataset.edit);
      if (x) openForm(x, false);
    }));
    $('incList').querySelectorAll('[data-group]').forEach((b) => b.addEventListener('click', () => createGroup(b.dataset.group, b)));
  }

  function field(label, control) {
    return `<label class="field"><span>${U.esc(label)}</span>${control}</label>`;
  }

  function select(id, value, options) {
    return `<select class="select" id="${id}">${options.map(([v, label]) => `<option value="${U.esc(v)}" ${v === value ? 'selected' : ''}>${U.esc(label)}</option>`).join('')}</select>`;
  }

  function openForm(x, readonly) {
    const title = x ? x.title : '';
    const body = readonly ? `
      <div class="ops-readonly">
        <div class="kv"><span class="k">标题</span><span class="v">${U.esc(x.title)}</span></div>
        <div class="kv"><span class="k">级别 / 环境</span><span class="v">${U.esc(x.level)} · ${U.esc(x.env)}</span></div>
        <div class="kv"><span class="k">状态</span><span class="v"><span class="badge ${statusClass(x.status)}">${U.esc(x.status)}</span></span></div>
        <div class="kv"><span class="k">分类</span><span class="v">${U.esc(x.category)}</span></div>
        <div class="kv"><span class="k">上报 / 处理</span><span class="v">${U.esc(x.reporter || '—')} / ${U.esc(x.responder || '未指定')}</span></div>
        <div class="kv"><span class="k">关联工单</span><span class="v mono">${U.esc(x.ticketKey || '—')}</span></div>
        <div class="ops-block"><div class="tiny muted">问题描述</div><div class="pre">${U.esc(x.description)}</div></div>
        <div class="ops-block"><div class="tiny muted">处理结果</div><div class="pre">${U.esc(x.result || '暂无处理结论')}</div></div>
        ${x.roomUrl ? `<div class="ops-block"><div class="tiny muted">临时协作群</div><div class="pre mono">${U.esc(x.roomName)}<br>${U.esc(x.roomUrl)}</div></div>` : ''}
      </div>` : `
      ${field('事件标题 *', `<input class="input" id="incTitle" maxlength="80" value="${U.esc(title)}" placeholder="例如：支付回调错误率短时升高" />`)}
      <div class="ops-form-2col">
        ${field('级别', select('incLevel', x ? x.level : 'P3', [['P1', 'P1 · 紧急'], ['P2', 'P2 · 高'], ['P3', 'P3 · 中'], ['P4', 'P4 · 低']]))}
        ${field('环境', select('incEnv', x ? x.env : '生产', [['生产', '生产'], ['预发', '预发'], ['测试', '测试']]))}
        ${field('状态', select('incStatus', x ? x.status : '处理中', [['处理中', '处理中'], ['观察中', '观察中'], ['已恢复', '已恢复'], ['已关闭', '已关闭']]))}
        ${field('分类', select('incCategory', x ? x.category : '人工上报', [['监控告警', '监控告警'], ['人工上报', '人工上报'], ['工单升级', '工单升级'], ['其他', '其他']]))}
        ${field('应急处理人', `<input class="input" id="incResponder" maxlength="30" value="${U.esc(x ? x.responder : '')}" placeholder="例如：林小满" />`)}
        ${field('关联工单', `<input class="input" id="incTicket" maxlength="30" value="${U.esc(x ? x.ticketKey : '')}" placeholder="例如：T-1042" />`)}
      </div>
      ${field('问题描述 *', `<textarea class="textarea" id="incDesc" style="min-height:100px" maxlength="2000" placeholder="现象、影响范围、开始时间">${U.esc(x ? x.description : '')}</textarea>`)}
      ${field('处理结果', `<textarea class="textarea" id="incResult" style="min-height:76px" maxlength="1000" placeholder="当前结论、下一步计划">${U.esc(x ? x.result : '')}</textarea>`)}`;

    const modal = U.openModal(`
      <div class="modal-head"><h3>${readonly ? '异常事件详情' : x ? '编辑异常事件' : '新增异常事件'}</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">${body}</div>
      <div class="modal-foot equal">
        <button class="btn" data-close>${readonly ? '关闭' : '取消'}</button>
        ${readonly ? '' : '<button class="btn primary" id="incSave">保存事件</button>'}
      </div>
    `);

    if (readonly) return;
    const save = modal.wrap.querySelector('#incSave');
    save.addEventListener('click', async () => {
      const payload = {
        title: modal.wrap.querySelector('#incTitle').value,
        level: modal.wrap.querySelector('#incLevel').value,
        env: modal.wrap.querySelector('#incEnv').value,
        status: modal.wrap.querySelector('#incStatus').value,
        category: modal.wrap.querySelector('#incCategory').value,
        responder: modal.wrap.querySelector('#incResponder').value,
        ticketKey: modal.wrap.querySelector('#incTicket').value,
        description: modal.wrap.querySelector('#incDesc').value,
        result: modal.wrap.querySelector('#incResult').value,
      };
      if (!payload.title.trim()) return U.toast('请填写事件标题', 'error');
      if (!payload.description.trim()) return U.toast('请填写问题描述', 'error');
      U.busy(save, true, '保存中');
      try {
        if (x) await U.api(`/api/agent/incidents/${encodeURIComponent(x.id)}`, { method: 'PUT', body: payload });
        else await U.api('/api/agent/incidents', { method: 'POST', body: payload });
        modal.close();
        U.toast(x ? '事件已更新' : '事件已创建', 'ok');
        await load();
      } catch (e) {
        U.busy(save, false);
        U.toast(e.message, 'error');
      }
    });
  }

  async function createGroup(id, btn) {
    const x = rows.find((r) => r.id === id);
    if (!x || (btn && btn.disabled)) return;
    if (btn) { btn.disabled = true; U.busy(btn, true, '创建中'); }
    try {
      const r = await U.api(`/api/agent/incidents/${encodeURIComponent(id)}/group`, { method: 'POST' });
      await load();
      U.openModal(`
        <div class="modal-head"><h3>临时协作群已创建（演示）</h3><button class="close-x" data-close>×</button></div>
        <div class="modal-body">
          <p class="hint" style="margin:0 0 14px">这里只生成本地演示群信息，不会调用任何真实群机器人，也不会发送任何外部请求。</p>
          <div class="kv"><span class="k">群名称</span><span class="v">${U.esc(r.room.name)}</span></div>
          <div class="kv"><span class="k">所属租户</span><span class="v">${U.esc(r.room.tenant)}</span></div>
          <div class="kv"><span class="k">群链接</span><span class="v mono tiny">${U.esc(r.room.url)}</span></div>
        </div>
        <div class="modal-foot equal"><button class="btn primary" data-close>知道了</button></div>
      `);
      U.toast('演示群已创建', 'ok');
    } catch (e) {
      U.toast(e.message, 'error');
      if (btn && btn.isConnected) { U.busy(btn, false); btn.disabled = false; }
    }
  }

  boot();
})();
