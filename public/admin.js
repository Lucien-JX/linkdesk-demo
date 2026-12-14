(() => {
  const $ = (id) => document.getElementById(id);
  const U = window.UIDesk;
  const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

  const MONTHS = Array.from({ length: 12 }, (_, i) => `${i + 1} 月`);
  let tenants = [];
  let tenantId = 'all';
  let adminScope = 'platform';
  let section = 'overview';
  let dutyTab = 'weekly';
  let analyticsDays = 14;
  let userTab = 'basic';
  let wbTab = 'external';
  let notifyTab = 'support';
  let knowledgeTab = 'docs';
  let systemTab = 'openapi';
  let datahubDays = 30;
  let datahubTab = 'orders';
  let orderTab = 'core';
  let smartTab = 'cutout';
  let monitorTab = 'supporters';
  let detailFilter = { q: '', status: 'all', tag: '' };
  let detailColumns = ['createdAt', 'tenantName', 'owner', 'description', 'score', 'status', 'channel', 'department', 'tags', 'rounds', 'responseSec', 'resolveSec'];

  // 侧栏只保留 7 个入口，原来的 18 个功能页合并为页内标签（不删功能）
  const NAV_GROUPS = [
    { key: 'overview', label: '概览', views: [{ key: 'overview', label: '概览' }] },
    { key: 'conversations', label: '会话记录', views: [{ key: 'conversations', label: '会话记录' }] },
    { key: 'data', label: '数据报表', views: [
      { key: 'datahub', label: '数据中心' },
      { key: 'analytics', label: '数据看板' },
      { key: 'tickets', label: '工单数据' },
      { key: 'releases', label: '发布数据' },
    ] },
    { key: 'service', label: '客服团队', views: [
      { key: 'agents', label: '客服管理' },
      { key: 'members', label: '成员与权限' },
      { key: 'groups', label: '角色分组' },
      { key: 'supporter', label: '支持者状态' },
    ] },
    { key: 'duty', label: '值班与派单', views: [
      { key: 'duty', label: '值班排班' },
      { key: 'dispatch', label: '派单策略' },
    ] },
    { key: 'kb', label: '知识中心', views: [
      { key: 'docs', label: '知识库' },
      { key: 'knowledge', label: '知识运营' },
    ] },
    { key: 'config', label: '租户配置', views: [
      { key: 'settings', label: '租户设置' },
      { key: 'userconfig', label: '用户端配置' },
      { key: 'workbenchcfg', label: '工作台配置' },
      { key: 'notify', label: '通知设置' },
      { key: 'system', label: '系统设置' },
    ] },
  ];
  const GROUP_OF = {};
  const DEFAULT_VIEW = {};
  for (const g of NAV_GROUPS) {
    DEFAULT_VIEW[g.key] = g.views[0].key;
    for (const v of g.views) GROUP_OF[v.key] = g.key;
  }

  function isGlobalSection(sec) {
    return sec === 'overview' || sec === 'conversations' || sec === 'analytics' || sec === 'datahub';
  }

  // 会话失效后回登录页：租户管理员要落到「租户管理员」标签（用成员 PIN），否则默认展示平台 PIN 输入框会让人以为密码错了
  function loginHref() {
    return '/login.html?role=' + (adminScope === 'tenant' ? 'tenantAdmin' : 'admin');
  }

  const apiCache = new Map();
  const inflight = new Map();
  let cacheGen = 0;
  const rawApi = U.api;
  U.api = (url, opts = {}) => {
    const p = rawApi(url, opts);
    if ((opts.method || 'GET').toUpperCase() !== 'GET') p.then(() => { apiCache.clear(); inflight.clear(); cacheGen++; }, () => {});
    // 会话失效（换设备/过期/被清理）时直接回登录页，不再显示 “加载失败：unauthorized”
    p.catch((e) => { if (e && e.status === 401) location.href = loginHref(); });
    return p;
  };
  function getCached(url, ttl = 30000) {
    const hit = apiCache.get(url);
    if (hit && Date.now() - hit.t < ttl) return Promise.resolve(hit.data);
    if (inflight.has(url)) return inflight.get(url);
    const gen = cacheGen;
    const p = rawApi(url).then((data) => {
      if (gen === cacheGen) apiCache.set(url, { data, t: Date.now() });
      return data;
    }).finally(() => { inflight.delete(url); });
    p.catch((e) => { if (e && e.status === 401) location.href = loginHref(); });
    inflight.set(url, p);
    return p;
  }

  function effectiveTenant() {
    return tenantId === 'all' ? (tenants[0] ? tenants[0].id : '') : tenantId;
  }

  function prefetch() {
    if (!tenants.length) return;
    const te = effectiveTenant();
    const urls = [];
    if (te && te !== 'all') {
      urls.push(
        `/api/admin/tickets?tenant=${encodeURIComponent(te)}`,
        `/api/admin/duty?tenant=${encodeURIComponent(te)}`,
        `/api/admin/agents?tenant=${encodeURIComponent(te)}`,
        `/api/admin/docs?tenant=${encodeURIComponent(te)}`,
        `/api/admin/releases?tenant=${encodeURIComponent(te)}`,
        `/api/admin/settings?tenant=${encodeURIComponent(te)}`,
        `/api/admin/conversations?tenant=${encodeURIComponent(te)}`,
        `/api/admin/overview?tenant=${encodeURIComponent(te)}`,
      );
    }
    urls.push('/api/admin/conversations?tenant=all', '/api/admin/overview?tenant=all');
    const queue = urls.filter((u) => !apiCache.has(u));
    let active = 0;
    const pump = () => {
      while (active < 3 && queue.length) {
        const u = queue.shift();
        active++;
        getCached(u).catch(() => {}).finally(() => { active--; pump(); });
      }
    };
    pump();
  }

  async function boot() {
    try {
      const data = await U.api('/api/admin/tenants');
      tenants = data.tenants || [];
      adminScope = data.scope === 'tenant' ? 'tenant' : 'platform';
      if (adminScope === 'tenant' && data.tenantId) tenantId = data.tenantId;
    } catch (e) {
      if (e.status === 401) { location.href = loginHref(); return; }
      U.toast(e.message, 'error');
      return;
    }
    renderTenantSelect();
    bindChrome();
    render();
    setTimeout(prefetch, 250);
  }

  function renderTenantSelect() {
    const pill = $('adminRolePill');
    if (pill) pill.textContent = adminScope === 'tenant' ? '租户管理员' : '管理员';
    if (adminScope === 'tenant') {
      const t = tenants[0];
      $('tenantSelect').innerHTML = `<option value="${U.esc(t ? t.id : '')}">${U.esc(t ? t.name : '')}</option>`;
      $('tenantSelect').value = tenantId;
      $('tenantSelect').disabled = true;
      return;
    }
    $('tenantSelect').innerHTML = `<option value="all">全部租户</option>` +
      tenants.map((t) => `<option value="${U.esc(t.id)}">${U.esc(t.name)}</option>`).join('');
    $('tenantSelect').value = tenantId;
  }

  function syncNav() {
    const group = GROUP_OF[section] || 'overview';
    document.querySelectorAll('.nav-item').forEach((x) => x.classList.toggle('active', x.dataset.section === group));
    const g = NAV_GROUPS.find((x) => x.key === group);
    const bar = $('subnav');
    if (!g || g.views.length < 2) { bar.hidden = true; bar.innerHTML = ''; return; }
    bar.hidden = false;
    bar.innerHTML = g.views.map((v) => `<button class="subtab${v.key === section ? ' active' : ''}" data-subtab="${v.key}">${U.esc(v.label)}</button>`).join('');
    bar.querySelectorAll('[data-subtab]').forEach((b) => b.addEventListener('click', () => goto(b.dataset.subtab)));
  }

  function goto(view) {
    section = GROUP_OF[view] ? view : 'overview';
    syncNav();
    if (!isGlobalSection(section) && tenantId === 'all') {
      tenantId = tenants[0] ? tenants[0].id : 'all';
      renderTenantSelect();
    }
    render();
  }

  function bindChrome() {
    const agentLink = $('agentLink');
    if (agentLink && adminScope === 'platform') {
      // 平台后台没有客服身份，进工作台前先按当前租户签发一份「巡视」会话（租户管理员沿用已有客服会话，不拦截）
      agentLink.title = '进入客服工作台（以平台管理员巡视身份）';
      agentLink.addEventListener('click', async (e) => {
        e.preventDefault();
        const tid = tenantId !== 'all' ? tenantId : (tenants[0] && tenants[0].id);
        if (!tid) { U.toast('请先选择一个租户', 'error'); return; }
        try {
          await U.api('/api/agent/enter', { method: 'POST', body: { tenantId: tid } });
          location.href = '/agent.html';
        } catch (err) { U.toast(err.message, 'error'); }
      });
    }
    $('tenantSelect').addEventListener('change', (e) => {
      tenantId = e.target.value;
      detailFilter = { q: '', status: 'all', tag: '' };
      if (!isGlobalSection(section) && tenantId === 'all') {
        tenantId = tenants[0] ? tenants[0].id : 'all';
        renderTenantSelect();
      }
      render();
      setTimeout(prefetch, 150);
    });
    $('logoutBtn').addEventListener('click', async () => {
      await U.api('/api/logout', { method: 'POST', body: { role: 'admin' } }).catch(() => {});
      location.href = loginHref();
    });
    document.querySelectorAll('.nav-item').forEach((b) => b.addEventListener('click', () => {
      goto(DEFAULT_VIEW[b.dataset.section] || b.dataset.section);
    }));
  }

  function tenantQs() {
    return tenantId === 'all' ? 'all' : tenantId;
  }

  function tenantLabel() {
    if (tenantId === 'all') return '全部租户';
    const t = tenants.find((x) => x.id === tenantId);
    return t ? t.name : tenantId;
  }

  let renderBusy = false;
  let renderQueued = false;

  async function render() {
    if (renderBusy) { renderQueued = true; return; }
    renderBusy = true;
    try {
      do {
        renderQueued = false;
        await renderOnce();
      } while (renderQueued);
    } finally {
      renderBusy = false;
    }
  }

  async function renderOnce() {
    const c = $('content');
    syncNav();
    c.innerHTML = U.loadingBlock('加载中…');
    try {
      if (section === 'overview') await renderOverview();
      else if (section === 'conversations') await renderConversations();
      else if (section === 'analytics') await renderAnalytics();
      else if (section === 'datahub') await renderDatahub();
      else if (section === 'duty') await renderDuty();
      else if (section === 'dispatch') await renderDispatch();
      else if (section === 'agents') await renderAgents();
      else if (section === 'members') await renderMembers();
      else if (section === 'groups') await renderGroups();
      else if (section === 'supporter') await renderSupporter();
      else if (section === 'docs') await renderDocs();
      else if (section === 'knowledge') await renderKnowledge();
      else if (section === 'userconfig') await renderUserConfig();
      else if (section === 'workbenchcfg') await renderWorkbenchConfig();
      else if (section === 'notify') await renderNotify();
      else if (section === 'system') await renderSystem();
      else if (section === 'tickets') await renderTickets();
      else if (section === 'releases') await renderReleases();
      else if (section === 'settings') await renderSettings();
    } catch (e) {
      if (e && e.status === 401) { location.href = loginHref(); return; }
      c.innerHTML = `<div class="empty">加载失败：${U.esc(e.message)}</div>`;
    }
  }

  function pageHead(title, sub, extra = '') {
    return `<div style="display:flex;align-items:flex-start;justify-content:space-between;gap:12px">
      <div><h1>${U.esc(title)}</h1><div class="page-sub">${U.esc(sub)}</div></div>
      <div>${extra}</div>
    </div>`;
  }

  async function renderOverview() {
    const data = await getCached(`/api/admin/overview?tenant=${encodeURIComponent(tenantQs())}`);
    const m = data.metrics;
    const max = Math.max(1, ...data.series.map((s) => s.count));
    const bars = data.series.map((s) => `
      <div class="bar-col">
        <div class="bar-value">${s.count}</div>
        <div class="bar-wrap">
          <div class="bar" style="height:${Math.max(3, Math.round((s.count / max) * 100))}%"></div>
          <div class="bar handoff" style="height:${Math.max(2, Math.round((s.handoff / max) * 100))}%"></div>
        </div>
        <div class="bar-label">${U.esc(s.label)}</div>
      </div>`).join('');

    const recent = data.recent || [];
    const recentRows = recent.map((c) => `
      <tr>
        <td><span class="strong">${U.esc(c.visitorName)}</span><div class="sub">${U.esc(c.tenantName)}</div></td>
        <td>${U.statusBadge(c.status)}</td>
        <td>${U.esc(c.assignee ? c.assignee.name : '—')}</td>
        <td><span class="badge p${(c.priority || 'P3').slice(1)}">${U.esc(c.priority || 'P3')}</span></td>
        <td>${c.csat ? `${U.starIcon} ${c.csat.score}` : '—'}</td>
        <td>${U.esc(U.timeShort(c.updatedAt))}</td>
        <td class="cell-actions"><button class="btn xs" data-view="${U.esc(c.id)}">查看</button></td>
      </tr>`).join('') || '<tr><td colspan="7"><div class="empty">暂无会话</div></td></tr>';

    const agents = data.agents || [];
    const agentRows = agents.map((x) => `
      <tr>
        <td><span class="strong">${U.esc(x.agent.name)}</span><div class="sub">${U.esc(x.agent.team)}${tenantId === 'all' ? ' · ' + U.esc(x.tenantName) : ''}</div></td>
        <td>${x.agent.online ? '<span class="badge ok">在线</span>' : '<span class="badge">离线</span>'}</td>
        <td>${x.open}</td>
        <td>${x.closed}</td>
      </tr>`).join('') || '<tr><td colspan="4"><div class="empty">暂无客服</div></td></tr>';

    $('content').innerHTML = `
      ${pageHead('运营概览', `${tenantLabel()} · 近 7 天会话与人工转接情况`, `<span class="badge bot">演示数据</span>`)}
      <div class="metric-grid">
        <div class="metric"><div class="label">总会话</div><div class="value">${m.total}</div><div class="hint">累计会话数</div></div>
        <div class="metric"><div class="label">今日新增</div><div class="value">${m.today}</div><div class="hint">按上海时区统计</div></div>
        <div class="metric"><div class="label">进行中</div><div class="value">${m.open}</div><div class="hint">AI / 待接入 / 人工中</div></div>
        <div class="metric"><div class="label">转人工率</div><div class="value">${m.handoffRate}<small>%</small></div><div class="hint">${m.handoff} 次转人工</div></div>
        <div class="metric"><div class="label">解决率</div><div class="value">${m.resolutionRate}<small>%</small></div><div class="hint">${m.closed} 个已结束</div></div>
        <div class="metric"><div class="label">平均 CSAT</div><div class="value">${m.avgCsat || '—'}<small>${m.csatCount ? ` / 5 · ${m.csatCount} 份` : ''}</small></div><div class="hint">首次响应 ${U.minuteLabel(m.avgFirstResponseSec)}</div></div>
      </div>

      <div class="dash-2col">
        <div class="chart-card">
          <h3>近 7 天会话量</h3>
          <div class="sub">浅蓝为总会话，深蓝为其中转人工</div>
          <div class="bars">${bars}</div>
          <div class="legend"><span>总会话</span><span class="blue">转人工</span></div>
        </div>
        <div class="chart-card">
          <h3>客服负载</h3>
          <div class="sub">进行中会话数与已结束会话数</div>
          <table style="margin-top:6px">
            <thead><tr><th>客服</th><th>状态</th><th>进行中</th><th>已结束</th></tr></thead>
            <tbody>${agentRows}</tbody>
          </table>
        </div>
      </div>

      <div class="table-card">
        <div class="table-head"><h3>最近会话</h3><button class="btn sm" data-nav="conversations">查看全部</button></div>
        <table>
          <thead><tr><th>访客 / 租户</th><th>状态</th><th>客服</th><th>优先级</th><th>CSAT</th><th>更新时间</th><th></th></tr></thead>
          <tbody>${recentRows}</tbody>
        </table>
      </div>
    `;
    $('content').querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => safeRun(() => openTranscript(b.dataset.view))));
    $('content').querySelectorAll('[data-nav]').forEach((b) => b.addEventListener('click', () => goto(b.dataset.nav)));
  }

  async function renderConversations() {
    const data = await getCached(`/api/admin/conversations?tenant=${encodeURIComponent(tenantQs())}`);
    const list = data.conversations || [];
    const rows = list.map((c) => `
      <tr>
        <td><span class="strong">${U.esc(c.visitorName)}</span><div class="sub">${U.esc(c.tenantName)}</div></td>
        <td>${U.statusBadge(c.status)}</td>
        <td>${U.esc(c.assignee ? c.assignee.name : '—')}</td>
        <td><span class="badge p${(c.priority || 'P3').slice(1)}">${U.esc(c.priority || 'P3')}</span></td>
        <td>${c.messageCount}</td>
        <td>${c.handoffAt ? '<span class="badge warn">是</span>' : '<span class="badge">否</span>'}</td>
        <td>${c.csat ? `${U.starIcon} ${c.csat.score}` : '—'}</td>
        <td>${U.esc(U.timeShort(c.updatedAt))}</td>
        <td class="cell-actions"><button class="btn xs" data-view="${U.esc(c.id)}">记录</button></td>
      </tr>`).join('') || '<tr><td colspan="9"><div class="empty">暂无会话</div></td></tr>';

    $('content').innerHTML = `
      ${pageHead('会话记录', `${tenantLabel()} · 共 ${list.length} 个会话`)}
      <div class="table-card">
        <div class="table-head"><h3>全部会话</h3><span class="muted small">转人工、CSAT、优先级均可追溯</span></div>
        <table>
          <thead><tr><th>访客 / 租户</th><th>状态</th><th>客服</th><th>优先级</th><th>消息</th><th>转人工</th><th>CSAT</th><th>更新时间</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>`;
    $('content').querySelectorAll('[data-view]').forEach((b) => b.addEventListener('click', () => safeRun(() => openTranscript(b.dataset.view))));
  }

  async function openTranscript(id) {
    const data = await U.api(`/api/conversations/${encodeURIComponent(id)}`);
    const c = data.conversation;
    const s = data.summary;
    const msgs = c.messages.map((m) => U.renderMessage(m, { visitorName: c.visitorName, tenantId: c.tenantId, agentName: c.assignee ? c.assignee.name : '客服' })).join('');
    const modal = U.openModal(`
      <div class="modal-head"><h3>会话 · ${U.esc(c.visitorName)}</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">
        <div class="kv"><span class="k">租户</span><span class="v">${U.esc(s.tenantName)}</span></div>
        <div class="kv"><span class="k">状态</span><span class="v">${U.statusBadge(c.status)}</span></div>
        <div class="kv"><span class="k">客服</span><span class="v">${U.esc(c.assignee ? c.assignee.name : '—')}</span></div>
        <div class="kv"><span class="k">CSAT</span><span class="v">${c.csat ? U.starIcon + ' ' + c.csat.score + (c.csat.comment ? ' · ' + U.esc(c.csat.comment) : '') : '—'}</span></div>
        ${Array.isArray(c.meta && c.meta.fields) && c.meta.fields.length ? `<div class="kv"><span class="k">标签字段</span><span class="v">${c.meta.fields.map((f) => `${U.esc(f.name)}：${U.esc(f.value)}`).join(' · ')}</span></div>` : ''}
        <div style="margin-top:14px;border-top:1px solid var(--line);padding-top:12px;max-height:56vh;overflow-y:auto">${msgs}</div>
      </div>
      <div class="modal-foot"><button class="btn" data-close>关闭</button></div>
    `, undefined);
    return modal;
  }

  function downloadCsv(name, lines) {
    const blob = new Blob(['\ufeff' + lines.join('\n')], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function renderAnalytics() {
    const data = await getCached(`/api/admin/analytics?tenant=${encodeURIComponent(tenantQs())}&days=${analyticsDays}`);
    const m = data.metrics;
    const series = data.series || [];
    const max = Math.max(1, ...series.map((s) => s.total));
    const bars = series.map((s) => `
      <div class="bar-col">
        <div class="bar-value">${s.total}</div>
        <div class="bar-wrap">
          <div class="bar" style="height:${Math.max(3, Math.round((s.total / max) * 100))}%"></div>
          <div class="bar handoff" style="height:${Math.max(2, Math.round((s.handoff / max) * 100))}%"></div>
        </div>
        <div class="bar-label">${U.esc(s.label)}</div>
      </div>`).join('');

    const statusMix = data.statusMix || [];
    const mixMax = Math.max(1, ...statusMix.map((x) => x.count));
    const statusLabel = { BOT: 'AI 接待', QUEUED: '留言', ASSIGNED: '进行中', SUSPENDED: '已挂起', PENDING: '待确认', RESOLVED: '已解决', CLOSED: '已关闭' };
    const mixRows = statusMix.map((x) => `
      <div class="mix-row">
        <span class="mix-label">${statusLabel[x.status] || x.status}</span>
        <span class="mix-track"><i style="width:${Math.round((x.count / mixMax) * 100)}%"></i></span>
        <b>${x.count}</b>
      </div>`).join('');

    const tags = (data.topTags || []).map((x) => `<span class="tag">${U.esc(x.tag)} · ${x.count}</span>`).join('') || '<span class="muted small">本周期暂无标签</span>';

    const agentRows = (data.agents || []).map((x) => `
      <tr>
        <td><span class="strong">${U.esc(x.agent.name)}</span><div class="sub">${U.esc(x.agent.team)}${tenantId === 'all' ? ' · ' + U.esc(x.tenantName) : ''}</div></td>
        <td>${x.agent.online ? '<span class="badge ok">在线</span>' : '<span class="badge">离线</span>'}</td>
        <td>${x.open}</td>
        <td>${x.handled}</td>
        <td>${x.closed}</td>
        <td>${x.csatAvg ? `${U.starIcon} ${x.csatAvg}` : '—'}</td>
      </tr>`).join('') || '<tr><td colspan="6"><div class="empty">暂无客服数据</div></td></tr>';

    $('content').innerHTML = `
      ${pageHead('数据看板', `${tenantLabel()} · ${data.range.from} 至 ${data.range.to}，共 ${analyticsDays} 天`, `
        <div class="analytics-tools">
          <select class="select" id="analyticsDays">
            ${[7, 14, 30].map((d) => `<option value="${d}" ${d === analyticsDays ? 'selected' : ''}>近 ${d} 天</option>`).join('')}
          </select>
          <button class="btn sm" id="analyticsExport">导出 CSV</button>
        </div>`)}
      <div class="metric-grid eight">
        <div class="metric"><div class="label">周期会话</div><div class="value">${m.inRange}</div><div class="hint">当前筛选周期内创建</div></div>
        <div class="metric"><div class="label">今日新增</div><div class="value">${m.today}</div><div class="hint">按上海时区统计</div></div>
        <div class="metric"><div class="label">进行中</div><div class="value">${m.open}</div><div class="hint">AI / 待接入 / 人工中</div></div>
        <div class="metric"><div class="label">转人工率</div><div class="value">${m.handoffRate}<small>%</small></div><div class="hint">${m.handoff} 次转人工</div></div>
        <div class="metric"><div class="label">解决率</div><div class="value">${m.resolutionRate}<small>%</small></div><div class="hint">${m.closed} 个已结束</div></div>
        <div class="metric"><div class="label">30 分钟响应率</div><div class="value">${m.response30Rate}<small>%</small></div><div class="hint">平均首响 ${U.minuteLabel(m.avgFirstResponseSec)}</div></div>
        <div class="metric"><div class="label">4 小时解决率</div><div class="value">${m.resolution4hRate}<small>%</small></div><div class="hint">按转人工时间计算</div></div>
        <div class="metric"><div class="label">平均 CSAT</div><div class="value">${m.avgCsat || '—'}<small>${m.csatCount ? ` / 5 · ${m.csatCount} 份` : ''}</small></div><div class="hint">仅统计已评价会话</div></div>
      </div>
      <div class="dash-2col">
        <div class="chart-card">
          <h3>会话趋势</h3>
          <div class="sub">浅蓝为总会话，深蓝为其中转人工</div>
          <div class="bars">${bars}</div>
          <div class="legend"><span>总会话</span><span class="blue">转人工</span></div>
        </div>
        <div class="chart-card">
          <h3>当前周期状态构成</h3>
          <div class="mix-list">${mixRows}</div>
          <h3 style="margin-top:16px">高频标签</h3>
          <div class="tag-cloud">${tags}</div>
        </div>
      </div>
      <div class="table-card">
        <div class="table-head"><h3>客服负载</h3><span class="muted small">进行中为当前值，其余为本周期</span></div>
        <table><thead><tr><th>客服</th><th>状态</th><th>进行中</th><th>周期工单</th><th>已结束</th><th>CSAT</th></tr></thead><tbody>${agentRows}</tbody></table>
      </div>`;

    $('analyticsDays').addEventListener('change', (e) => {
      analyticsDays = Number(e.target.value) || 14;
      safeRun(renderAnalytics);
    });
    $('analyticsExport').addEventListener('click', () => {
      const lines = ['日期,总会话,转人工,已结束,平均CSAT,评价数'];
      for (const s of series) lines.push(`${s.key},${s.total},${s.handoff},${s.closed},${s.csatAvg || ''},${s.csatCount}`);
      const day = new Date().toISOString().slice(0, 10);
      downloadCsv(`linkdesk-${tenantId}-${day}.csv`, lines);
      U.toast('CSV 已生成', 'ok');
    });
  }

  async function renderDispatch() {
    if (tenantId === 'all') { tenantId = tenants[0].id; renderTenantSelect(); }
    const data = await getCached(`/api/admin/dispatch?tenant=${encodeURIComponent(tenantId)}`);
    const d = data.dispatch;
    const modes = [
      ['balanced', '平衡模式', '优先在线，并选择当前进行中会话最少的客服。'],
      ['roundRobin', '轮询模式', '按最近一次被派单时间轮换，避免同一人连续承接。'],
      ['fixedOrder', '固定顺序', '按客服列表顺序选择第一位在线客服。'],
    ];
    const modeCards = modes.map(([value, label, desc]) => `
      <label class="dispatch-mode ${d.mode === value ? 'active' : ''}">
        <input type="radio" name="dispatchMode" value="${value}" ${d.mode === value ? 'checked' : ''} />
        <div><b>${label}</b><span>${desc}</span></div>
      </label>`).join('');

    $('content').innerHTML = `
      ${pageHead('派单策略', `${tenantLabel()} · 自动值班派单的候选排序与规避规则`, `<span class="badge bot">保存后即时生效</span>`)}
      <div class="section-card" style="margin-bottom:14px">
        <h3>派单模式</h3>
        <p class="hint">只影响值班自动派单；提问表单的模块负责人直派优先级更高。</p>
        <div class="dispatch-modes" id="dispatchModes">${modeCards}</div>
      </div>
      <div class="section-card" style="margin-bottom:14px">
        <div class="settings-toggle-head">
          <div>
            <h3>智能过滤</h3>
            <p class="hint" style="margin-bottom:0">开启后仍要求客服在线；投诉/差评规避会把命中人员从候选里剔除，若全部被剔除则保留原候选，避免无人接单。</p>
          </div>
          <label class="online-toggle"><input type="checkbox" id="dSmart" ${d.smart ? 'checked' : ''} /> 开启</label>
        </div>
        <div class="form-grid policy-grid" style="margin-top:14px">
          <label class="field"><span>投诉规避（天）</span><input class="input" type="number" min="0" max="365" id="dComplaint" value="${d.avoidComplaintDays}" /></label>
          <label class="field"><span>差评规避（天）</span><input class="input" type="number" min="0" max="365" id="dBadDays" value="${d.avoidBadReviewDays}" /></label>
          <label class="field"><span>差评定义（≤ 星）</span><input class="input" type="number" min="1" max="5" id="dBadScore" value="${d.badReviewMaxScore}" /></label>
          <div class="field"><span>转派沿用规避</span>
            <label class="online-toggle" style="height:34px"><input type="checkbox" id="dTransfer" ${d.transferSmart ? 'checked' : ''} /> 演示配置</label>
          </div>
        </div>
        <p class="hint" style="margin:10px 0 0">投诉按会话标签“投诉”识别；差评按 CSAT 小于等于阈值识别。天数为 0 表示关闭对应规避。转派目前仍由客服手动选人，此开关只保存配置。</p>
      </div>
      <div class="section-card dispatch-summary">
        <div>
          <h3>当前策略</h3>
          <p class="hint" id="dispatchHint">—</p>
        </div>
        <button class="btn primary" id="saveDispatch">保存派单策略</button>
      </div>`;

    const sync = () => {
      const smart = $('dSmart').checked;
      ['dComplaint', 'dBadDays', 'dBadScore', 'dTransfer'].forEach((id) => { $(id).disabled = !smart; });
      const mode = $('content').querySelector('input[name="dispatchMode"]:checked');
      const modeLabel = modes.find((x) => x[0] === (mode ? mode.value : d.mode))?.[1] || '平衡模式';
      const av = [];
      if (smart && Number($('dComplaint').value) > 0) av.push(`规避近 ${Number($('dComplaint').value)} 天被投诉客服`);
      if (smart && Number($('dBadDays').value) > 0) av.push(`规避近 ${Number($('dBadDays').value)} 天 ${Number($('dBadScore').value)} 星及以下客服`);
      $('dispatchHint').textContent = `${modeLabel}${av.length ? '；' + av.join('；') : '；未启用规避'}`;
    };
    $('content').querySelectorAll('input[name="dispatchMode"]').forEach((r) => r.addEventListener('change', () => {
      $('dispatchModes').querySelectorAll('.dispatch-mode').forEach((x) => x.classList.toggle('active', x.querySelector('input').checked));
      sync();
    }));
    ['dSmart', 'dComplaint', 'dBadDays', 'dBadScore'].forEach((id) => $(id).addEventListener('input', sync));
    sync();

    $('saveDispatch').addEventListener('click', async () => {
      const mode = $('content').querySelector('input[name="dispatchMode"]:checked');
      const btn = $('saveDispatch');
      U.busy(btn, true, '保存中');
      try {
        await U.api('/api/admin/dispatch', { method: 'PUT', body: {
          tenantId,
          mode: mode ? mode.value : d.mode,
          smart: $('dSmart').checked,
          avoidComplaintDays: Number($('dComplaint').value),
          avoidBadReviewDays: Number($('dBadDays').value),
          badReviewMaxScore: Number($('dBadScore').value),
          transferSmart: $('dTransfer').checked,
        } });
        U.toast('派单策略已保存', 'ok');
        await renderDispatch();
      } catch (e) {
        U.busy(btn, false);
        U.toast(e.message, 'error');
      }
    });
  }

  async function renderDuty() {
    if (tenantId === 'all') { tenantId = tenants[0].id; renderTenantSelect(); }
    const data = await getCached(`/api/admin/duty?tenant=${encodeURIComponent(tenantId)}`);
    const rules = data.rules || [];
    const monthly = data.monthly || [];
    const fixedIds = (data.fixed && data.fixed.agentIds) || [];
    const domains = (data.handoffForm && data.handoffForm.domains) || [];
    const formOn = !!(data.handoffForm && data.handoffForm.enabled);
    const overrides = data.overrides || [];
    const agents = data.agents || [];
    const agentSelect = (selected = '') => `<select class="select">${agents.map((a) => `<option value="${U.esc(a.id)}" ${a.id === selected ? 'selected' : ''}>${U.esc(a.name)}</option>`).join('')}</select>`;
    const agentChecks = (selected = [], cls = '') => agents.map((a) => `<label class="tiny" style="display:inline-flex;align-items:center;gap:5px;margin-right:10px"><input type="checkbox" class="duty-agent ${cls}" value="${U.esc(a.id)}" ${selected.includes(a.id) ? 'checked' : ''} />${U.esc(a.name)}</label>`).join('');
    const agentName = (id) => {
      const a = agents.find((x) => x.id === id);
      return a ? a.name : '';
    };
    const pills = (ids) => (ids || []).map((id) => {
      const a = agents.find((x) => x.id === id);
      return a ? `<span class="mini">${U.esc(a.name)}</span>` : '';
    }).join('') || '<span class="muted tiny">未配置</span>';

    const ruleRows = rules.map((r) => `
      <div class="sched-row">
        <span class="day">${WEEKDAYS[r.weekday]}</span>
        <span class="win">${U.esc(r.start)} – ${U.esc(r.end)}</span>
        <span class="who">${pills(r.agentIds)}</span>
        <button class="del" data-del-rule="${U.esc(r.id)}">×</button>
      </div>`).join('') || '<div class="empty">暂无按星期规则</div>';

    const monthlyRows = monthly.map((m) => `
      <div class="sched-row">
        <span class="day">${m.month} 月</span>
        <span class="win">全月</span>
        <span class="who">${pills(m.agentIds)}</span>
        <button class="del" data-del-monthly="${U.esc(m.id)}">×</button>
      </div>`).join('') || '<div class="empty">暂无按月配置</div>';

    const moduleRows = domains.map((d) => `
      <div class="sched-row">
        <span class="day">${U.esc(d.label)}</span>
        <span class="win">直接派单</span>
        <span class="who"><span class="mini">${U.esc(agentName(d.agentId) || '负责人不存在')}</span></span>
        <button class="del" data-del-module="${U.esc(d.id)}">×</button>
      </div>`).join('') || '<div class="empty">暂无模块配置</div>';

    const overrideRows = overrides.map((o) => `
      <div class="override-row">
        <span class="date">${U.esc(o.date)}</span>
        <span class="win">${U.esc(o.start)} – ${U.esc(o.end)}</span>
        <span class="who">${pills(o.agentIds)}</span>
        <span class="note">${U.esc(o.note || '')}</span>
        <button class="del" data-del-ov="${U.esc(o.id)}">×</button>
      </div>`).join('') || '<div class="empty">暂无覆盖规则</div>';

    const current = data.current;
    const sourceName = { override: '单日覆盖', rule: '按星期', monthly: '按月', fixed: '固定值班' }[current.source] || '';
    const curText = current.covered
      ? `${sourceName ? `[${sourceName}] ` : ''}${current.window} · ${(current.agents || []).map((a) => a.name + (a.online ? '(在线)' : '(离线)')).join('、') || '无值班人'}`
      : `非值班时间${current.next ? ' · 下一次 ' + current.next : ''}`;

    const panel = (name, body) => `<div class="duty-tab-panel" data-duty-panel="${name}" ${dutyTab === name ? '' : 'style="display:none"'}>${body}</div>`;

    $('content').innerHTML = `
      ${pageHead('值班排班', `${tenantLabel()} · 按星期 / 按月 / 固定 / 模块，支持单日覆盖`)}
      <div class="section-card" style="margin-bottom:14px">
        <h3>当前值班状态</h3>
        <p class="hint">优先级：转人工表单模块直派 &gt; 单日覆盖 &gt; 按星期时段 &gt; 按月 &gt; 固定兜底；候选中选在线且进行中会话最少的人，无人在线则排队。</p>
        <span class="badge ${current.covered ? 'ok' : 'warn'}">${U.esc(curText)}</span>
      </div>
      <div class="duty-tabs" id="dutyTabs">
        ${[['weekly', '按星期'], ['monthly', '按月'], ['fixed', '固定'], ['module', '按模块'], ['override', '单日覆盖']].map(([k, label]) => `<button class="${dutyTab === k ? 'active' : ''}" data-duty-tab="${k}">${label}</button>`).join('')}
      </div>
      ${panel('weekly', `
        <div class="table-card">
          <div class="table-head"><h3>按星期（周一至周日 + 时段）</h3><span class="muted small">${rules.length} 条规则</span></div>
          <div class="section-card" style="margin:12px;box-shadow:none">
            <div class="form-grid" style="grid-template-columns:120px 110px 110px minmax(0,1fr)">
              <label class="field"><span>星期</span><select class="select" id="ruleWeekday">${WEEKDAYS.map((w, i) => `<option value="${i}">${w}</option>`).join('')}</select></label>
              <label class="field"><span>开始</span><input class="input" type="time" id="ruleStart" value="09:00" /></label>
              <label class="field"><span>结束</span><input class="input" type="time" id="ruleEnd" value="18:00" /></label>
              <div style="padding-bottom:2px"><div class="tiny muted" style="margin-bottom:6px">值班人</div>${agentChecks() || '<span class="muted tiny">先添加客服</span>'}</div>
            </div>
            <div class="form-actions"><button class="btn brand" id="addRule">添加规则</button></div>
          </div>
          <div class="sched-list">${ruleRows}</div>
        </div>`)}
      ${panel('monthly', `
        <div class="table-card">
          <div class="table-head"><h3>按月配置人</h3><span class="muted small">${monthly.length} 个月份</span></div>
          <div class="section-card" style="margin:12px;box-shadow:none">
            <div class="form-grid" style="grid-template-columns:140px minmax(0,1fr)">
              <label class="field"><span>月份</span><select class="select" id="monthlyMonth">${MONTHS.map((m, i) => `<option value="${i + 1}">${m}</option>`).join('')}</select></label>
              <div style="padding-bottom:2px"><div class="tiny muted" style="margin-bottom:6px">值班人（全月 24 小时）</div>${agentChecks() || '<span class="muted tiny">先添加客服</span>'}</div>
            </div>
            <div class="form-actions"><button class="btn brand" id="addMonthly">保存该月</button></div>
          </div>
          <div class="sched-list">${monthlyRows}</div>
        </div>`)}
      ${panel('fixed', `
        <div class="table-card">
          <div class="table-head"><h3>固定配置人</h3><span class="muted small">${fixedIds.length ? '已配置，作为兜底' : '未配置'}</span></div>
          <div class="section-card" style="margin:12px;box-shadow:none">
            <p class="hint">固定值班人全天候兜底：单日覆盖、按星期时段、按月都没有命中时生效。</p>
            <div style="margin:10px 0 6px">${agentChecks(fixedIds) || '<span class="muted tiny">先添加客服</span>'}</div>
            <div class="form-actions"><button class="btn brand" id="saveFixed">保存固定值班人</button></div>
          </div>
          <div class="sched-list"><div class="sched-row"><span class="day">固定</span><span class="win">全天</span><span class="who">${pills(fixedIds)}</span></div></div>
        </div>`)}
      ${panel('module', `
        <div class="table-card">
          <div class="table-head"><h3>按模块配置人</h3><span class="badge ${formOn ? 'ok' : 'warn'}">${formOn ? '转人工表单已开启' : '转人工表单未开启'}</span></div>
          <div class="section-card" style="margin:12px;box-shadow:none">
            <p class="hint">与“租户设置 → 提问表单设置”共用同一份模块表。访客在转人工表单里选择模块后，直接派给该模块负责人。</p>
            <div class="form-grid" style="grid-template-columns:minmax(0,1fr) 160px">
              <label class="field"><span>模块名</span><input class="input" id="moduleLabel" placeholder="例如：发布域" maxlength="30" /></label>
              <label class="field"><span>负责人</span>${agents.length ? agentSelect() : '<span class="muted tiny">先添加客服</span>'}</label>
            </div>
            <div class="form-actions">
              <button class="btn brand" id="addModule">添加模块</button>
              ${formOn ? '' : '<button class="btn sm ghost" id="goSettings">去租户设置开启表单</button>'}
            </div>
          </div>
          <div class="sched-list">${moduleRows}</div>
        </div>`)}
      ${panel('override', `
        <div class="table-card">
          <div class="table-head"><h3>单日覆盖</h3><span class="muted small">${overrides.length} 条 · 优先级最高</span></div>
          <div class="section-card" style="margin:12px;box-shadow:none">
            <div class="form-grid" style="grid-template-columns:1.2fr 100px 100px">
              <label class="field"><span>日期</span><input class="input" type="date" id="ovDate" /></label>
              <label class="field"><span>开始</span><input class="input" type="time" id="ovStart" value="09:00" /></label>
              <label class="field"><span>结束</span><input class="input" type="time" id="ovEnd" value="18:00" /></label>
            </div>
            <div style="margin:10px 0 6px">${agentChecks()}</div>
            <label class="field"><span>备注</span><input class="input" id="ovNote" placeholder="例如：双十一专项值班" /></label>
            <div class="form-actions"><button class="btn brand" id="addOverride">添加覆盖</button></div>
          </div>
          <div class="sched-list">${overrideRows}</div>
        </div>`)}`;

    const panelEl = (name) => $('content').querySelector(`[data-duty-panel="${name}"]`);
    const checkedIn = (name) => [...panelEl(name).querySelectorAll('.duty-agent:checked')].map((x) => x.value);

    $('dutyTabs').querySelectorAll('[data-duty-tab]').forEach((b) => b.addEventListener('click', () => {
      dutyTab = b.dataset.dutyTab;
      $('dutyTabs').querySelectorAll('[data-duty-tab]').forEach((x) => x.classList.toggle('active', x === b));
      $('content').querySelectorAll('[data-duty-panel]').forEach((p) => { p.style.display = p.dataset.dutyPanel === dutyTab ? '' : 'none'; });
    }));

    $('addRule').addEventListener('click', async () => {
      try {
        await U.api('/api/admin/duty/rule', { method: 'POST', body: {
          tenantId, weekday: Number($('ruleWeekday').value), start: $('ruleStart').value, end: $('ruleEnd').value, agentIds: checkedIn('weekly'),
        } });
        U.toast('排班规则已添加', 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    });
    $('addMonthly').addEventListener('click', async () => {
      try {
        await U.api('/api/admin/duty/monthly', { method: 'POST', body: {
          tenantId, month: Number($('monthlyMonth').value), agentIds: checkedIn('monthly'),
        } });
        U.toast('按月配置已保存', 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    });
    $('saveFixed').addEventListener('click', async () => {
      try {
        await U.api('/api/admin/duty/fixed', { method: 'PUT', body: { tenantId, agentIds: checkedIn('fixed') } });
        U.toast('固定值班人已保存', 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    });
    $('addModule').addEventListener('click', async () => {
      const label = $('moduleLabel').value.trim();
      if (!label) return U.toast('请填写模块名', 'error');
      const sel = panelEl('module').querySelector('select');
      if (!sel) return U.toast('请先添加客服', 'error');
      const agentId = sel.value;
      try {
        await U.api('/api/admin/duty/module', { method: 'POST', body: { tenantId, label, agentId } });
        U.toast(`模块「${label}」已添加`, 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    });
    if ($('goSettings')) $('goSettings').addEventListener('click', () => goto('settings'));
    $('addOverride').addEventListener('click', async () => {
      if (!$('ovDate').value) return U.toast('请选择日期', 'error');
      try {
        await U.api('/api/admin/duty/override', { method: 'POST', body: {
          tenantId, date: $('ovDate').value, start: $('ovStart').value, end: $('ovEnd').value, agentIds: checkedIn('override'), note: $('ovNote').value,
        } });
        U.toast('单日覆盖已添加', 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    });
    $('content').querySelectorAll('[data-del-rule]').forEach((b) => b.addEventListener('click', async () => {
      try {
        await U.api(`/api/admin/duty/rule/${encodeURIComponent(b.dataset.delRule)}`, { method: 'DELETE', body: { tenantId } });
        U.toast('规则已删除', 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    }));
    $('content').querySelectorAll('[data-del-monthly]').forEach((b) => b.addEventListener('click', async () => {
      try {
        await U.api(`/api/admin/duty/monthly/${encodeURIComponent(b.dataset.delMonthly)}`, { method: 'DELETE', body: { tenantId } });
        U.toast('按月配置已删除', 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    }));
    $('content').querySelectorAll('[data-del-module]').forEach((b) => b.addEventListener('click', async () => {
      try {
        await U.api(`/api/admin/duty/module/${encodeURIComponent(b.dataset.delModule)}`, { method: 'DELETE', body: { tenantId } });
        U.toast('模块已删除', 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    }));
    $('content').querySelectorAll('[data-del-ov]').forEach((b) => b.addEventListener('click', async () => {
      try {
        await U.api(`/api/admin/duty/override/${encodeURIComponent(b.dataset.delOv)}`, { method: 'DELETE', body: { tenantId } });
        U.toast('覆盖已删除', 'ok');
        renderDuty();
      } catch (e) { U.toast(e.message, 'error'); }
    }));
  }

  async function renderAgents() {
    if (tenantId === 'all') { tenantId = tenants[0].id; renderTenantSelect(); }
    const data = await getCached(`/api/admin/agents?tenant=${encodeURIComponent(tenantId)}`);
    const rows = (data.agents || []).map((a) => `
      <tr>
        <td><span class="strong">${U.esc(a.name)}</span><div class="sub">${U.esc(a.team)}</div></td>
        <td class="mono">${a.hasPin ? '<span class="muted">••••••</span>' : '<span class="muted">未设置</span>'}</td>
        <td>${a.role === 'tenantAdmin' ? '<span class="badge ok">租户管理员</span>' : '<span class="badge">客服成员</span>'}</td>
        <td>${a.online ? '<span class="badge ok">在线</span>' : '<span class="badge">离线</span>'}</td>
        <td class="cell-actions">
          <button class="btn xs" data-pin="${U.esc(a.id)}" data-name="${U.esc(a.name)}">改 PIN</button>
          <button class="btn xs" data-toggle="${U.esc(a.id)}" data-online="${a.online ? '0' : '1'}">${a.online ? '设为离线' : '设为在线'}</button>
          <button class="btn xs danger" data-del-agent="${U.esc(a.id)}">删除</button>
        </td>
      </tr>`).join('') || '<tr><td colspan="5"><div class="empty">暂无客服</div></td></tr>';

    $('content').innerHTML = `
      ${pageHead('客服管理', `${tenantLabel()} · 成员账号与在线状态（PIN 服务端只存哈希，后台不回显）`)}
      <div class="table-card" style="margin-bottom:14px">
        <div class="table-head"><h3>新增成员</h3></div>
        <div class="card-body">
          <div class="form-grid">
            <label class="field"><span>姓名</span><input class="input" id="agName" placeholder="例如：林小满" /></label>
            <label class="field"><span>团队</span><input class="input" id="agTeam" placeholder="例如：支付网关组" /></label>
            <label class="field"><span>登录 PIN</span><input class="input" id="agPin" placeholder="4–12 位非空白" /></label>
            <label class="field"><span>角色</span><select class="select" id="agRole"><option value="agent">客服成员</option><option value="tenantAdmin">租户管理员</option></select></label>
            <div class="form-actions" style="margin-top:0"><button class="btn brand" id="addAgent">添加</button></div>
          </div>
          <div class="muted small" style="margin-top:8px">PIN 仅用于本演示。真实部署请接入接入方自己的鉴权（手机号验证码 / 内网 SSO），见 README「鉴权与登录态」。</div>
        </div>
      </div>
      <div class="table-card">
        <div class="table-head"><h3>成员列表</h3><span class="muted small">${(data.agents || []).length} 人</span></div>
        <table><thead><tr><th>成员</th><th>登录 PIN</th><th>角色</th><th>状态</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      </div>`;

    $('addAgent').addEventListener('click', async () => {
      try {
        await U.api('/api/admin/agents', { method: 'POST', body: {
          tenantId, name: $('agName').value, team: $('agTeam').value, pin: $('agPin').value, role: $('agRole').value,
        } });
        U.toast('成员已添加', 'ok');
        renderAgents();
      } catch (e) { U.toast(e.message, 'error'); }
    });
    $('content').querySelectorAll('[data-toggle]').forEach((b) => b.addEventListener('click', async () => {
      try {
        await U.api(`/api/admin/agents/${encodeURIComponent(b.dataset.toggle)}`, { method: 'PUT', body: { tenantId, online: b.dataset.online === '1' } });
        renderAgents();
      } catch (e) { U.toast(e.message, 'error'); }
    }));
    $('content').querySelectorAll('[data-pin]').forEach((b) => b.addEventListener('click', () => {
      const agentId = b.dataset.pin;
      const modal = U.openModal(`
        <div class="modal-head"><h3>修改 ${U.esc(b.dataset.name)} 的登录 PIN</h3><button class="close-x" data-close>×</button></div>
        <div class="modal-body">
          <label class="field"><span>新 PIN</span><input class="input" id="agPinNew" placeholder="4–12 位非空白" /></label>
          <p class="muted small" style="margin:10px 0 0">服务端只保存哈希，无法回显原值。保存后该成员已登录的客服台与后台会话会立即失效，需要用新 PIN 重新登录。</p>
        </div>
        <div class="modal-foot"><button class="btn" data-close>取消</button><button class="btn primary" id="agPinSave">保存</button></div>
      `);
      modal.wrap.querySelector('#agPinSave').addEventListener('click', async () => {
        try {
          const r = await U.api(`/api/admin/agents/${encodeURIComponent(agentId)}`, { method: 'PUT', body: { tenantId, pin: modal.wrap.querySelector('#agPinNew').value } });
          modal.close();
          U.toast(r.pinChanged ? 'PIN 已更新，该成员旧会话已失效' : 'PIN 未变化', 'ok');
          renderAgents();
        } catch (e) { U.toast(e.message, 'error'); }
      });
    }));
    $('content').querySelectorAll('[data-del-agent]').forEach((b) => b.addEventListener('click', async () => {
      if (!confirm('确定删除该客服？')) return;
      try {
        await U.api(`/api/admin/agents/${encodeURIComponent(b.dataset.delAgent)}`, { method: 'DELETE', body: { tenantId } });
        U.toast('客服已删除', 'ok');
        renderAgents();
      } catch (e) { U.toast(e.message, 'error'); }
    }));
  }

  async function renderMembers() {
    if (tenantId === 'all') { tenantId = tenants[0].id; renderTenantSelect(); }
    const data = await getCached(`/api/admin/agents?tenant=${encodeURIComponent(tenantId)}`);
    const agents = data.agents || [];
    const rows = agents.map((a) => `
      <tr>
        <td><span class="strong">${U.esc(a.name)}</span><div class="sub">${U.esc(a.team)}</div></td>
        <td class="mono">${a.hasPin ? '<span class="muted">••••••</span>' : '<span class="muted">未设置</span>'}</td>
        <td>${a.role === 'tenantAdmin' ? '<span class="badge ok">租户管理员</span>' : '<span class="badge">客服成员</span>'}</td>
        <td>${a.online ? '<span class="badge ok">在线</span>' : '<span class="badge">离线</span>'}</td>
        <td class="cell-actions">
          <button class="btn xs" data-set-role="${U.esc(a.id)}" data-role="${a.role === 'tenantAdmin' ? 'agent' : 'tenantAdmin'}">${a.role === 'tenantAdmin' ? '设为客服成员' : '设为租户管理员'}</button>
        </td>
      </tr>`).join('') || '<tr><td colspan="5"><div class="empty">暂无成员</div></td></tr>';

    $('content').innerHTML = `
      ${pageHead('成员与权限', `${tenantLabel()} · 谁可以进入后台、谁只能使用工作台`)}
      <div class="table-card" style="margin-bottom:14px">
        <div class="card-body">
          <div class="kv"><span class="k">租户管理员</span><span class="v">可登录本租户后台，使用全部模块（含租户配置 → 系统设置），并可调整其他成员的角色。</span></div>
          <div class="kv"><span class="k">客服成员</span><span class="v">只能进入客服工作台，仅能看到本租户的会话与会话内工单。</span></div>
          <div class="kv"><span class="k">约束</span><span class="v">每个租户至少保留一名租户管理员；平台管理员不受租户限制。</span></div>
          <div class="kv"><span class="k">凭证</span><span class="v">登录 PIN 以 scrypt 哈希保存，接口与列表只显示掩码；重置 PIN 后该成员的旧登录态立即失效。</span></div>
        </div>
      </div>
      <div class="table-card">
        <div class="table-head"><h3>成员列表</h3><span class="muted small">${agents.length} 人</span></div>
        <table><thead><tr><th>成员</th><th>登录 PIN</th><th>角色</th><th>状态</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      </div>`;

    $('content').querySelectorAll('[data-set-role]').forEach((b) => b.addEventListener('click', async () => {
      const target = b.dataset.role === 'tenantAdmin' ? '租户管理员' : '客服成员';
      try {
        await U.api(`/api/admin/agents/${encodeURIComponent(b.dataset.setRole)}`, { method: 'PUT', body: { tenantId, role: b.dataset.role } });
        U.toast(`已设为${target}`, 'ok');
        renderMembers();
      } catch (e) { U.toast(e.message, 'error'); }
    }));
  }

  async function renderDocs() {
    if (tenantId === 'all') { tenantId = tenants[0].id; renderTenantSelect(); }
    const data = await getCached(`/api/admin/docs?tenant=${encodeURIComponent(tenantId)}`);
    const rows = (data.docs || []).map((d) => `
      <tr>
        <td><span class="strong">${U.esc(d.title)}</span><div class="sub">${U.esc((d.keywords || []).join(' · '))}</div></td>
        <td style="max-width:520px"><span class="muted small">${U.esc(String(d.body).slice(0, 150))}…</span></td>
        <td class="cell-actions">
          <button class="btn xs" data-edit-doc="${U.esc(d.id)}">编辑</button>
          <button class="btn xs danger" data-del-doc="${U.esc(d.id)}">删除</button>
        </td>
      </tr>`).join('') || '<tr><td colspan="3"><div class="empty">暂无知识文档</div></td></tr>';

    $('content').innerHTML = `
      ${pageHead('知识库', `${tenantLabel()} · 助手回答时优先检索这里的内容`, `<button class="btn brand" id="addDoc">新增文档</button>`)}
      <div class="table-card">
        <div class="table-head"><h3>文档列表</h3><span class="muted small">${(data.docs || []).length} 篇</span></div>
        <table><thead><tr><th>标题 / 关键词</th><th>正文摘要</th><th></th></tr></thead><tbody>${rows}</tbody></table>
      </div>`;

    $('addDoc').addEventListener('click', () => openDocEditor(null, data.docs || []));
    $('content').querySelectorAll('[data-edit-doc]').forEach((b) => b.addEventListener('click', () => {
      const d = (data.docs || []).find((x) => x.id === b.dataset.editDoc);
      openDocEditor(d, data.docs || []);
    }));
    $('content').querySelectorAll('[data-del-doc]').forEach((b) => b.addEventListener('click', () => {
      confirmModal('删除这篇文档？', async () => {
        try {
          await U.api(`/api/admin/docs/${encodeURIComponent(b.dataset.delDoc)}`, { method: 'DELETE', body: { tenantId } });
          U.toast('文档已删除', 'ok');
          renderDocs();
        } catch (e) { U.toast(e.message, 'error'); }
      });
    }));
  }

  function openDocEditor(doc, all) {
    const modal = U.openModal(`
      <div class="modal-head"><h3>${doc ? '编辑文档' : '新增文档'}</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body">
        <label class="field"><span>标题</span><input class="input" id="docTitle" value="${U.esc(doc ? doc.title : '')}" /></label>
        <label class="field"><span>关键词（逗号分隔）</span><input class="input" id="docKeywords" value="${U.esc(doc ? (doc.keywords || []).join(',') : '')}" /></label>
        <label class="field"><span>正文</span><textarea class="textarea" id="docBody" style="min-height:220px">${U.esc(doc ? doc.body : '')}</textarea></label>
      </div>
      <div class="modal-foot"><button class="btn" data-close>取消</button><button class="btn primary" id="docSave">保存</button></div>
    `);
    modal.wrap.querySelector('#docSave').addEventListener('click', async () => {
      const body = { tenantId, title: modal.wrap.querySelector('#docTitle').value, keywords: modal.wrap.querySelector('#docKeywords').value, body: modal.wrap.querySelector('#docBody').value };
      try {
        if (doc) await U.api(`/api/admin/docs/${encodeURIComponent(doc.id)}`, { method: 'PUT', body });
        else await U.api('/api/admin/docs', { method: 'POST', body });
        modal.close();
        U.toast('文档已保存', 'ok');
        renderDocs();
      } catch (e) { U.toast(e.message, 'error'); }
    });
  }

  async function renderTickets() {
    if (tenantId === 'all') { tenantId = tenants[0].id; renderTenantSelect(); }
    const data = await getCached(`/api/admin/tickets?tenant=${encodeURIComponent(tenantId)}`);
    const rows = (data.tickets || []).map((t) => `
      <tr>
        <td class="mono">${U.esc(t.key)}</td>
        <td><span class="strong">${U.esc(t.title)}</span><div class="sub">${U.esc(t.desc || '')}</div></td>
        <td>${U.esc(t.type)}</td>
        <td><span class="badge ${/已解决|已通过/.test(t.status) ? 'ok' : /处理中|待执行/.test(t.status) ? 'warn' : ''}">${U.esc(t.status)}</span></td>
        <td>${U.esc(t.owner)}</td>
        <td><span class="badge p${(t.priority || 'P3').slice(1)}">${U.esc(t.priority || 'P3')}</span></td>
        <td>${U.esc(U.timeShort(t.updatedAt))}</td>
      </tr>`).join('') || '<tr><td colspan="7"><div class="empty">暂无工单</div></td></tr>';
    $('content').innerHTML = `
      ${pageHead('工单数据', `${tenantLabel()} · 助手与客服查询使用的数据源（演示种子）`)}
      <div class="table-card">
        <div class="table-head"><h3>工单列表</h3><span class="muted small">${(data.tickets || []).length} 条</span></div>
        <table><thead><tr><th>工单号</th><th>标题 / 描述</th><th>类型</th><th>状态</th><th>负责人</th><th>优先级</th><th>更新</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`;
  }

  async function renderReleases() {
    if (tenantId === 'all') { tenantId = tenants[0].id; renderTenantSelect(); }
    const data = await getCached(`/api/admin/releases?tenant=${encodeURIComponent(tenantId)}`);
    const rows = (data.releases || []).map((r) => `
      <tr>
        <td class="mono">${U.esc(r.id)}</td>
        <td><span class="strong">${U.esc(r.service)}</span><div class="sub">${U.esc(r.version)}</div></td>
        <td><span class="badge">${U.esc(r.env)}</span></td>
        <td><span class="rel-status ${U.esc(r.status)}">${U.esc(r.status)}</span></td>
        <td>${U.esc(r.owner)}</td>
        <td>${U.esc(U.timeShort(r.startedAt))}</td>
        <td>${r.finishedAt ? U.esc(U.timeShort(r.finishedAt)) : '—'}</td>
      </tr>`).join('') || '<tr><td colspan="7"><div class="empty">暂无发布记录</div></td></tr>';
    $('content').innerHTML = `
      ${pageHead('发布数据', `${tenantLabel()} · 助手与客服查询使用的数据源（演示种子）`)}
      <div class="table-card">
        <div class="table-head"><h3>发布记录</h3><span class="muted small">${(data.releases || []).length} 条</span></div>
        <table><thead><tr><th>ID</th><th>服务 / 版本</th><th>环境</th><th>状态</th><th>负责人</th><th>开始</th><th>完成</th></tr></thead><tbody>${rows}</tbody></table>
      </div>`;
  }

  async function renderSettings() {
    if (tenantId === 'all') { tenantId = tenants[0].id; renderTenantSelect(); }
    const data = await getCached(`/api/admin/settings?tenant=${encodeURIComponent(tenantId)}`);
    const s = data.settings;
    const agents = data.agents || [];
    const form = s.handoffForm || { enabled: false, schema: { title: '', description: '', fields: [] } };
    const schema = form.schema || { title: form.title || '', description: form.help || '', fields: [] };
    const jsonText = JSON.stringify(schema, null, 2);
    const a1 = agents[0] ? agents[0].id : 'a1';
    const a2 = agents[1] ? agents[1].id : a1;
    const exampleSchema = {
      title: '转人工前请补充信息',
      description: '请选择问题所属模块并补充信息，我们会直接派给对应负责人。',
      dispatchField: 'module',
      fields: [
        { name: 'module', label: '问题所属模块', type: 'select', required: true, placeholder: '请选择模块', options: [
          { label: '发布域', value: 'release', agentId: a1 },
          { label: '测试域', value: 'test', agentId: a2 },
        ] },
        { name: 'url', label: '相关链接', type: 'url', required: false, placeholder: 'https://…' },
        { name: 'desc', label: '问题描述', type: 'textarea', required: true, placeholder: '现象、影响范围与期望结果' },
      ],
    };
    const exampleText = JSON.stringify(exampleSchema, null, 2);

    $('content').innerHTML = `
      ${pageHead('租户设置', `${tenantLabel()} · 欢迎语、推荐问题、自动转人工与提问表单`)}
      <div class="settings-grid">
        <div class="section-card">
          <h3>访客欢迎语</h3>
          <p class="hint">新会话的第一条消息，也作为访客页面的默认介绍。</p>
          <textarea class="textarea" id="setWelcome" style="min-height:100px">${U.esc(s.welcome)}</textarea>
        </div>
        <div class="section-card">
          <h3>推荐问题</h3>
          <p class="hint">每行一个，显示在输入框上方。最多 8 条。</p>
          <textarea class="textarea" id="setSuggested" style="min-height:110px">${U.esc((s.suggested || []).join('\n'))}</textarea>
        </div>
        <div class="section-card">
          <h3>自动转人工</h3>
          <p class="hint">连续多少次知识库未命中后，自动转人工。</p>
          <input class="input" id="setAuto" type="number" min="1" max="5" value="${U.esc(s.autoHandoff || 2)}" style="max-width:120px" />
        </div>
        <div class="section-card">
          <div class="form-actions" style="margin-top:0"><button class="btn primary" id="saveSettings">保存设置</button></div>
        </div>
        <div class="section-card" style="grid-column:1/-1">
          <div class="settings-toggle-head">
            <div>
              <h3>提问表单设置</h3>
              <p class="hint" style="margin-bottom:0">开启后，访客点击转人工会先弹出表单；选择模块后直接派给该模块负责人。默认关闭。</p>
            </div>
            <label class="online-toggle"><input type="checkbox" id="formEnabled" ${form.enabled ? 'checked' : ''} /> 开启</label>
          </div>
          <div class="json-form-grid">
            <div>
              <div class="tiny muted" style="margin:14px 0 6px">表单 JSON（支持 text / textarea / url / number / select）</div>
              <textarea class="textarea json-editor" id="formJson" spellcheck="false">${U.esc(jsonText)}</textarea>
            </div>
            <div>
              <div class="json-example-head"><span class="tiny muted">示例（可复制后修改）</span><button class="btn xs ghost" id="fillExample">填入示例</button></div>
              <pre class="json-example" id="formExample">${U.esc(exampleText)}</pre>
            </div>
          </div>
          <p class="hint" style="margin:12px 0 0">select 字段的 options 里配置 <span class="mono">agentId</span> 后，访客选中该项会直接派给该客服；<span class="mono">dispatchField</span> 指向负责派单的字段。</p>
          <div class="form-actions eq">
            <button class="btn sm" id="previewForm">预览表单</button>
            <button class="btn brand" id="saveForm">保存表单设置</button>
          </div>
        </div>
      </div>`;
    $('saveSettings').addEventListener('click', async () => {
      try {
        await U.api('/api/admin/settings', { method: 'PUT', body: {
          tenantId,
          welcome: $('setWelcome').value,
          suggested: $('setSuggested').value,
          autoHandoff: Number($('setAuto').value),
        } });
        U.toast('设置已保存', 'ok');
      } catch (e) { U.toast(e.message, 'error'); }
    });

    const parseSchema = () => {
      let obj;
      try { obj = JSON.parse($('formJson').value); } catch (e) { throw new Error('JSON 解析失败：' + e.message); }
      if (!obj || typeof obj !== 'object' || !Array.isArray(obj.fields)) throw new Error('JSON 需要包含 fields 数组');
      return obj;
    };
    const saveForm = async (enabled, toastText = '表单设置已保存') => {
      let parsed;
      try { parsed = parseSchema(); } catch (e) {
        if (enabled) {
          U.toast(e.message, 'error');
          throw e;
        }
        U.toast(`${e.message}，已沿用现有结构关闭表单`, 'error');
        parsed = form.schema || schema;
      }
      try {
        const r = await U.api('/api/admin/settings', { method: 'PUT', body: {
          tenantId,
          handoffForm: { enabled, schema: parsed },
        } });
        const saved = r.settings.handoffForm;
        $('formJson').value = JSON.stringify(saved.schema, null, 2);
        U.toast(toastText, 'ok');
      } catch (e) { U.toast(e.message, 'error'); throw e; }
    };
    $('formEnabled').addEventListener('change', (e) => {
      const want = e.target.checked;
      saveForm(want, want ? '提问表单已开启' : '提问表单已关闭').catch(() => { e.target.checked = !want; });
    });
    $('fillExample').addEventListener('click', () => {
      $('formJson').value = exampleText;
      U.toast('示例已填入，可修改后预览或保存', 'ok');
    });
    $('saveForm').addEventListener('click', () => saveForm($('formEnabled').checked).catch(() => {}));

    const previewField = (field, i) => {
      const star = field.required ? '<b style="color:var(--red);font-weight:700"> *</b>' : '';
      let control = '';
      if (field.type === 'textarea') {
        control = `<textarea class="textarea" placeholder="${U.esc(field.placeholder || '')}" style="min-height:76px"></textarea>`;
      } else if (field.type === 'select') {
        control = `<select class="select"><option value="">${U.esc(field.placeholder || '请选择…')}</option>${(field.options || []).map((o) => `<option>${U.esc(o.label)}</option>`).join('')}</select>`;
      } else {
        const type = field.type === 'url' ? 'url' : field.type === 'number' ? 'number' : 'text';
        control = `<input class="input" type="${type}" placeholder="${U.esc(field.placeholder || '')}" />`;
      }
      return `<label class="field" style="margin-bottom:13px"><span>${U.esc(field.label || field.name || ('字段 ' + (i + 1)))}${star}</span>${control}</label>`;
    };
    $('previewForm').addEventListener('click', () => {
      let parsed;
      try { parsed = parseSchema(); } catch (e) { U.toast(e.message, 'error'); return; }
      const fields = parsed.fields.filter((f) => f && f.label);
      U.openModal(`
        <div class="modal-head"><h3>${U.esc(parsed.title || '表单预览')}</h3><button class="close-x" data-close>×</button></div>
        <div class="modal-body">
          <p class="muted small" style="margin:0 0 14px">${U.esc(parsed.description || '')}</p>
          ${fields.length ? fields.map(previewField).join('') : '<div class="empty">表单暂无字段</div>'}
          <p class="muted tiny" style="margin:12px 0 0">以上为预览，不会提交数据。</p>
        </div>
        <div class="modal-foot equal"><button class="btn primary" data-close>关闭预览</button></div>
      `);
    });
  }

  function ensureTenant() {
    if (tenantId === 'all') {
      tenantId = tenants[0] ? tenants[0].id : 'all';
      renderTenantSelect();
    }
    return tenantId;
  }

  async function consoleData() {
    ensureTenant();
    return U.api(`/api/admin/console?tenant=${encodeURIComponent(tenantId)}`);
  }

  async function saveConsole(sectionName, value, okText = '配置已保存') {
    try {
      await U.api('/api/admin/console', { method: 'PUT', body: { tenantId, section: sectionName, value } });
      U.toast(okText, 'ok');
    } catch (e) {
      U.toast(e.message, 'error');
      throw e;
    }
  }

  function confirmModal(text, onOk) {
    const m = U.openModal(`
      <div class="modal-head"><h3>请确认</h3><button class="close-x" data-close>×</button></div>
      <div class="modal-body"><p class="small" style="margin:0">${U.esc(text)}</p></div>
      <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn danger" id="confirmGo">确认</button></div>
    `);
    m.wrap.querySelector('#confirmGo').addEventListener('click', () => { m.close(); onOk(); });
  }

  function tabStrip(tabs, active, keyAttr) {
    return `<div class="config-tabs">${tabs.map((t) => `<button class="config-tab ${t.key === active ? 'active' : ''}" ${keyAttr}="${t.key}">${U.esc(t.label)}</button>`).join('')}</div>`;
  }

  function safeRun(fn) {
    Promise.resolve().then(fn).catch((e) => U.toast((e && e.message) || '加载失败', 'error'));
  }

  function bindTabs(keyAttr, current, rerender) {
    document.querySelectorAll(`[${keyAttr}]`).forEach((b) => b.addEventListener('click', () => {
      safeRun(() => rerender(b.getAttribute(keyAttr)));
    }));
  }

  async function renderGroups() {
    ensureTenant();
    const d = await consoleData();
    const agents = d.agents || [];
    let groups = d.roleGroups || [];
    const agentName = (id) => (agents.find((a) => a.id === id) || {}).name || id;
    const modeLabel = { weekday: '星期值班', calendar: '日历值班', fixed: '固定值班', auto: '自动排班', custom: '自定义周期', group: '角色分组', interface: '接口人' };
    $('content').innerHTML = `
      ${pageHead('角色分组', `${U.esc(tenantLabel())} · 分组名称在当前租户内唯一，删除时会同步清理引用`, '<button class="btn primary" id="addGroup">新增分组</button>')}
      <div class="section-card">
        ${groups.length ? `<table class="table"><thead><tr><th>组名</th><th>值班人员</th><th>排班方式</th><th>编辑人</th><th>更新时间</th><th style="width:150px">操作</th></tr></thead><tbody>
          ${groups.map((g) => `<tr>
            <td><b>${U.esc(g.name)}</b><div class="mono tiny muted">${U.esc(g.id)}</div></td>
            <td>${g.agentIds.length ? g.agentIds.map((id) => `<span class="tag">${U.esc(agentName(id))}</span>`).join(' ') : '<span class="muted tiny">未配置</span>'}</td>
            <td>${U.esc(modeLabel[g.scheduleMode] || g.scheduleMode)}</td>
            <td>${U.esc(g.editor)}</td>
            <td class="muted tiny">${U.timeShort(g.updatedAt)}</td>
            <td class="row-actions"><button class="btn xs ghost" data-edit="${U.esc(g.id)}">编辑</button><button class="btn xs danger" data-del="${U.esc(g.id)}">删除</button></td>
          </tr>`).join('')}
        </tbody></table>` : '<div class="empty">还没有角色分组，先新增一个。</div>'}
      </div>`;
    const persist = async (next, okText) => {
      try {
        await saveConsole('roleGroups', next, okText);
        await renderGroups();
      } catch (e) { /* toast handled */ }
    };
    $('addGroup').addEventListener('click', () => openGroupEditor(null));
    document.querySelectorAll('[data-edit]').forEach((b) => b.addEventListener('click', () => openGroupEditor(groups.find((g) => g.id === b.getAttribute('data-edit')))));
    document.querySelectorAll('[data-del]').forEach((b) => b.addEventListener('click', () => {
      const g = groups.find((x) => x.id === b.getAttribute('data-del'));
      confirmModal(`删除角色分组「${g.name}」？已引用该分组的值班会改为未分组。`, async () => {
        try {
          const rules = (await U.api(`/api/admin/duty?tenant=${encodeURIComponent(tenantId)}`)).rules || [];
          const affected = rules.filter((r) => r.groupId === g.id).length;
          await persist(groups.filter((x) => x.id !== g.id), affected ? `已删除分组，${affected} 条排班已解除引用` : '分组已删除');
        } catch (e) { U.toast(e.message, 'error'); }
      });
    }));

    function openGroupEditor(group) {
      const isNew = !group;
      const m = U.openModal(`
        <div class="modal-head"><h3>${isNew ? '新增分组' : '编辑分组'}</h3><button class="close-x" data-close>×</button></div>
        <div class="modal-body">
          <label class="field"><span>组名<b class="require">*</b></span><input class="input" id="gName" maxlength="30" value="${U.esc(group ? group.name : '')}" placeholder="例如：发布值班组" /></label>
          <div class="field"><span>值班人员</span><div class="check-grid">${agents.map((a) => `<label class="check"><input type="checkbox" value="${U.esc(a.id)}" ${group && group.agentIds.includes(a.id) ? 'checked' : ''} /> ${U.esc(a.name)} <span class="muted tiny">${U.esc(a.team)}</span></label>`).join('')}</div></div>
          <label class="field"><span>排班方式</span><select class="select" id="gMode">${Object.entries(modeLabel).map(([k, v]) => `<option value="${k}" ${group && group.scheduleMode === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
        </div>
        <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="gSave">保存</button></div>
      `);
      m.wrap.querySelector('#gSave').addEventListener('click', async () => {
        const name = m.wrap.querySelector('#gName').value.trim();
        if (!name) return U.toast('组名必填', 'error');
        if (groups.some((x) => x.name === name && (!group || x.id !== group.id))) return U.toast('组名在当前租户内已存在', 'error');
        const agentIds = [...m.wrap.querySelectorAll('input[type=checkbox]:checked')].map((x) => x.value);
        if (!agentIds.length) return U.toast('至少选择一名值班人员', 'error');
        const next = isNew ? [...groups, {
          id: `rg_${Date.now()}`, name, agentIds, scheduleMode: m.wrap.querySelector('#gMode').value,
          editor: '管理员', updatedAt: new Date().toISOString(),
        }] : groups.map((x) => x.id === group.id ? { ...x, name, agentIds, scheduleMode: m.wrap.querySelector('#gMode').value, editor: '管理员', updatedAt: new Date().toISOString() } : x);
        await persist(next, isNew ? '分组已创建' : '分组已保存');
        m.close();
      });
    }
  }

  async function renderSupporter() {
    ensureTenant();
    const d = await consoleData();
    const agents = d.agents || [];
    let query = '';
    let filter = 'all';
    const labels = { online: '在线', break: '小休', offline: '离线' };
    const renderTable = () => {
      const rows = agents.filter((a) => (filter === 'all' || a.supportStatus === filter)
        && (!query || a.name.includes(query) || a.team.includes(query)));
      $('supporterRows').innerHTML = rows.length ? rows.map((a) => `<tr>
        <td><div style="display:flex;align-items:center;gap:8px"><span class="avatar" style="background:${U.esc(a.avatarColor)}">${U.esc(a.name.slice(0, 1))}</span><div><b>${U.esc(a.name)}</b><div class="mono tiny muted">${U.esc(a.id)}</div></div></div></td>
        <td>${U.esc(a.team || '')}</td>
        <td><span class="badge status-${U.esc(a.supportStatus)}"><span class="badge-dot"></span>${labels[a.supportStatus] || a.supportStatus}</span></td>
        <td><select class="select" style="max-width:130px" data-agent="${U.esc(a.id)}">${Object.entries(labels).map(([k, v]) => `<option value="${k}" ${a.supportStatus === k ? 'selected' : ''}>${v}</option>`).join('')}</select></td>
      </tr>`).join('') : '<tr><td colspan="4"><div class="empty">没有符合条件的支持者</div></td></tr>';
      $('supporterRows').querySelectorAll('select[data-agent]').forEach((sel) => sel.addEventListener('change', async () => {
        try {
          await U.api('/api/admin/supporter-status', { method: 'PUT', body: { tenantId, agentId: sel.getAttribute('data-agent'), status: sel.value } });
          const a = agents.find((x) => x.id === sel.getAttribute('data-agent'));
          if (a) a.supportStatus = sel.value;
          U.toast(`${a ? a.name : '支持者'} 已切换为${labels[sel.value]}`, 'ok');
          renderTable();
        } catch (e) { U.toast(e.message, 'error'); }
      }));
    };
    $('content').innerHTML = `
      ${pageHead('支持者状态', `${U.esc(tenantLabel())} · 小休状态不参与新会话派单`)}
      <div class="section-card">
        <div class="toolbar">
          <input class="input" id="supQ" placeholder="搜索姓名 / 团队" style="max-width:240px" />
          <select class="select" id="supFilter" style="max-width:140px"><option value="all">全部状态</option><option value="online">在线</option><option value="break">小休</option><option value="offline">离线</option></select>
          <button class="btn primary" id="supSearch">查询</button>
        </div>
        <table class="table"><thead><tr><th>支持者</th><th>团队</th><th>当前状态</th><th>切换状态</th></tr></thead><tbody id="supporterRows"></tbody></table>
      </div>`;
    renderTable();
    const search = () => { query = $('supQ').value.trim(); filter = $('supFilter').value; renderTable(); };
    $('supSearch').addEventListener('click', search);
    $('supQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
  }
  async function renderUserConfig() {
    ensureTenant();
    const d = await consoleData();
    let ut = d.userTerminal;
    const rating = d.rating;
    const tabs = [
      { key: 'basic', label: '基础设置' }, { key: 'mode', label: '使用模式' }, { key: 'form', label: '提问表单' },
      { key: 'nonservice', label: '非服务时间' }, { key: 'robot', label: '机器人' }, { key: 'rating', label: '评价卡片' },
      { key: 'announce', label: '自定义公告' }, { key: 'conversation', label: '会话功能' }, { key: 'buttons', label: '常驻按钮' },
    ];
    const head = pageHead('用户端配置', `${U.esc(tenantLabel())} · 访客侧的引导语、服务模式、机器人与评价卡片`);
    const body = `<div class="section-card config-shell">
      ${tabStrip(tabs, userTab, 'data-utab')}
      <div id="utPane" class="config-pane"></div>
    </div>`;
    $('content').innerHTML = head + body;
    bindTabs('data-utab', userTab, async (k) => { userTab = k; await renderUserConfig(); });
    const pane = $('utPane');

    const saveUt = async (value, okText = '已保存') => {
      try { await saveConsole('userTerminal', value, okText); return true; } catch (e) { return false; }
    };
    const reloadUt = async () => {
      const fresh = await consoleData();
      ut = fresh.userTerminal;
      return ut;
    };
    const featureOptions = ['问题咨询', '帮助文档', '产品反馈'];

    if (userTab === 'basic') {
      pane.innerHTML = `
        <div class="config-grid two">
          <div>
            <h3>基础设置</h3>
            <label class="field"><span>首页提问引导语</span><textarea class="textarea" id="utGuide" style="min-height:82px">${U.esc(ut.basic.guide)}</textarea></label>
            <div class="config-grid two compact">
              <label class="field"><span>气泡类型</span><select class="select" id="utBubble"><option value="round" ${ut.basic.bubbleType === 'round' ? 'selected' : ''}>圆球</option><option value="card" ${ut.basic.bubbleType === 'card' ? 'selected' : ''}>卡片</option></select></label>
              <label class="field"><span>主题色</span><input class="input" type="color" id="utColor" value="${U.esc(ut.basic.themeColor)}" style="height:36px;padding:3px" /></label>
            </div>
            <label class="field"><span>Logo 文字（最多 2 字）</span><input class="input" id="utLogo" maxlength="2" value="${U.esc(ut.basic.logoText)}" /></label>
            <div class="field"><span>功能选择</span><div class="check-grid">${featureOptions.map((f) => `<label class="check"><input type="checkbox" value="${U.esc(f)}" class="utFeat" ${ut.basic.features.includes(f) ? 'checked' : ''} /> ${f}</label>`).join('')}</div></div>
            <div class="config-grid two compact">
              <label class="field"><span>右侧距离</span><input class="input" type="number" min="0" max="200" id="utRight" value="${ut.basic.rightDistance}" /></label>
              <label class="field"><span>底部距离</span><input class="input" type="number" min="0" max="200" id="utBottom" value="${ut.basic.bottomDistance}" /></label>
            </div>
            <label class="field"><span>接入环境</span><select class="select" id="utEnv"><option value="test" ${ut.basic.embedEnv === 'test' ? 'selected' : ''}>测试环境</option><option value="prod" ${ut.basic.embedEnv === 'prod' ? 'selected' : ''}>生产环境</option></select></label>
            <div class="form-actions"><button class="btn primary" id="utSaveBasic">保存基础设置</button></div>
          </div>
          <div>
            <h3>实时预览</h3>
            <div class="bubble-stage"><div class="bubble-preview ${ut.basic.bubbleType}" id="bubblePreview" style="background:${U.esc(ut.basic.themeColor)}">${U.esc(ut.basic.logoText)}</div></div>
            <div class="preview-guide" id="previewGuide">${U.esc(ut.basic.guide)}</div>
            <div class="muted tiny" style="margin:10px 0 6px">接入代码（roomId 为占位符，放在 body 结束标签前）</div>
            <pre class="json-example" id="embedCode"></pre>
            <div class="form-actions"><button class="btn sm" id="copyEmbed">复制接入代码</button></div>
          </div>
        </div>`;
      const syncPreview = () => {
        const color = $('utColor').value;
        const logo = $('utLogo').value || 'L';
        const bubble = $('utBubble').value;
        $('bubblePreview').style.background = color;
        $('bubblePreview').textContent = logo;
        $('bubblePreview').className = `bubble-preview ${bubble}`;
        $('previewGuide').textContent = $('utGuide').value;
      };
      ['utColor', 'utLogo', 'utBubble', 'utGuide'].forEach((id) => $(id).addEventListener('input', syncPreview));
      const env = $('utEnv').value;
      const embed = `<script src="https://static.links.example.invalid/sdk.js"><\\/script>\n<script>LinkDesk.init({ roomId: "YOUR_ROOM_ID", env: "${env}" });<\\/script>`;
      $('embedCode').textContent = embed;
      $('utEnv').addEventListener('change', () => {
        $('embedCode').textContent = embed.replace(/env: "[^"]+"/, `env: "${$('utEnv').value}"`);
      });
      $('copyEmbed').addEventListener('click', async () => {
        try { await navigator.clipboard.writeText($('embedCode').textContent); U.toast('接入代码已复制', 'ok'); }
        catch (e) { U.toast('复制失败，请手动选择代码', 'error'); }
      });
      $('utSaveBasic').addEventListener('click', () => saveUt({ basic: {
        guide: $('utGuide').value, bubbleType: $('utBubble').value, themeColor: $('utColor').value,
        logoText: $('utLogo').value, features: [...document.querySelectorAll('.utFeat:checked')].map((x) => x.value),
        rightDistance: Number($('utRight').value), bottomDistance: Number($('utBottom').value), embedEnv: $('utEnv').value,
      } }, '基础设置已保存'));
    }

    if (userTab === 'mode') {
      pane.innerHTML = `
        <h3>使用模式</h3>
        <div class="config-grid two compact">
          <label class="field"><span>服务模式</span><select class="select" id="utMode">${[['search_first', '先搜索后人工'], ['manual', '纯人工'], ['search', '纯搜索']].map(([k, v]) => `<option value="${k}" ${ut.mode.serviceMode === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>
          <label class="field"><span>搜索能力</span><select class="select" id="utProvider"><option value="own" ${ut.mode.searchProvider === 'own' ? 'selected' : ''}>自研检索</option><option value="third" ${ut.mode.searchProvider === 'third' ? 'selected' : ''}>第三方搜索</option></select></label>
        </div>
        <label class="field"><span>知识库搜索范围</span><select class="select" id="utKb"><option value="all" ${ut.mode.kbScope === 'all' ? 'selected' : ''}>全部知识库</option><option value="space" ${ut.mode.kbScope === 'space' ? 'selected' : ''}>当前知识空间</option></select></label>
        <div class="check-grid" style="margin-bottom:14px">
          <label class="check"><input type="checkbox" id="utHot" ${ut.mode.hotRecommend ? 'checked' : ''} /> 热门推荐</label>
          <label class="check"><input type="checkbox" id="utAgentSearch" ${ut.mode.agentSearchRelated ? 'checked' : ''} /> 坐席助手搜索关联租户知识点</label>
          <label class="check"><input type="checkbox" id="utSessionSearch" ${ut.mode.sessionSearch ? 'checked' : ''} /> 支持会话搜索</label>
        </div>
        <div class="warn-note" id="searchRisk" style="display:${ut.mode.sessionSearch ? 'block' : 'none'}">开启会话搜索后，搜索结果可能包含敏感信息，请确认已获得数据授权。</div>
        <div class="form-actions"><button class="btn primary" id="utSaveMode">保存使用模式</button></div>`;
      $('utSessionSearch').addEventListener('change', () => { $('searchRisk').style.display = $('utSessionSearch').checked ? 'block' : 'none'; });
      $('utSaveMode').addEventListener('click', () => saveUt({ mode: {
        serviceMode: $('utMode').value, searchProvider: $('utProvider').value, kbScope: $('utKb').value,
        hotRecommend: $('utHot').checked, agentSearchRelated: $('utAgentSearch').checked,
        sessionSearch: $('utSessionSearch').checked, searchRiskAck: $('utSessionSearch').checked,
      } }, '使用模式已保存'));
    }

    if (userTab === 'form') {
      const f = d.handoffForm || { enabled: false, schema: { fields: [] } };
      const fields = (f.schema && f.schema.fields) || [];
      pane.innerHTML = `
        <h3>提问表单</h3>
        <p class="hint">当前${f.enabled ? '已开启' : '未开启'}，共 ${fields.length} 个字段。完整 JSON 编辑器在“租户设置”中。</p>
        <div class="config-grid two">
          <div class="section-card inner">
            <div class="muted tiny">表单标题</div><div style="margin:4px 0 12px"><b>${U.esc((f.schema && f.schema.title) || f.title || '未配置')}</b></div>
            <div class="muted tiny">字段</div>
            <div style="margin-top:6px">${fields.map((x) => `<span class="tag">${U.esc(x.label || x.name)} · ${U.esc(x.type)}${x.required ? ' *' : ''}</span>`).join(' ') || '<span class="muted tiny">暂无字段</span>'}</div>
            <div class="form-actions eq"><button class="btn sm" id="utPreviewForm">预览表单</button><button class="btn sm brand" id="utOpenForm">打开完整编辑器</button></div>
          </div>
          <pre class="json-example" style="max-height:300px;overflow:auto">${U.esc(JSON.stringify(f.schema || {}, null, 2))}</pre>
        </div>`;
      $('utOpenForm').addEventListener('click', () => goto('settings'));
      $('utPreviewForm').addEventListener('click', () => {
        const controls = fields.map((x) => {
          const star = x.required ? ' *' : '';
          let c = '';
          if (x.type === 'textarea') c = '<textarea class="textarea" style="min-height:70px"></textarea>';
          else if (x.type === 'select') c = `<select class="select"><option>${U.esc(x.placeholder || '请选择…')}</option>${(x.options || []).map((o) => `<option>${U.esc(o.label)}</option>`).join('')}</select>`;
          else c = `<input class="input" type="${x.type === 'url' ? 'url' : x.type === 'number' ? 'number' : 'text'}" />`;
          return `<label class="field"><span>${U.esc(x.label || x.name)}${star}</span>${c}</label>`;
        }).join('');
        U.openModal(`<div class="modal-head"><h3>${U.esc((f.schema && f.schema.title) || '表单预览')}</h3><button class="close-x" data-close>×</button></div><div class="modal-body">${controls || '<div class="empty">暂无字段</div>'}<p class="muted tiny">仅预览，不提交数据。</p></div><div class="modal-foot"><button class="btn primary" data-close>关闭</button></div>`);
      });
    }

    if (userTab === 'nonservice') {
      pane.innerHTML = `
        <h3>非服务时间</h3>
        <div class="check-grid" style="margin-bottom:12px">
          <label class="check"><input type="checkbox" id="nsRemind" ${ut.nonService.remind ? 'checked' : ''} /> 消息提醒</label>
          <label class="check"><input type="checkbox" id="nsAuto" ${ut.nonService.autoReply ? 'checked' : ''} /> 自动回复</label>
          <label class="check"><input type="checkbox" id="nsLeave" ${ut.nonService.leaveMessage ? 'checked' : ''} /> 留言功能</label>
        </div>
        <label class="field"><span>富文本提示语</span><textarea class="textarea" id="nsTip" style="min-height:100px">${U.esc(ut.nonService.tip)}</textarea></label>
        <p class="hint">可用变量 <span class="mono">#值班人员#</span>。外部场景请避免写入内部链接或敏感信息。</p>
        <div class="form-actions"><button class="btn primary" id="nsSave">保存非服务时间配置</button></div>`;
      $('nsSave').addEventListener('click', () => saveUt({ nonService: {
        remind: $('nsRemind').checked, autoReply: $('nsAuto').checked,
        leaveMessage: $('nsLeave').checked, tip: $('nsTip').value,
      } }, '非服务时间配置已保存'));
    }

    if (userTab === 'robot') {
      pane.innerHTML = `
        <h3>机器人</h3>
        <div class="check-grid" style="margin-bottom:12px"><label class="check"><input type="checkbox" id="rbWeb" ${ut.robot.webEnabled ? 'checked' : ''} /> 网页端启用</label><label class="check"><input type="checkbox" id="rbGroup" ${ut.robot.groupEnabled ? 'checked' : ''} /> 群聊端启用</label></div>
        <div class="config-grid two compact">
          <label class="field"><span>昵称</span><input class="input" id="rbNick" maxlength="20" value="${U.esc(ut.robot.nickname)}" /></label>
          <label class="field"><span>头像文字</span><input class="input" id="rbAvatar" maxlength="2" value="${U.esc(ut.robot.avatarText)}" /></label>
          <label class="field"><span>转人工引导阈值</span><input class="input" type="number" min="1" max="10" id="rbThreshold" value="${ut.robot.threshold}" /></label>
          <label class="field"><span>首问超时关闭（分钟，0 关闭）</span><input class="input" type="number" min="0" max="1440" id="rbTimeout" value="${ut.robot.timeoutCloseMinutes}" /></label>
        </div>
        <label class="field"><span>引导语</span><textarea class="textarea" id="rbGuide" style="min-height:76px">${U.esc(ut.robot.guide)}</textarea></label>
        <label class="field"><span>兜底消息</span><textarea class="textarea" id="rbFallback" style="min-height:76px">${U.esc(ut.robot.fallback)}</textarea></label>
        <div class="form-actions"><button class="btn primary" id="rbSave">保存机器人配置</button></div>`;
      $('rbSave').addEventListener('click', () => saveUt({ robot: {
        webEnabled: $('rbWeb').checked, groupEnabled: $('rbGroup').checked, nickname: $('rbNick').value,
        avatarText: $('rbAvatar').value, threshold: Number($('rbThreshold').value), timeoutCloseMinutes: Number($('rbTimeout').value),
        guide: $('rbGuide').value, fallback: $('rbFallback').value,
      } }, '机器人配置已保存'));
    }

    if (userTab === 'rating') {
      pane.innerHTML = `
        <h3>评价卡片</h3>
        <div class="config-grid two compact">
          <label class="field"><span>星级模式</span><select class="select" id="rtMode"><option value="5" ${rating.mode === 5 ? 'selected' : ''}>五星</option><option value="7" ${rating.mode === 7 ? 'selected' : ''}>七星</option></select></label>
          <label class="field"><span>差评定义（不超过）</span><input class="input" type="number" min="1" max="7" id="rtBad" value="${rating.badThreshold}" /></label>
        </div>
        <div class="check-grid" style="margin-bottom:12px">
          <label class="check"><input type="checkbox" id="rtService" ${rating.serviceEnabled ? 'checked' : ''} /> 服务评价</label>
          <label class="check"><input type="checkbox" id="rtProduct" ${rating.productEnabled ? 'checked' : ''} /> 产品易用度评价</label>
          <label class="check"><input type="checkbox" id="rtDoc" ${rating.documentEnabled ? 'checked' : ''} /> 文档评价</label>
        </div>
        <label class="field"><span>服务差评标签（逗号分隔，最多 5 个）</span><input class="input" id="rtServiceTags" value="${U.esc(rating.serviceBadTags.join('，'))}" /></label>
        <label class="field"><span>产品差评标签（最多 5 个）</span><input class="input" id="rtProductTags" value="${U.esc(rating.productBadTags.join('，'))}" /></label>
        <label class="field"><span>文档差评标签（最多 5 个）</span><input class="input" id="rtDocTags" value="${U.esc(rating.documentBadTags.join('，'))}" /></label>
        <div class="form-actions"><button class="btn primary" id="rtSave">保存评价卡片</button></div>`;
      const tags = (v) => v.split(/[,，\n]+/).map((x) => x.trim()).filter(Boolean).slice(0, 5);
      $('rtSave').addEventListener('click', async () => {
        try {
          await saveConsole('rating', {
            mode: Number($('rtMode').value), badThreshold: Number($('rtBad').value),
            serviceEnabled: $('rtService').checked, productEnabled: $('rtProduct').checked, documentEnabled: $('rtDoc').checked,
            serviceBadTags: tags($('rtServiceTags').value), productBadTags: tags($('rtProductTags').value), documentBadTags: tags($('rtDocTags').value),
          }, '评价卡片已保存');
        } catch (e) {}
      });
    }

    if (userTab === 'announce') {
      let list = ut.announcements || [];
      const renderAnn = () => {
        pane.innerHTML = `
          <div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">自定义公告</h3><button class="btn primary" id="annAdd">新增公告</button></div>
          <table class="table" style="margin-top:12px"><thead><tr><th>标题</th><th>类型</th><th>展示时间</th><th>创建人</th><th>状态</th><th style="width:180px">操作</th></tr></thead><tbody>
            ${list.length ? list.map((a) => `<tr>
              <td><b>${U.esc(a.title)}</b></td><td>${U.esc(a.type)}</td><td class="muted small">${U.esc(a.start)} ~ ${U.esc(a.end)}</td>
              <td>${U.esc(a.creator)}</td><td><span class="badge ${a.status ? 'resolved' : ''}">${a.status ? '展示中' : '已停用'}</span></td>
              <td class="row-actions"><button class="btn xs ghost" data-aedit="${U.esc(a.id)}">编辑</button><button class="btn xs ghost" data-atoggle="${U.esc(a.id)}">${a.status ? '停用' : '启用'}</button><button class="btn xs danger" data-adel="${U.esc(a.id)}">删除</button></td>
            </tr>`).join('') : '<tr><td colspan="6"><div class="empty">暂无公告</div></td></tr>'}
          </tbody></table>`;
        $('annAdd').addEventListener('click', () => openAnn(null));
        pane.querySelectorAll('[data-aedit]').forEach((b) => b.addEventListener('click', () => openAnn(list.find((x) => x.id === b.getAttribute('data-aedit')))));
        pane.querySelectorAll('[data-atoggle]').forEach((b) => b.addEventListener('click', async () => {
          if (b.disabled) return;
          b.disabled = true;
          const a = list.find((x) => x.id === b.getAttribute('data-atoggle'));
          if (!a) return;
          const next = list.map((x) => x.id === a.id ? { ...x, status: !x.status } : x);
          if (await saveUt({ announcements: next }, a.status ? '公告已停用' : '公告已启用')) {
            list = (await reloadUt()).announcements || [];
            renderAnn();
          } else b.disabled = false;
        }));
        pane.querySelectorAll('[data-adel]').forEach((b) => b.addEventListener('click', () => {
          const id = b.getAttribute('data-adel');
          confirmModal('删除这条公告？', async () => {
            if (!(await saveUt({ announcements: list.filter((x) => x.id !== id) }, '公告已删除'))) return;
            list = (await reloadUt()).announcements || [];
            renderAnn();
          });
        }));
      };
      const openAnn = (a) => {
        const isNew = !a;
        const m = U.openModal(`
          <div class="modal-head"><h3>${isNew ? '新增公告' : '编辑公告'}</h3><button class="close-x" data-close>×</button></div>
          <div class="modal-body">
            <label class="field"><span>标题<b class="require">*</b></span><input class="input" id="anTitle" value="${U.esc(a ? a.title : '')}" /></label>
            <label class="field"><span>类型</span><select class="select" id="anType"><option ${a && a.type === '服务公告' ? 'selected' : ''}>服务公告</option><option ${a && a.type === '活动通知' ? 'selected' : ''}>活动通知</option></select></label>
            <div class="config-grid two compact"><label class="field"><span>开始日期</span><input class="input" type="date" id="anStart" value="${U.esc(a ? a.start : '')}" /></label><label class="field"><span>结束日期</span><input class="input" type="date" id="anEnd" value="${U.esc(a ? a.end : '')}" /></label></div>
            <label class="check"><input type="checkbox" id="anStatus" ${!a || a.status ? 'checked' : ''} /> 启用展示</label>
          </div>
          <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="anSave">保存</button></div>`);
        m.wrap.querySelector('#anSave').addEventListener('click', async () => {
          const title = m.wrap.querySelector('#anTitle').value.trim();
          if (!title) return U.toast('公告标题必填', 'error');
          const patch = {
            id: a ? a.id : `an_${Date.now()}`, title, type: m.wrap.querySelector('#anType').value,
            start: m.wrap.querySelector('#anStart').value, end: m.wrap.querySelector('#anEnd').value,
            status: m.wrap.querySelector('#anStatus').checked, creator: a ? a.creator : '管理员',
            createdAt: a ? a.createdAt : new Date().toISOString(),
          };
          const next = isNew ? [...list, patch] : list.map((x) => x.id === a.id ? patch : x);
          if (!(await saveUt({ announcements: next }, isNew ? '公告已新增' : '公告已保存'))) return;
          list = (await reloadUt()).announcements || [];
          m.close(); renderAnn();
        });
      };
      renderAnn();
    }

    if (userTab === 'conversation') {
      const c = ut.conversation;
      pane.innerHTML = `
        <h3>会话功能</h3>
        <div class="check-grid" style="margin-bottom:14px">
          <label class="check"><input type="checkbox" id="cvOwner" ${c.ownerInfo ? 'checked' : ''} /> 租户负责人信息透出</label>
          <label class="check"><input type="checkbox" id="cvClose" ${c.visitorClose ? 'checked' : ''} /> 用户主动关闭会话</label>
          <label class="check"><input type="checkbox" id="cvUrgent" ${c.urgent ? 'checked' : ''} /> 会话加急</label>
          <label class="check"><input type="checkbox" id="cvMulti" ${c.multiTicket ? 'checked' : ''} /> 多工单</label>
          <label class="check"><input type="checkbox" id="cvSub" ${c.subTicket ? 'checked' : ''} /> 子工单及关联租户</label>
          <label class="check"><input type="checkbox" id="cvReopen" ${c.reopen ? 'checked' : ''} /> 工单重新开启</label>
          <label class="check"><input type="checkbox" id="cvTransfer" ${c.transferVisible ? 'checked' : ''} /> 转派提示对用户可见</label>
        </div>
        <label class="field"><span>关联租户</span><input class="input" id="cvTenant" value="${U.esc(c.relatedTenant)}" placeholder="例如 globex（留空表示不关联）" /></label>
        <div class="form-actions"><button class="btn primary" id="cvSave">保存会话功能</button></div>`;
      $('cvSave').addEventListener('click', () => saveUt({ conversation: {
        ownerInfo: $('cvOwner').checked, visitorClose: $('cvClose').checked, urgent: $('cvUrgent').checked,
        multiTicket: $('cvMulti').checked, subTicket: $('cvSub').checked, reopen: $('cvReopen').checked,
        transferVisible: $('cvTransfer').checked, relatedTenant: $('cvTenant').value.trim(),
      } }, '会话功能已保存'));
    }

    if (userTab === 'buttons') {
      let list = ut.permanentButtons || [];
      const renderButtons = () => {
        pane.innerHTML = `
          <div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">常驻按钮</h3><button class="btn primary" id="pbAdd">新增按钮</button></div>
          <table class="table" style="margin-top:12px"><thead><tr><th>按钮名称</th><th>描述</th><th>点击类型</th><th>状态</th><th style="width:180px">操作</th></tr></thead><tbody>
            ${list.length ? list.map((b) => `<tr><td><b>${U.esc(b.name)}</b></td><td class="muted small">${U.esc(b.desc)}</td><td>${b.clickType === 'handoff' ? '转人工' : '填入问题'}</td>
            <td><span class="badge ${b.enabled ? 'resolved' : ''}">${b.enabled ? '启用' : '停用'}</span></td>
            <td class="row-actions"><button class="btn xs ghost" data-pedit="${U.esc(b.id)}">编辑</button><button class="btn xs ghost" data-ptoggle="${U.esc(b.id)}">${b.enabled ? '停用' : '启用'}</button><button class="btn xs danger" data-pdel="${U.esc(b.id)}">删除</button></td></tr>`).join('') : '<tr><td colspan="5"><div class="empty">暂无常驻按钮</div></td></tr>'}
          </tbody></table>`;
        $('pbAdd').addEventListener('click', () => openButton(null));
        pane.querySelectorAll('[data-pedit]').forEach((b) => b.addEventListener('click', () => openButton(list.find((x) => x.id === b.getAttribute('data-pedit')))));
        pane.querySelectorAll('[data-ptoggle]').forEach((b) => b.addEventListener('click', async () => {
          if (b.disabled) return;
          b.disabled = true;
          const x = list.find((y) => y.id === b.getAttribute('data-ptoggle'));
          if (!x) return;
          const next = list.map((y) => y.id === x.id ? { ...y, enabled: !y.enabled } : y);
          if (await saveUt({ permanentButtons: next }, x.enabled ? '按钮已停用' : '按钮已启用')) {
            list = (await reloadUt()).permanentButtons || [];
            renderButtons();
          } else b.disabled = false;
        }));
        pane.querySelectorAll('[data-pdel]').forEach((b) => b.addEventListener('click', () => {
          const id = b.getAttribute('data-pdel');
          confirmModal('删除这个常驻按钮？', async () => {
            if (!(await saveUt({ permanentButtons: list.filter((x) => x.id !== id) }, '按钮已删除'))) return;
            list = (await reloadUt()).permanentButtons || [];
            renderButtons();
          });
        }));
      };
      const openButton = (b) => {
        const isNew = !b;
        const m = U.openModal(`
          <div class="modal-head"><h3>${isNew ? '新增按钮' : '编辑按钮'}</h3><button class="close-x" data-close>×</button></div>
          <div class="modal-body">
            <label class="field"><span>按钮名称<b class="require">*</b></span><input class="input" id="pbName" value="${U.esc(b ? b.name : '')}" /></label>
            <label class="field"><span>描述</span><input class="input" id="pbDesc" value="${U.esc(b ? b.desc : '')}" /></label>
            <label class="field"><span>点击类型</span><select class="select" id="pbType"><option value="message" ${b && b.clickType === 'message' ? 'selected' : ''}>填入问题</option><option value="handoff" ${b && b.clickType === 'handoff' ? 'selected' : ''}>转人工</option></select></label>
            <label class="field"><span>目标内容</span><input class="input" id="pbTarget" value="${U.esc(b ? b.target : '')}" placeholder="填入问题时必填" /></label>
            <label class="check"><input type="checkbox" id="pbEnabled" ${!b || b.enabled ? 'checked' : ''} /> 启用</label>
          </div>
          <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="pbSave">保存</button></div>`);
        m.wrap.querySelector('#pbSave').addEventListener('click', async () => {
          const name = m.wrap.querySelector('#pbName').value.trim();
          if (!name) return U.toast('按钮名称必填', 'error');
          const clickType = m.wrap.querySelector('#pbType').value;
          const target = m.wrap.querySelector('#pbTarget').value.trim();
          if (clickType === 'message' && !target) return U.toast('填入问题类型需要填写目标内容', 'error');
          const item = { id: b ? b.id : `pb_${Date.now()}`, name, desc: m.wrap.querySelector('#pbDesc').value.trim(), clickType, target, enabled: m.wrap.querySelector('#pbEnabled').checked };
          const next = isNew ? [...list, item] : list.map((x) => x.id === b.id ? item : x);
          if (!(await saveUt({ permanentButtons: next }, isNew ? '按钮已新增' : '按钮已保存'))) return;
          list = (await reloadUt()).permanentButtons || [];
          m.close(); renderButtons();
        });
      };
      renderButtons();
    }
  }
  async function renderWorkbenchConfig() {
    ensureTenant();
    const d = await consoleData();
    const tabs = [
      { key: 'external', label: '第三方应用' }, { key: 'labels', label: '标签设置' },
      { key: 'assistant', label: '会话助手' }, { key: 'quick', label: '快捷用语' },
    ];
    $('content').innerHTML = `${pageHead('工作台配置', `${U.esc(tenantLabel())} · 第三方应用、标签、会话助手与快捷用语`)}
      <div class="section-card config-shell">${tabStrip(tabs, wbTab, 'data-wtab')}<div id="wbPane" class="config-pane"></div></div>`;
    bindTabs('data-wtab', wbTab, async (k) => { wbTab = k; await renderWorkbenchConfig(); });
    const pane = $('wbPane');
    const agents = d.agents || [];

    if (wbTab === 'external') {
      const x = d.workbenchUi.externalApp;
      const catsText = (x.categories || []).map((c) => `${c.id}|${c.name}`).join('\n');
      const subText = (x.subscribedCategories || []).map((c) => `${c.id}|${c.name}`).join('\n');
      pane.innerHTML = `
        <h3>第三方应用</h3>
        <div class="config-grid two compact">
          <label class="field"><span>应用名称</span><input class="input" id="waName" value="${U.esc(x.appName)}" /></label>
          <label class="field"><span>域名</span><input class="input" id="waDomain" value="${U.esc(x.domain)}" /></label>
          <label class="field"><span>项目 ID</span><input class="input" id="waProject" value="${U.esc(x.projectId)}" /></label>
          <label class="field"><span>需求指派人</span><select class="select" id="waAssignee"><option value="">未指定</option>${agents.map((a) => `<option value="${U.esc(a.id)}" ${x.assignee === a.id ? 'selected' : ''}>${U.esc(a.name)}</option>`).join('')}</select></label>
        </div>
        <div class="check-grid" style="margin-bottom:12px">
          <label class="check"><input type="checkbox" id="waNeed" ${x.productNeed ? 'checked' : ''} /> 产品需求</label>
          <label class="check"><input type="checkbox" id="waDefect" ${x.productDefect ? 'checked' : ''} /> 产品缺陷</label>
          <label class="check"><input type="checkbox" id="waTickets" ${x.tickets ? 'checked' : ''} /> Tickets 开关</label>
          <label class="check"><input type="checkbox" id="waGtm" ${x.gtm ? 'checked' : ''} /> GTM 开关</label>
          <label class="check"><input type="checkbox" id="waGroup" ${x.group ? 'checked' : ''} /> 群聊工作台</label>
        </div>
        <div class="config-grid two compact">
          <label class="field"><span>默认技能组</span><input class="input" id="waSkill" value="${U.esc(x.skillGroup)}" /></label>
          <label class="field"><span>非人工服务时间提示</span><input class="input" id="waNonTip" value="${U.esc(x.nonServiceTip)}" /></label>
        </div>
        <div class="config-grid two">
          <label class="field"><span>问题分类（每行 id|名称）</span><textarea class="textarea mono" id="waCats" style="min-height:92px">${U.esc(catsText)}</textarea></label>
          <label class="field"><span>订阅问题分类（每行 id|名称）</span><textarea class="textarea mono" id="waSubCats" style="min-height:92px">${U.esc(subText)}</textarea></label>
        </div>
        <div class="section-card inner" style="margin-top:8px">
          <h3 style="margin-top:0">产品反馈</h3>
          <label class="check" style="margin-bottom:10px"><input type="checkbox" id="waFeedback" ${x.feedback && x.feedback.enabled ? 'checked' : ''} /> 开启产品反馈入口</label>
          <div class="config-grid two compact"><label class="field"><span>入口标题</span><input class="input" id="waFbTitle" value="${U.esc((x.feedback && x.feedback.title) || '')}" /></label><label class="field"><span>说明文案</span><input class="input" id="waFbDesc" value="${U.esc((x.feedback && x.feedback.desc) || '')}" /></label></div>
        </div>
        <p class="hint">需求提交模板使用默认分节：需求背景、使用场景、现状截图、详细描述。分区块保存，互不影响。</p>
        <div class="form-actions"><button class="btn primary" id="waSave">保存第三方应用</button></div>`;
      const parseCats = (v) => v.split(/\n+/).map((line) => {
        const [id, ...rest] = line.split('|');
        return { id: (id || '').trim(), name: rest.join('|').trim() };
      }).filter((c) => c.name);
      $('waSave').addEventListener('click', async () => {
        try {
          await saveConsole('workbenchUi', { externalApp: {
            appName: $('waName').value, domain: $('waDomain').value, projectId: $('waProject').value,
            productNeed: $('waNeed').checked, productDefect: $('waDefect').checked, assignee: $('waAssignee').value,
            tickets: $('waTickets').checked, gtm: $('waGtm').checked, group: $('waGroup').checked,
            skillGroup: $('waSkill').value, nonServiceTip: $('waNonTip').value,
            categories: parseCats($('waCats').value), subscribedCategories: parseCats($('waSubCats').value),
            feedback: { enabled: $('waFeedback').checked, title: $('waFbTitle').value, desc: $('waFbDesc').value },
          } }, '第三方应用配置已保存');
        } catch (e) {}
      });
    }

    if (wbTab === 'labels') {
      let labels = d.workbenchUi.labels || [];
      const reloadLabels = async () => {
        labels = (await consoleData()).workbenchUi.labels || [];
        return labels;
      };
      const persist = async (next, msg) => {
        try {
          await saveConsole('workbenchUi', { labels: next }, msg);
          await reloadLabels();
          renderLabels();
          return true;
        } catch { return false; }
      };
      const renderLabels = () => {
        pane.innerHTML = `
          <div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">标签设置</h3><div style="display:flex;gap:8px"><button class="btn sm ghost" id="lbExport">导出</button><button class="btn primary" id="lbAdd">新增字段</button></div></div>
          <table class="table" style="margin-top:12px"><thead><tr><th>字段名称</th><th>必填</th><th>类型</th><th>选项</th><th>状态</th><th>编辑人</th><th style="width:190px">操作</th></tr></thead><tbody>
            ${labels.length ? labels.map((l) => `<tr><td><b>${U.esc(l.name)}</b></td><td>${l.required ? '是' : '否'}</td><td>${U.esc(l.type)}</td>
              <td class="muted tiny">${l.options.length ? U.esc(l.options.join(' / ')) : '—'}</td>
              <td><span class="badge ${l.status ? 'resolved' : ''}">${l.status ? '启用' : '停用'}</span></td>
              <td>${U.esc(l.editor)}</td>
              <td class="row-actions"><button class="btn xs ghost" data-ledit="${U.esc(l.id)}">编辑字段</button><button class="btn xs ghost" data-lopt="${U.esc(l.id)}">编辑选项</button><button class="btn xs ghost" data-ltoggle="${U.esc(l.id)}">${l.status ? '停用' : '启用'}</button><button class="btn xs danger" data-ldel="${U.esc(l.id)}">删除</button></td></tr>`).join('') : '<tr><td colspan="7"><div class="empty">暂无标签字段</div></td></tr>'}
          </tbody></table>`;
        $('lbAdd').addEventListener('click', () => openLabel(null));
        $('lbExport').addEventListener('click', () => {
          const blob = new Blob([JSON.stringify(labels, null, 2)], { type: 'application/json' });
          const a = document.createElement('a');
          a.href = URL.createObjectURL(blob); a.download = `labels-${tenantId}.json`; a.click();
          URL.revokeObjectURL(a.href); U.toast('标签已导出', 'ok');
        });
        pane.querySelectorAll('[data-ledit]').forEach((b) => b.addEventListener('click', () => openLabel(labels.find((x) => x.id === b.getAttribute('data-ledit')))));
        pane.querySelectorAll('[data-lopt]').forEach((b) => b.addEventListener('click', () => openLabel(labels.find((x) => x.id === b.getAttribute('data-lopt')), true)));
        pane.querySelectorAll('[data-ltoggle]').forEach((b) => b.addEventListener('click', async () => {
          if (b.disabled) return;
          b.disabled = true;
          const l = labels.find((x) => x.id === b.getAttribute('data-ltoggle'));
          if (!l) return;
          await persist(labels.map((x) => x.id === l.id ? { ...x, status: !x.status } : x), l.status ? '字段已停用' : '字段已启用');
        }));
        pane.querySelectorAll('[data-ldel]').forEach((b) => b.addEventListener('click', () => {
          const id = b.getAttribute('data-ldel');
          confirmModal('删除这个标签字段？', () => persist(labels.filter((x) => x.id !== id), '字段已删除'));
        }));
      };
      const openLabel = (l, optionsOnly = false) => {
        const isNew = !l;
        const m = U.openModal(`
          <div class="modal-head"><h3>${isNew ? '新增字段' : optionsOnly ? '编辑选项' : '编辑字段'}</h3><button class="close-x" data-close>×</button></div>
          <div class="modal-body">
            <label class="field"><span>字段名称<b class="require">*</b></span><input class="input" id="lbName" value="${U.esc(l ? l.name : '')}" ${(l && optionsOnly) ? 'disabled' : ''} /></label>
            <div class="config-grid two compact">
              <label class="field"><span>字段类型</span><select class="select" id="lbType" ${(l && optionsOnly) ? 'disabled' : ''}>${['text', 'select', 'number', 'date'].map((t) => `<option ${l && l.type === t ? 'selected' : ''}>${t}</option>`).join('')}</select></label>
              <label class="check" style="align-self:center"><input type="checkbox" id="lbRequired" ${!l || l.required ? 'checked' : ''} ${(l && optionsOnly) ? 'disabled' : ''} /> 必填</label>
            </div>
            <label class="field"><span>选项（每行一个）</span><textarea class="textarea" id="lbOptions" style="min-height:80px">${U.esc(l ? l.options.join('\n') : '')}</textarea></label>
          </div>
          <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="lbSave">保存</button></div>`);
        m.wrap.querySelector('#lbSave').addEventListener('click', async () => {
          const item = {
            id: l ? l.id : `lb_${Date.now()}`, name: (l && optionsOnly) ? l.name : m.wrap.querySelector('#lbName').value.trim(),
            required: (l && optionsOnly) ? l.required : m.wrap.querySelector('#lbRequired').checked,
            type: (l && optionsOnly) ? l.type : m.wrap.querySelector('#lbType').value,
            options: m.wrap.querySelector('#lbOptions').value.split(/\n+/).map((x) => x.trim()).filter(Boolean),
            status: l ? l.status : true, editor: '管理员', updatedAt: new Date().toISOString(),
          };
          if (!item.name) return U.toast('字段名称必填', 'error');
          if (labels.some((x) => x.name === item.name && (!l || x.id !== l.id))) return U.toast('字段名称已存在', 'error');
          if (!(await persist(isNew ? [...labels, item] : labels.map((x) => x.id === l.id ? item : x), isNew ? '字段已新增' : '字段已保存'))) return;
          m.close();
        });
      };
      renderLabels();
    }

    if (wbTab === 'assistant') {
      const w = d.workbench;
      pane.innerHTML = `
        <h3>会话助手</h3>
        <div class="config-grid two compact">
          <label class="check"><input type="checkbox" id="wbManual" ${w.manualSuspend ? 'checked' : ''} /> 手动挂起</label>
          <label class="check"><input type="checkbox" id="wbAuto" ${w.autoSuspend ? 'checked' : ''} /> 自动挂起</label>
          <label class="field"><span>未回复触发（分钟）</span><input class="input" type="number" min="0" max="1440" id="wbAutoMin" value="${w.autoSuspendMinutes}" /></label>
          <label class="field"><span>待确认时长（分钟）</span><input class="input" type="number" min="0" max="1440" id="wbPendingMin" value="${w.pendingMinutes}" /></label>
        </div>
        <label class="field"><span>自动挂起提示语</span><textarea class="textarea" id="wbAutoTip" style="min-height:70px">${U.esc(w.autoSuspendTip)}</textarea></label>
        <div class="config-grid two compact">
          <label class="check"><input type="checkbox" id="wbAi" ${w.aiSummary ? 'checked' : ''} /> AI 总结</label>
          <label class="field"><span>AI 总结标签 ID</span><input class="input" id="wbAiDoc" value="${U.esc(w.aiSummaryDocId)}" placeholder="例如 lb_ai_summary" /></label>
          <label class="check"><input type="checkbox" id="wbAutoClose" ${w.autoClose ? 'checked' : ''} /> 自动关单</label>
          <label class="field"><span>挂起后关单时长（分钟）</span><input class="input" type="number" min="0" max="1440" id="wbCloseAfter" value="${w.closeAfterSuspendMinutes}" /></label>
          <label class="check"><input type="checkbox" id="wbAskResolved" ${w.askResolved ? 'checked' : ''} /> 系统代询问解决状态</label>
          <label class="check"><input type="checkbox" id="wbConfirm" ${w.requireConfirm ? 'checked' : ''} /> 待确认状态（访客确认后解决）</label>
          <label class="check"><input type="checkbox" id="wbInvalidConfirm" ${w.invalidConfirm ? 'checked' : ''} /> 无效按钮二次确认</label>
          <label class="check"><input type="checkbox" id="wbInvalid" ${w.invalidEnabled ? 'checked' : ''} /> 启用无效关闭</label>
          <label class="check"><input type="checkbox" id="wbReopen" ${w.reopenEnabled ? 'checked' : ''} /> 允许重新开启</label>
          <label class="check"><input type="checkbox" id="wbSort" ${w.sortBusiness ? 'checked' : ''} /> 工单业务优先级排序</label>
          <label class="check"><input type="checkbox" id="wbUrgent" ${w.urgentEnabled ? 'checked' : ''} /> 紧急问题标记</label>
          <label class="check"><input type="checkbox" id="wbCloseRemind" ${w.closeReminder ? 'checked' : ''} /> 关单提醒</label>
          <label class="check"><input type="checkbox" id="wbKeyUser" ${w.keyUserReminder ? 'checked' : ''} /> 重点用户提醒</label>
        </div>
        <div class="config-grid two compact">
          <label class="field"><span>响应超时（分钟）</span><input class="input" type="number" min="0" max="1440" id="wbRespTimeout" value="${w.responseTimeoutMinutes}" /></label>
          <label class="field"><span>解决超时（分钟）</span><input class="input" type="number" min="0" max="1440" id="wbResolveTimeout" value="${w.resolveTimeoutMinutes}" /></label>
          <label class="field"><span>群聊会话展示名称</span><select class="select" id="wbGroup"><option value="user" ${w.groupNameMode === 'user' ? 'selected' : ''}>按用户名称</option><option value="room" ${w.groupNameMode === 'room' ? 'selected' : ''}>按群名称</option></select></label>
        </div>
        <p class="hint">“待确认”开启后，客服点解决会先进入待确认，访客确认后再变为已解决。</p>
        <div class="form-actions"><button class="btn primary" id="wbSave">保存会话助手</button></div>`;
      $('wbSave').addEventListener('click', async () => {
        try {
          await saveConsole('workbench', {
            manualSuspend: $('wbManual').checked, autoSuspend: $('wbAuto').checked, autoSuspendMinutes: Number($('wbAutoMin').value),
            autoSuspendTip: $('wbAutoTip').value, aiSummary: $('wbAi').checked, aiSummaryDocId: $('wbAiDoc').value,
            autoClose: $('wbAutoClose').checked, closeAfterSuspendMinutes: Number($('wbCloseAfter').value),
            askResolved: $('wbAskResolved').checked, requireConfirm: $('wbConfirm').checked, pendingMinutes: Number($('wbPendingMin').value),
            invalidConfirm: $('wbInvalidConfirm').checked, invalidEnabled: $('wbInvalid').checked, reopenEnabled: $('wbReopen').checked,
            sortBusiness: $('wbSort').checked, urgentEnabled: $('wbUrgent').checked, closeReminder: $('wbCloseRemind').checked,
            keyUserReminder: $('wbKeyUser').checked, responseTimeoutMinutes: Number($('wbRespTimeout').value),
            resolveTimeoutMinutes: Number($('wbResolveTimeout').value), groupNameMode: $('wbGroup').value,
          }, '会话助手配置已保存');
        } catch (e) {}
      });
    }

    if (wbTab === 'quick') {
      let groups = d.workbenchUi.quickPhrases || [];
      const reloadQuick = async () => {
        groups = (await consoleData()).workbenchUi.quickPhrases || [];
        return groups;
      };
      const persist = async (next, msg) => {
        try {
          await saveConsole('workbenchUi', { quickPhrases: next }, msg);
          await reloadQuick();
          renderQuick();
          return true;
        } catch { return false; }
      };
      const renderQuick = () => {
        pane.innerHTML = `
          <div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">快捷用语</h3><button class="btn primary" id="qpAdd">添加目录</button></div>
          <table class="table" style="margin-top:12px"><thead><tr><th>目录</th><th>用语数量</th><th>内容预览</th><th style="width:170px">操作</th></tr></thead><tbody>
            ${groups.length ? groups.map((g) => `<tr><td><b>${U.esc(g.name)}</b></td><td>${g.phrases.length}</td><td class="muted small">${U.esc((g.phrases[0] && g.phrases[0].text) || '—')}</td>
              <td class="row-actions"><button class="btn xs ghost" data-qedit="${U.esc(g.id)}">编辑</button><button class="btn xs danger" data-qdel="${U.esc(g.id)}">删除</button></td></tr>`).join('') : '<tr><td colspan="4"><div class="empty">暂无快捷用语目录</div></td></tr>'}
          </tbody></table>`;
        $('qpAdd').addEventListener('click', () => openGroup(null));
        pane.querySelectorAll('[data-qedit]').forEach((b) => b.addEventListener('click', () => openGroup(groups.find((x) => x.id === b.getAttribute('data-qedit')))));
        pane.querySelectorAll('[data-qdel]').forEach((b) => b.addEventListener('click', () => {
          const id = b.getAttribute('data-qdel');
          confirmModal('删除这个快捷用语目录？', () => persist(groups.filter((x) => x.id !== id), '目录已删除'));
        }));
      };
      const openGroup = (g) => {
        const isNew = !g;
        const m = U.openModal(`
          <div class="modal-head"><h3>${isNew ? '添加目录' : '编辑目录'}</h3><button class="close-x" data-close>×</button></div>
          <div class="modal-body">
            <label class="field"><span>目录名称<b class="require">*</b></span><input class="input" id="qpName" value="${U.esc(g ? g.name : '')}" placeholder="例如：开头语" /></label>
            <label class="field"><span>用语（每行一条）</span><textarea class="textarea" id="qpText" style="min-height:130px">${U.esc(g ? g.phrases.map((p) => p.text).join('\n') : '')}</textarea></label>
            <p class="hint">支持开头语、询问语、等待语、转接语、结束语、邀评语与 AI 反馈收集等目录。</p>
          </div>
          <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="qpSave">保存</button></div>`);
        m.wrap.querySelector('#qpSave').addEventListener('click', async () => {
          const name = m.wrap.querySelector('#qpName').value.trim();
          if (!name) return U.toast('目录名称必填', 'error');
          if (groups.some((x) => x.name === name && (!g || x.id !== g.id))) return U.toast('目录名称已存在', 'error');
          const texts = m.wrap.querySelector('#qpText').value.split(/\n+/).map((x) => x.trim()).filter(Boolean);
          if (!texts.length) return U.toast('至少一条快捷用语', 'error');
          const item = { id: g ? g.id : `qp_${Date.now()}`, name, phrases: texts.map((t, i) => ({ id: g && g.phrases[i] ? g.phrases[i].id : `q_${Date.now()}_${i}`, text: t })) };
          if (!(await persist(isNew ? [...groups, item] : groups.map((x) => x.id === g.id ? item : x), isNew ? '目录已添加' : '目录已保存'))) return;
          m.close();
        });
      };
      renderQuick();
    }
  }

  async function renderNotify() {
    ensureTenant();
    const d = await consoleData();
    const n = d.notification;
    $('content').innerHTML = `${pageHead('通知设置', `${U.esc(tenantLabel())} · 支持者通知与用户通知，按卡片独立保存`)}
      <div class="section-card config-shell">${tabStrip([{ key: 'support', label: '支持者通知' }, { key: 'user', label: '用户通知' }], notifyTab, 'data-ntab')}<div id="ntPane" class="config-pane"></div></div>`;
    bindTabs('data-ntab', notifyTab, async (k) => { notifyTab = k; await renderNotify(); });
    const pane = $('ntPane');
    const maskUrl = (u) => {
      try { const x = new URL(u); return `${x.protocol}//${x.hostname.slice(0, 4)}••••${x.pathname.slice(-4)}`; } catch { return '••••'; }
    };
    const webhookTable = (list, cardKey) => `
      <table class="table mini"><thead><tr><th>名称</th><th>地址（脱敏）</th><th style="width:60px"></th></tr></thead><tbody>
        ${list.length ? list.map((w, i) => `<tr><td>${U.esc(w.name)}</td><td class="mono tiny">${U.esc(maskUrl(w.url))}</td><td><button class="btn xs danger" data-whdel="${cardKey}|${i}">移除</button></td></tr>`).join('') : '<tr><td colspan="3" class="muted tiny">尚未配置 webhook</td></tr>'}
      </tbody></table>`;
    const addWebhook = (cardKey, list, save) => {
      const m = U.openModal(`
        <div class="modal-head"><h3>新增群聊 webhook</h3><button class="close-x" data-close>×</button></div>
        <div class="modal-body">
          <label class="field"><span>名称<b class="require">*</b></span><input class="input" id="whName" placeholder="例如：支付值班群" /></label>
          <label class="field"><span>URL<b class="require">*</b></span><input class="input" id="whUrl" value="https://mock-hook.invalid/ld/demo" /></label>
          <p class="hint">演示只保存虚构地址，不会发起任何外部请求。</p>
        </div>
        <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="whSave">保存</button></div>`);
      m.wrap.querySelector('#whSave').addEventListener('click', async () => {
        const name = m.wrap.querySelector('#whName').value.trim();
        const url = m.wrap.querySelector('#whUrl').value.trim();
        if (!name) return U.toast('webhook 名称必填', 'error');
        if (!/^https:\/\/[^\s]+/.test(url)) return U.toast('webhook 地址必须是 https 链接', 'error');
        list.push({ id: `wh_${Date.now()}`, name, url });
        await save('webhook 已添加');
        m.close();
      });
    };
    const card = (title, inner, saveId) => `<div class="section-card inner" style="margin-bottom:14px"><div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">${title}</h3><button class="btn sm primary" id="${saveId}">保存</button></div>${inner}</div>`;
    const num = (id, label, v, min = 1, max = 1440) => `<label class="field"><span>${label}</span><input class="input" type="number" min="${min}" max="${max}" id="${id}" value="${v}" /></label>`;
    const chk = (id, label, v) => `<label class="check"><input type="checkbox" id="${id}" ${v ? 'checked' : ''} /> ${label}</label>`;

    if (notifyTab === 'support') {
      const s = n.support;
      pane.innerHTML = `
        ${card('派单通知', `${chk('ndEnabled', '启用派单通知', s.dispatch.enabled)}<label class="field"><span>通知人</span><input class="input" id="ndPeople" value="${U.esc(s.dispatch.people)}" /></label><div class="toolbar" style="justify-content:space-between"><span class="muted tiny">通知群聊</span><button class="btn xs ghost" id="ndWh">新增 webhook</button></div>${webhookTable(s.dispatch.webhooks, 'dispatch')}`, 'ndSave')}
        ${card('响应超时通知', `
          <div class="config-grid two compact">${chk('nrEnabled', '启用响应超时通知', s.response.enabled)}<label class="field"><span>通知人</span><input class="input" id="nrPeople" value="${U.esc(s.response.people)}" /></label>
          ${num('nrThreshold', '响应阈值（分钟）', s.response.thresholdMinutes)}${num('nrInterval', '通知间隔（分钟）', s.response.intervalMinutes)}${num('nrTimes', '发送次数', s.response.maxTimes, 1, 10)}</div>
          <div class="toolbar" style="justify-content:space-between"><span class="muted tiny">通知群聊</span><button class="btn xs ghost" id="nrWh">新增 webhook</button></div>${webhookTable(s.response.webhooks, 'response')}
          <div class="warn-note">用户响应超时提示：${chk('nuEnabled', '启用用户提示', s.userResponseTip.enabled)}<input class="input" id="nuTip" value="${U.esc(s.userResponseTip.tip)}" style="margin-top:6px" /></div>`, 'nrSave')}
        ${card('解决超时通知', `
          <div class="config-grid two compact">${chk('nxEnabled', '启用解决超时通知', s.resolve.enabled)}<label class="field"><span>通知人</span><input class="input" id="nxPeople" value="${U.esc(s.resolve.people)}" /></label>
          ${num('nxThreshold', '解决阈值（分钟）', s.resolve.thresholdMinutes)}${num('nxInterval', '通知间隔（分钟）', s.resolve.intervalMinutes)}${num('nxTimes', '发送次数', s.resolve.maxTimes, 1, 10)}</div>
          <div class="toolbar" style="justify-content:space-between"><span class="muted tiny">通知群聊</span><button class="btn xs ghost" id="nxWh">新增 webhook</button></div>${webhookTable(s.resolve.webhooks, 'resolve')}`, 'nxSave')}
        ${card('值班通知', `
          <div class="config-grid two compact">${chk('ndutyEnabled', '启用值班通知', s.duty.enabled)}
          <label class="field"><span>范围</span><select class="select" id="ndutyScope"><option value="today" ${s.duty.scope === 'today' ? 'selected' : ''}>当日值班</option><option value="week" ${s.duty.scope === 'week' ? 'selected' : ''}>本周值班</option><option value="next" ${s.duty.scope === 'next' ? 'selected' : ''}>下周值班</option></select></label>
          <label class="field"><span>通知时间</span><input class="input" type="time" id="ndutyTime" value="${U.esc(s.duty.time)}" /></label>
          <label class="field"><span>星期</span><div class="check-grid">${WEEKDAYS.map((w, i) => `<label class="check"><input type="checkbox" class="ndutyWeek" value="${i}" ${s.duty.weekdays.includes(i) ? 'checked' : ''} /> ${w}</label>`).join('')}</div></label></div>
          ${chk('ndutyMention', '通知时 @ 下次值班人员', s.duty.mentionNext)}`, 'ndutySave')}
        ${card('日报与提醒', `<div class="check-grid">${chk('ndDigest', '异常工单日报', s.digest.enabled)}${chk('ndResp', '@响应超时', s.digest.responseTimeout)}${chk('ndTransfer', '转派通知', s.digest.transfer)}${chk('ndDocOnline', '知识点上线', s.digest.docOnline)}</div>`, 'ndDigestSave')}`;

      const savePart = async (key, value, msg) => {
        try { await saveConsole('notification', { support: { [key]: value } }, msg); } catch (e) {}
      };
      const bindWh = (btnId, cardKey, list, key, gather) => {
        $(btnId).addEventListener('click', () => addWebhook(cardKey, list, async (msg) => { await savePart(key, gather(), msg); await renderNotify(); }));
        pane.querySelectorAll(`[data-whdel^="${cardKey}|"]`).forEach((b) => b.addEventListener('click', () => {
          const idx = Number(b.getAttribute('data-whdel').split('|')[1]);
          list.splice(idx, 1);
          savePart(key, gather(), 'webhook 已移除').then(() => renderNotify());
        }));
      };
      $('ndSave').addEventListener('click', () => savePart('dispatch', { enabled: $('ndEnabled').checked, people: $('ndPeople').value, webhooks: s.dispatch.webhooks }, '派单通知已保存'));
      bindWh('ndWh', 'dispatch', s.dispatch.webhooks, 'dispatch', () => ({ enabled: $('ndEnabled').checked, people: $('ndPeople').value, webhooks: s.dispatch.webhooks }));
      $('nrSave').addEventListener('click', () => savePart('response', {
        enabled: $('nrEnabled').checked, people: $('nrPeople').value, webhooks: s.response.webhooks,
        thresholdMinutes: Number($('nrThreshold').value), intervalMinutes: Number($('nrInterval').value), maxTimes: Number($('nrTimes').value),
      }, '响应超时通知已保存'));
      $('nuEnabled').addEventListener('change', () => savePart('userResponseTip', { enabled: $('nuEnabled').checked, tip: $('nuTip').value }, '用户提示已保存'));
      $('nuTip').addEventListener('change', () => savePart('userResponseTip', { enabled: $('nuEnabled').checked, tip: $('nuTip').value }, '用户提示已保存'));
      bindWh('nrWh', 'response', s.response.webhooks, 'response', () => ({
        enabled: $('nrEnabled').checked, people: $('nrPeople').value, webhooks: s.response.webhooks,
        thresholdMinutes: Number($('nrThreshold').value), intervalMinutes: Number($('nrInterval').value), maxTimes: Number($('nrTimes').value),
      }));
      $('nxSave').addEventListener('click', () => savePart('resolve', {
        enabled: $('nxEnabled').checked, people: $('nxPeople').value, webhooks: s.resolve.webhooks,
        thresholdMinutes: Number($('nxThreshold').value), intervalMinutes: Number($('nxInterval').value), maxTimes: Number($('nxTimes').value),
      }, '解决超时通知已保存'));
      bindWh('nxWh', 'resolve', s.resolve.webhooks, 'resolve', () => ({
        enabled: $('nxEnabled').checked, people: $('nxPeople').value, webhooks: s.resolve.webhooks,
        thresholdMinutes: Number($('nxThreshold').value), intervalMinutes: Number($('nxInterval').value), maxTimes: Number($('nxTimes').value),
      }));
      $('ndutySave').addEventListener('click', () => savePart('duty', {
        enabled: $('ndutyEnabled').checked, scope: $('ndutyScope').value, time: $('ndutyTime').value,
        weekdays: [...pane.querySelectorAll('.ndutyWeek:checked')].map((x) => Number(x.value)), mentionNext: $('ndutyMention').checked,
      }, '值班通知已保存'));
      $('ndDigestSave').addEventListener('click', () => savePart('digest', {
        enabled: $('ndDigest').checked, responseTimeout: $('ndResp').checked,
        transfer: $('ndTransfer').checked, docOnline: $('ndDocOnline').checked,
      }, '日报与提醒已保存'));
    }

    if (notifyTab === 'user') {
      const u = n.user;
      pane.innerHTML = `
        ${card('未读消息通知', `<div class="config-grid two compact">${chk('nuUnread', '启用未读消息通知', u.unread.enabled)}${num('nuMinutes', '超过多少分钟未读时通知', u.unread.minutes)}</div><p class="hint">会话消息超过设定分钟数仍未读时，向用户发送提醒。</p>`, 'nuSave')}
        ${card('评价卡片通知', `<div class="config-grid two compact">${chk('nvEnabled', '启用邀评通知', u.inviteReview.enabled)}${num('nvMinutes', '结束后多少分钟未评价', u.inviteReview.minutes)}</div>
          <label class="field"><span>Mock 群机器人 webhook</span><input class="input" id="nvHook" value="${U.esc(u.inviteReview.robotWebhook)}" /></label>
          <p class="hint">仅保存虚构地址，不会真实发送。</p>`, 'nvSave')}`;
      $('nuSave').addEventListener('click', async () => {
        try { await saveConsole('notification', { user: { unread: { enabled: $('nuUnread').checked, minutes: Number($('nuMinutes').value) } } }, '未读通知已保存'); } catch (e) {}
      });
      $('nvSave').addEventListener('click', async () => {
        try { await saveConsole('notification', { user: { inviteReview: { enabled: $('nvEnabled').checked, minutes: Number($('nvMinutes').value), robotWebhook: $('nvHook').value } } }, '邀评通知已保存'); } catch (e) {}
      });
    }
  }
  async function renderKnowledge() {
    ensureTenant();
    const d = await consoleData();
    const docs = (await U.api(`/api/admin/docs?tenant=${encodeURIComponent(tenantId)}`)).docs || [];
    $('content').innerHTML = `${pageHead('知识运营', `${U.esc(tenantLabel())} · 知识列表、搜索匹配与热门搜索`)}
      <div class="section-card config-shell">${tabStrip([{ key: 'docs', label: '知识列表' }, { key: 'matches', label: '搜索匹配' }, { key: 'hot', label: '热门搜索' }], knowledgeTab, 'data-ktab')}<div id="ktPane" class="config-pane"></div></div>`;
    bindTabs('data-ktab', knowledgeTab, async (k) => { knowledgeTab = k; await renderKnowledge(); });
    const pane = $('ktPane');
    const docName = (id) => (docs.find((x) => x.id === id) || {}).title || id;

    if (knowledgeTab === 'docs') {
      let q = '';
      const renderDocs = () => {
        const rows = docs.filter((x) => !q || x.title.includes(q) || (x.keywords || []).some((k) => String(k).includes(q)));
        pane.innerHTML = `
          <div class="toolbar" style="justify-content:space-between"><div style="display:flex;gap:8px"><input class="input" id="kDocQ" placeholder="搜索标题 / 关键词" value="${U.esc(q)}" style="max-width:220px" /><button class="btn sm primary" id="kDocSearch">搜索</button></div><button class="btn sm brand" id="kDocManage">管理知识库</button></div>
          <table class="table" style="margin-top:12px"><thead><tr><th>标题</th><th>关键词</th><th>更新时间</th></tr></thead><tbody>
            ${rows.length ? rows.map((x) => `<tr><td><b>${U.esc(x.title)}</b><div class="muted tiny">${U.esc((x.body || '').slice(0, 60))}…</div></td><td>${(x.keywords || []).map((k) => `<span class="tag">${U.esc(k)}</span>`).join(' ')}</td><td class="muted tiny">${x.updatedAt ? U.timeShort(x.updatedAt) : '—'}</td></tr>`).join('') : '<tr><td colspan="3"><div class="empty">没有匹配的知识</div></td></tr>'}
          </tbody></table>`;
        $('kDocManage').addEventListener('click', () => goto('docs'));
        const search = () => { q = $('kDocQ').value.trim(); renderDocs(); };
        $('kDocSearch').addEventListener('click', search);
        $('kDocQ').addEventListener('keydown', (e) => { if (e.key === 'Enter') search(); });
      };
      renderDocs();
    }

    if (knowledgeTab === 'matches') {
      let list = d.knowledgeOps.searchMatches || [];
      const reloadMatches = async () => {
        list = (await consoleData()).knowledgeOps.searchMatches || [];
        return list;
      };
      const persist = async (next, msg) => {
        try {
          await saveConsole('knowledgeOps', { searchMatches: next }, msg);
          await reloadMatches();
          renderMatches();
          return true;
        } catch { return false; }
      };
      const renderMatches = () => {
        pane.innerHTML = `
          <div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">搜索匹配</h3><button class="btn primary" id="kmAdd">新增匹配</button></div>
          <p class="hint">用户搜索关键词时，优先返回指定知识文档。</p>
          <table class="table"><thead><tr><th>关键词</th><th>匹配知识</th><th>状态</th><th style="width:180px">操作</th></tr></thead><tbody>
            ${list.length ? list.map((m) => `<tr><td><b>${U.esc(m.keyword)}</b></td><td>${U.esc(docName(m.docId))}</td>
              <td><span class="badge ${m.enabled ? 'resolved' : ''}">${m.enabled ? '启用' : '停用'}</span></td>
              <td class="row-actions"><button class="btn xs ghost" data-medit="${U.esc(m.id)}">编辑</button><button class="btn xs ghost" data-mtoggle="${U.esc(m.id)}">${m.enabled ? '停用' : '启用'}</button><button class="btn xs danger" data-mdel="${U.esc(m.id)}">删除</button></td></tr>`).join('') : '<tr><td colspan="4"><div class="empty">暂无搜索匹配</div></td></tr>'}
          </tbody></table>`;
        $('kmAdd').addEventListener('click', () => openMatch(null));
        pane.querySelectorAll('[data-medit]').forEach((b) => b.addEventListener('click', () => openMatch(list.find((x) => x.id === b.getAttribute('data-medit')))));
        pane.querySelectorAll('[data-mtoggle]').forEach((b) => b.addEventListener('click', async () => {
          if (b.disabled) return;
          b.disabled = true;
          const m = list.find((x) => x.id === b.getAttribute('data-mtoggle'));
          if (!m) return;
          await persist(list.map((x) => x.id === m.id ? { ...x, enabled: !x.enabled } : x), m.enabled ? '匹配已停用' : '匹配已启用');
        }));
        pane.querySelectorAll('[data-mdel]').forEach((b) => b.addEventListener('click', () => {
          const id = b.getAttribute('data-mdel');
          confirmModal('删除这条搜索匹配？', () => persist(list.filter((x) => x.id !== id), '匹配已删除'));
        }));
      };
      const openMatch = (m) => {
        const isNew = !m;
        const modal = U.openModal(`
          <div class="modal-head"><h3>${isNew ? '新增匹配' : '编辑匹配'}</h3><button class="close-x" data-close>×</button></div>
          <div class="modal-body">
            <label class="field"><span>搜索关键词<b class="require">*</b></span><input class="input" id="kmWord" value="${U.esc(m ? m.keyword : '')}" /></label>
            <label class="field"><span>匹配知识</span><select class="select" id="kmDoc">${docs.map((x) => `<option value="${U.esc(x.id)}" ${m && m.docId === x.id ? 'selected' : ''}>${U.esc(x.title)}</option>`).join('')}</select></label>
            <label class="check"><input type="checkbox" id="kmEnabled" ${!m || m.enabled ? 'checked' : ''} /> 启用</label>
          </div>
          <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="kmSave">保存</button></div>`);
        modal.wrap.querySelector('#kmSave').addEventListener('click', async () => {
          const keyword = modal.wrap.querySelector('#kmWord').value.trim();
          const docId = modal.wrap.querySelector('#kmDoc').value;
          if (!keyword) return U.toast('关键词必填', 'error');
          if (!docId) return U.toast('请选择匹配知识', 'error');
          const item = { id: m ? m.id : `sm_${Date.now()}`, keyword, docId, enabled: modal.wrap.querySelector('#kmEnabled').checked };
          if (!(await persist(isNew ? [...list, item] : list.map((x) => x.id === m.id ? item : x), isNew ? '匹配已新增' : '匹配已保存'))) return;
          modal.close();
        });
      };
      renderMatches();
    }

    if (knowledgeTab === 'hot') {
      let list = d.knowledgeOps.hotSearches || [];
      let blockedOnly = false;
      const renderHot = () => {
        const rows = list.filter((x) => !blockedOnly || x.blocked);
        pane.innerHTML = `
          <div class="toolbar" style="justify-content:space-between"><div style="display:flex;gap:8px;align-items:center"><label class="check"><input type="checkbox" id="khBlocked" ${blockedOnly ? 'checked' : ''} /> 只看已屏蔽</label><span class="muted tiny">共 ${list.length} 个词</span></div><div style="display:flex;gap:8px"><button class="btn sm ghost" id="khRefresh">刷新</button><button class="btn primary" id="khAdd">新增热词</button></div></div>
          <table class="table" style="margin-top:12px"><thead><tr><th>关键词</th><th>搜索次数</th><th>状态</th><th style="width:190px">操作</th></tr></thead><tbody>
            ${rows.length ? rows.map((h) => `<tr><td><b>${U.esc(h.word)}</b></td><td>${h.count}</td>
              <td><span class="badge ${h.blocked ? 'suspended' : 'resolved'}">${h.blocked ? '已屏蔽' : '展示中'}</span></td>
              <td class="row-actions"><button class="btn xs ghost" data-htoggle="${U.esc(h.word)}">${h.blocked ? '解除屏蔽' : '屏蔽'}</button><button class="btn xs danger" data-hdel="${U.esc(h.word)}">删除</button></td></tr>`).join('') : '<tr><td colspan="4"><div class="empty">没有符合条件的词</div></td></tr>'}
          </tbody></table>`;
        const persist = async (next, msg) => {
          try {
            await saveConsole('knowledgeOps', { hotSearches: next }, msg);
            list = (await consoleData()).knowledgeOps.hotSearches || next;
            renderHot();
            return true;
          } catch { return false; }
        };
        $('khBlocked').addEventListener('change', () => { blockedOnly = $('khBlocked').checked; renderHot(); });
        $('khRefresh').addEventListener('click', () => safeRun(renderKnowledge));
        $('khAdd').addEventListener('click', () => {
          const m = U.openModal(`
            <div class="modal-head"><h3>新增热词</h3><button class="close-x" data-close>×</button></div>
            <div class="modal-body"><label class="field"><span>关键词<b class="require">*</b></span><input class="input" id="khWord" /></label><label class="field"><span>初始搜索次数</span><input class="input" type="number" min="0" id="khCount" value="0" /></label><label class="check"><input type="checkbox" id="khBlock" /> 立即屏蔽</label></div>
            <div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="khSave">保存</button></div>`);
          m.wrap.querySelector('#khSave').addEventListener('click', async () => {
            const word = m.wrap.querySelector('#khWord').value.trim();
            if (!word) return U.toast('关键词必填', 'error');
            if (list.some((x) => x.word === word)) return U.toast('该词已存在', 'error');
            const ok = await persist([...list, { word, count: Number(m.wrap.querySelector('#khCount').value) || 0, blocked: m.wrap.querySelector('#khBlock').checked }], '热词已新增');
            if (ok) m.close();
          });
        });
        pane.querySelectorAll('[data-htoggle]').forEach((b) => b.addEventListener('click', async () => {
          const word = b.getAttribute('data-htoggle');
          await persist(list.map((x) => x.word === word ? { ...x, blocked: !x.blocked } : x), list.find((x) => x.word === word).blocked ? '已解除屏蔽' : '已屏蔽');
        }));
        pane.querySelectorAll('[data-hdel]').forEach((b) => b.addEventListener('click', () => {
          const word = b.getAttribute('data-hdel');
          confirmModal(`删除热词「${word}」？`, () => persist(list.filter((x) => x.word !== word), '热词已删除'));
        }));
      };
      renderHot();
    }
  }

  async function renderSystem() {
    ensureTenant();
    const d = await consoleData();
    const sys = d.system;
    $('content').innerHTML = `${pageHead('系统设置', `${U.esc(tenantLabel())} · OpenApi 与消息订阅，默认关闭且不发起真实请求`)}
      <div class="section-card config-shell">${tabStrip([{ key: 'openapi', label: 'OpenApi 设置' }, { key: 'subscribe', label: '消息订阅' }], systemTab, 'data-stab')}<div id="stPane" class="config-pane"></div></div>`;
    bindTabs('data-stab', systemTab, async (k) => { systemTab = k; await renderSystem(); });
    const pane = $('stPane');

    if (systemTab === 'openapi') {
      const o = sys.openApi;
      pane.innerHTML = `
        <h3>OpenApi 设置</h3>
        <label class="check" style="margin-bottom:12px"><input type="checkbox" id="opEnabled" ${o.enabled ? 'checked' : ''} /> 启用 OpenApi</label>
        <div class="config-grid two compact">
          <label class="field"><span>appKey</span><div style="display:flex;gap:6px"><input class="input" id="opKey" value="${U.esc(o.appKey)}" /><button class="btn sm ghost" id="opGenKey">生成</button></div></label>
          <label class="field"><span>appSecret</span><div style="display:flex;gap:6px"><input class="input" id="opSecret" value="${U.esc(o.appSecret)}" /><button class="btn sm ghost" id="opGenSecret">重置</button></div></label>
          <label class="field"><span>回调地址</span><input class="input" id="opCallback" value="${U.esc(o.callbackUrl)}" /></label>
          <label class="field"><span>IP 白名单</span><input class="input" id="opIp" value="${U.esc(o.ipWhitelist)}" placeholder="逗号分隔，留空不限制" /></label>
        </div>
        <p class="hint">演示用 appKey / appSecret 均为虚构值；密钥在页面上脱敏显示，保存不会覆盖未修改的密钥。</p>
        <div class="form-actions"><button class="btn primary" id="opSave">保存 OpenApi 设置</button></div>`;
      $('opGenKey').addEventListener('click', () => { $('opKey').value = `ld_${tenantId}_${Math.random().toString(36).slice(2, 10)}`; U.toast('已生成新的 appKey（需保存）', 'ok'); });
      $('opGenSecret').addEventListener('click', () => { $('opSecret').value = `mock_${Math.random().toString(36).slice(2, 14)}`; U.toast('已生成新的 appSecret（需保存）', 'ok'); });
      $('opSave').addEventListener('click', async () => {
        try {
          await saveConsole('system', { openApi: {
            enabled: $('opEnabled').checked, appKey: $('opKey').value.trim(), appSecret: $('opSecret').value,
            callbackUrl: $('opCallback').value.trim(), ipWhitelist: $('opIp').value.trim(),
          } }, 'OpenApi 设置已保存');
        } catch (e) {}
      });
    }

    if (systemTab === 'subscribe') {
      const s = sys.subscribe;
      const events = ['conversation.created', 'handoff.created', 'conversation.resolved', 'conversation.closed', 'rating.submitted'];
      pane.innerHTML = `
        <h3>消息订阅</h3>
        <label class="check" style="margin-bottom:12px"><input type="checkbox" id="sbEnabled" ${s.enabled ? 'checked' : ''} /> 启用消息订阅</label>
        <div class="field"><span>订阅事件</span><div class="check-grid">${events.map((e) => `<label class="check"><input type="checkbox" class="sbEvent" value="${e}" ${s.events.includes(e) ? 'checked' : ''} /> ${e}</label>`).join('')}</div></div>
        <div class="config-grid two compact"><label class="field"><span>推送地址</span><input class="input" id="sbEndpoint" value="${U.esc(s.endpoint)}" /></label><label class="field"><span>签名密钥</span><input class="input" id="sbSecret" value="${U.esc(s.secret)}" /></label></div>
        <p class="hint">演示只保存配置，不会向该地址发起真实请求。密钥在页面脱敏显示，未修改时保存会保留原值。</p>
        <div class="form-actions"><button class="btn primary" id="sbSave">保存消息订阅</button></div>`;
      $('sbSave').addEventListener('click', async () => {
        try {
          await saveConsole('system', { subscribe: {
            enabled: $('sbEnabled').checked,
            events: [...pane.querySelectorAll('.sbEvent:checked')].map((x) => x.value),
            endpoint: $('sbEndpoint').value.trim(), secret: $('sbSecret').value,
          } }, '消息订阅已保存');
        } catch (e) {}
      });
    }
  }

  const DATAHUB_DETAIL_COLS = {
    createdAt: { label: '创建时间', get: (r) => U.timeFull(r.createdAt) },
    tenantName: { label: '租户', get: (r) => r.tenantName },
    convId: { label: '工单链接', get: (r) => r.id },
    owner: { label: '责任人', get: (r) => r.owner || '—' },
    supporters: { label: '支持者', get: (r) => (r.supporters || []).join('、') || '—' },
    description: { label: '问题描述', get: (r) => r.description },
    rating: { label: '评分', get: (r) => r.rating || '—' },
    score: { label: '服务分', get: (r) => (r.score === null ? '—' : r.score) },
    status: { label: '状态', get: (r) => (U.STATUS[r.status] || {}).label || r.status },
    channel: { label: '渠道', get: (r) => r.channel },
    department: { label: '用户部门', get: (r) => r.department },
    tags: { label: '标签', get: (r) => (r.tags || []).join(' / ') || '—' },
    rounds: { label: '交互轮次', get: (r) => r.rounds },
    responseSec: { label: '首响时长', get: (r) => (r.responseSec === null ? '—' : U.minuteLabel(r.responseSec)) },
    resolveSec: { label: '解决时长', get: (r) => (r.resolveSec === null ? '—' : U.minuteLabel(r.resolveSec)) },
    suspendSec: { label: '挂起时长', get: (r) => U.minuteLabel(r.suspendSec || 0) },
    sourceTenant: { label: '来源租户', get: (r) => r.sourceTenant },
    model: { label: '模型来源', get: (r) => r.model },
    productScore: { label: '产品分', get: (r) => r.productScore || '—' },
    resolved: { label: '是否解决', get: (r) => (r.resolved ? '是' : '否') },
    valid: { label: '有效咨询', get: (r) => (r.valid ? '是' : '否') },
    complaint: { label: '投诉升级', get: (r) => (r.complaint ? '是' : '否') },
    opinion: { label: '舆情', get: (r) => (r.opinion ? '是' : '否') },
    knowledgeCard: { label: '知识卡片', get: (r) => (r.knowledgeCard ? '是' : '否') },
    category: { label: '会话分类', get: (r) => r.category },
    level3: { label: '三级标签', get: (r) => r.level3 },
    form: { label: '提问表单', get: (r) => r.form },
    humanRounds: { label: '人工轮次', get: (r) => r.humanRounds },
    botRounds: { label: '机器人轮次', get: (r) => r.botRounds },
    firstDayResponse: { label: '首日响应', get: (r) => (r.firstDayResponse ? '是' : '否') },
    firstDayClose: { label: '首日关单', get: (r) => (r.firstDayClose ? '是' : '否') },
    secondLine: { label: '二线工单', get: (r) => (r.secondLine ? '是' : '否') },
    lastTransfer: { label: '最后转派', get: (r) => (r.lastTransfer ? U.timeShort(r.lastTransfer) : '—') },
  };

  function loadDetailColumns() {
    try {
      const raw = localStorage.getItem(`ld_datahub_cols_${tenantId}`);
      if (!raw) return detailColumns;
      const arr = JSON.parse(raw);
      const valid = Array.isArray(arr) ? arr.filter((k) => DATAHUB_DETAIL_COLS[k]) : [];
      return valid.length ? valid : detailColumns;
    } catch { return detailColumns; }
  }

  function exportRows(name, headers, rows) {
    const lines = [headers.join(',')].concat(rows.map((r) => r.map((x) => `"${String(x === null || x === undefined ? '' : x).replace(/"/g, '""')}"`).join(',')));
    downloadCsv(name, lines);
  }

  async function renderDatahub() {
    const data = await U.api(`/api/admin/datahub?tenant=${encodeURIComponent(tenantQs())}&days=${datahubDays}`);
    const o = data.overview;
    const max = Math.max(1, ...data.series.map((s) => s.total));
    const bars = data.series.map((s) => `<div class="bar-col"><div class="bar-value">${s.total}</div><div class="bar-wrap"><div class="bar" style="height:${Math.max(3, Math.round((s.total / max) * 100))}%"></div><div class="bar handoff" style="height:${Math.max(2, Math.round((s.human / max) * 100))}%"></div></div><div class="bar-label">${U.esc(s.label)}</div></div>`).join('');
    const metric = (label, value, hint = '') => `<div class="metric"><div class="label">${label}</div><div class="value">${value}</div><div class="hint">${hint}</div></div>`;
    const statusCounts = {};
    for (const r of data.details) statusCounts[r.status] = (statusCounts[r.status] || 0) + 1;
    const tags = {};
    for (const r of data.details) for (const tg of r.tags) tags[tg] = (tags[tg] || 0) + 1;
    const tagList = Object.entries(tags).sort((a, b) => b[1] - a[1]);
    if (detailFilter.status !== 'all' && !statusCounts[detailFilter.status]) detailFilter.status = 'all';
    if (detailFilter.tag && !(detailFilter.tag in tags)) detailFilter.tag = '';

    const primary = [
      { key: 'orders', label: '工单大盘' }, { key: 'smart', label: '智能服务' }, { key: 'portrait', label: '用户画像' },
      { key: 'monitor', label: '实时监控' }, { key: 'product', label: '产品评分' }, { key: 'assessment', label: '人员考核' },
    ];
    $('content').innerHTML = `${pageHead('数据中心', `${U.esc(tenantLabel())} · ${data.range.start} 至 ${data.range.end}，所有页面共用同一份派生数据`, `
      <div class="analytics-tools"><select class="select" id="dhDays">${[7, 14, 30].map((d) => `<option value="${d}" ${d === datahubDays ? 'selected' : ''}>近 ${d} 天</option>`).join('')}</select><button class="btn sm" id="dhReset">重置筛选</button></div>`)}
      <div class="section-card config-shell" style="padding-bottom:6px">${tabStrip(primary, datahubTab, 'data-dhtab')}<div id="dhPane"></div></div>`;
    $('dhDays').addEventListener('change', () => { datahubDays = Number($('dhDays').value); safeRun(renderDatahub); });
    $('dhReset').addEventListener('click', () => { datahubDays = 30; datahubTab = 'orders'; orderTab = 'core'; detailFilter = { q: '', status: 'all', tag: '' }; safeRun(renderDatahub); });
    bindTabs('data-dhtab', datahubTab, async (k) => { datahubTab = k; await renderDatahub(); });
    const pane = $('dhPane');

    if (datahubTab === 'orders') {
      const inner = [{ key: 'core', label: '核心指标' }, { key: 'performance', label: '工单表现' }, { key: 'details', label: '工单明细' },
        { key: 'opinion', label: '舆情工单' }, { key: 'complaint', label: '投诉工单' }, { key: 'bad', label: '差评工单' }];
      pane.innerHTML = `<div style="margin-bottom:12px">${tabStrip(inner, orderTab, 'data-otab')}</div><div id="orderPane"></div>`;
      bindTabs('data-otab', orderTab, async (k) => { orderTab = k; await renderDatahub(); });
      const op = $('orderPane');
      if (orderTab === 'core') {
        op.innerHTML = `
          <div class="metric-grid eight">
            ${metric('工单总数', o.total, '周期内创建')}
            ${metric('有效工单', o.valid, `解决率 ${o.resolveRate}%`)}
            ${metric('有效人工工单', o.validHuman, `机器人拦截 ${data.robot.rate}%`)}
            ${metric('平均响应', U.minuteLabel(o.avgResp), `30 分钟 ${o.within30}%`)}
            ${metric('平均解决', U.minuteLabel(o.avgResolve), `4 小时 ${o.within4h}%`)}
            ${metric('服务满意度', o.satisfaction || '—', '百分比（满分 100）')}
            ${metric('15 分钟响应率', o.within15 + '%', '人工工单')}
            ${metric('2 小时解决率', o.within2h + '%', '人工工单')}
          </div>
          <div class="metric-grid">
            ${metric('搜索条数', data.search.total, '来自知识检索')}
            ${metric('搜索拦截率', data.search.rate + '%', `拦截 ${data.search.blocked} 条`)}
            ${metric('机器人工单数', data.robot.total, '未转人工会话')}
            ${metric('机器人拦截率', data.robot.rate + '%', '机器人直接解决')}
            ${metric('服务分', o.serviceScore, '按星级折算 100 分')}
            ${metric('已结束会话', o.closed, '含已解决')}
          </div>
          <div class="dash-2col">
            <div class="chart-card"><h3>工单趋势</h3><div class="sub">浅蓝为总会话，深蓝为其中人工工单</div><div class="bars">${bars}</div><div class="legend"><span>总会话</span><span class="blue">人工工单</span></div></div>
            <div class="chart-card"><h3>状态构成</h3>${Object.entries(statusCounts).map(([k, v]) => `<div class="mix-row"><span class="mix-label">${U.esc((U.STATUS[k] || {}).label || k)}</span><span class="mix-track"><i style="width:${Math.round((v / Math.max(1, data.details.length)) * 100)}%"></i></span><b>${v}</b></div>`).join('')}</div>
          </div>`;
      }

      if (orderTab === 'performance') {
        const ratingAvg = (key) => {
          const arr = data.details.map((r) => Number(r[key])).filter((n) => Number.isFinite(n) && n > 0);
          return arr.length ? Math.round((arr.reduce((a, b) => a + b, 0) / arr.length) * 10) / 10 : 0;
        };
        const badRate = data.details.filter((r) => r.score !== null && r.score <= 60).length;
        op.innerHTML = `
          <div class="metric-grid eight">
            ${metric('工单状态数量', data.details.length, Object.keys(statusCounts).length + ' 种状态')}
            ${metric('服务满意度', o.satisfaction || '—', '百分比')}
            ${metric('平均服务分', o.serviceScore, '折算 100')}
            ${metric('差评工单', badRate, data.details.length ? Math.round((badRate / data.details.length) * 100) + '%' : '—')}
            ${metric('响应率', o.within30 + '%', '30 分钟内')}
            ${metric('关单率', o.resolveRate + '%', '已结束 / 总量')}
            ${metric('解决率', o.within4h + '%', '4 小时内')}
            ${metric('标签种类', tagList.length, '当前周期')}
          </div>
          <div class="dash-2col">
            <div class="chart-card"><h3>服务 / 产品 / 文档评分</h3><div class="mix-list">
              <div class="mix-row"><span class="mix-label">服务</span><span class="mix-track"><i style="width:${Math.min(100, o.serviceScore)}%"></i></span><b>${o.serviceScore}</b></div>
              <div class="mix-row"><span class="mix-label">产品</span><span class="mix-track"><i style="width:${Math.min(100, ratingAvg('productScore'))}%"></i></span><b>${ratingAvg('productScore')}</b></div>
              <div class="mix-row"><span class="mix-label">文档</span><span class="mix-track"><i style="width:${Math.min(100, o.satisfaction)}%"></i></span><b>${o.satisfaction}</b></div>
            </div></div>
            <div class="chart-card"><h3>标签分类明细</h3><div class="table-card" style="box-shadow:none;border:0"><table><thead><tr><th>标签</th><th>数量</th></tr></thead><tbody>${tagList.slice(0, 10).map(([k, v]) => `<tr><td>${U.esc(k)}</td><td>${v}</td></tr>`).join('') || '<tr><td colspan="2" class="muted">暂无标签</td></tr>'}</tbody></table></div></div>
          </div>`;
      }

      if (orderTab === 'details') {
        const cols = new Set(loadDetailColumns());
        let filtered = data.details.filter((r) => (detailFilter.status === 'all' || r.status === detailFilter.status)
          && (!detailFilter.tag || (r.tags || []).includes(detailFilter.tag))
          && (!detailFilter.q || (r.description + r.owner + r.tenantName + r.id + (r.tags || []).join(' ')).includes(detailFilter.q)));
        const headers = [...cols].map((k) => DATAHUB_DETAIL_COLS[k].label);
        op.innerHTML = `
          <div class="toolbar" style="justify-content:space-between">
            <div style="display:flex;gap:8px;flex-wrap:wrap"><input class="input" id="dhq" placeholder="工单 ID / 描述 / 责任人" value="${U.esc(detailFilter.q)}" style="max-width:220px" />
            <select class="select" id="dhstatus" style="max-width:140px"><option value="all">全部状态</option>${Object.keys(statusCounts).map((k) => `<option value="${k}" ${detailFilter.status === k ? 'selected' : ''}>${U.esc((U.STATUS[k] || {}).label || k)}</option>`).join('')}</select>
            <select class="select" id="dhtag" style="max-width:140px"><option value="">全部标签</option>${tagList.map(([k]) => `<option ${detailFilter.tag === k ? 'selected' : ''}>${U.esc(k)}</option>`).join('')}</select>
            <button class="btn sm" id="dhqGo">查询</button></div>
            <div style="display:flex;gap:8px"><button class="btn sm ghost" id="dhCols">显示列（${cols.size}）</button><button class="btn sm" id="dhExport">导出</button></div>
          </div>
          <div style="overflow-x:auto"><table class="table" style="min-width:${Math.max(760, cols.size * 140)}px"><thead><tr>${headers.map((h) => `<th>${U.esc(h)}</th>`).join('')}</tr></thead><tbody>
            ${filtered.length ? filtered.slice(0, 200).map((r) => `<tr>${[...cols].map((k) => `<td>${k === 'description' ? `<span title="${U.esc(r[k])}">${U.esc(DATAHUB_DETAIL_COLS[k].get(r)).slice(0, 40)}</span>` : U.esc(DATAHUB_DETAIL_COLS[k].get(r))}</td>`).join('')}</tr>`).join('') : `<tr><td colspan="${headers.length}"><div class="empty">没有符合条件的工单</div></td></tr>`}
          </tbody></table></div>
          <p class="muted tiny" style="margin-top:8px">共 ${filtered.length} 条，最多显示 200 条；显示列偏好保存在当前租户的 localStorage。</p>`;
        const query = () => { detailFilter = { q: $('dhq').value.trim(), status: $('dhstatus').value, tag: $('dhtag').value }; renderDatahub(); };
        $('dhqGo').addEventListener('click', query);
        $('dhq').addEventListener('keydown', (e) => { if (e.key === 'Enter') query(); });
        $('dhstatus').addEventListener('change', query);
        $('dhtag').addEventListener('change', query);
        $('dhExport').addEventListener('click', () => exportRows(`datahub-details-${tenantId}-${data.range.end}.csv`, headers, filtered.map((r) => [...cols].map((k) => DATAHUB_DETAIL_COLS[k].get(r))) ));
        $('dhCols').addEventListener('click', () => {
          const m = U.openModal(`<div class="modal-head"><h3>配置显示列</h3><button class="close-x" data-close>×</button></div><div class="modal-body"><div class="check-grid">${Object.entries(DATAHUB_DETAIL_COLS).map(([k, v]) => `<label class="check"><input type="checkbox" class="dhCol" value="${k}" ${cols.has(k) ? 'checked' : ''} /> ${v.label}</label>`).join('')}</div></div><div class="modal-foot equal"><button class="btn ghost" data-close>取消</button><button class="btn primary" id="dhColSave">保存显示列</button></div>`);
          m.wrap.querySelector('#dhColSave').addEventListener('click', () => {
            const next = [...m.wrap.querySelectorAll('.dhCol:checked')].map((x) => x.value);
            if (!next.length) return U.toast('至少保留一列', 'error');
            detailColumns = next;
            localStorage.setItem(`ld_datahub_cols_${tenantId}`, JSON.stringify(next));
            m.close(); U.toast('显示列已保存', 'ok'); renderDatahub();
          });
        });
      }

      if (orderTab === 'opinion') {
        const handled = data.opinions.filter((x) => ['CLOSED', 'RESOLVED'].includes(x.status)).length;
        const byAgent = {};
        for (const x of data.opinions) byAgent[x.claimer || '未认领'] = (byAgent[x.claimer || '未认领'] || 0) + 1;
        op.innerHTML = `
          <div class="metric-grid"><div class="metric"><div class="label">舆情工单</div><div class="value">${data.opinions.length}</div><div class="hint">标签包含“舆情”</div></div>
            ${metric('舆情率', data.details.length ? Math.round((data.opinions.length / data.details.length) * 100) + '%' : '0%', '占周期工单')}
            ${metric('处理率', data.opinions.length ? Math.round((handled / data.opinions.length) * 100) + '%' : '—', `已处理 ${handled}`)}
            ${metric('未处理', data.opinions.length - handled, '需关注')}
          </div>
          <div class="dash-2col"><div class="chart-card"><h3>支持者统计</h3>${Object.entries(byAgent).map(([k, v]) => `<div class="mix-row"><span class="mix-label">${U.esc(k)}</span><span class="mix-track"><i style="width:${Math.round((v / Math.max(1, data.opinions.length)) * 100)}%"></i></span><b>${v}</b></div>`).join('') || '<div class="muted small">暂无舆情工单</div>'}</div>
          <div class="table-card"><div class="table-head"><h3>舆情明细</h3><span class="muted small">${data.opinions.length} 条</span></div><table><thead><tr><th>工单 ID</th><th>类型</th><th>舆情时间</th><th>认领人</th><th>状态</th><th>有效</th></tr></thead><tbody>${data.opinions.map((x) => `<tr><td class="mono tiny">${U.esc(x.id)}</td><td>${U.esc(x.type)}</td><td>${U.timeShort(x.at)}</td><td>${U.esc(x.claimer) || '—'}</td><td>${U.esc((U.STATUS[x.status] || {}).label || x.status)}</td><td>${x.valid ? '是' : '否'}</td></tr>`).join('') || '<tr><td colspan="6"><div class="empty">暂无舆情工单</div></td></tr>'}</tbody></table></div></div>`;
      }

      if (orderTab === 'complaint') {
        const byAgent = {};
        for (const d of data.details) if (d.complaint) byAgent[d.owner || '未分配'] = (byAgent[d.owner || '未分配'] || 0) + 1;
        op.innerHTML = `
          <div class="metric-grid">
            ${metric('投诉总数', data.complaints.length, '标签包含“投诉”')}
            ${metric('投诉率', data.details.length ? Math.round((data.complaints.length / data.details.length) * 100) + '%' : '0%', '占周期工单')}
            ${metric('升级投诉', data.complaints.filter((x) => ['P1', 'P2'].includes(x.level)).length, 'P1 / P2')}
            ${metric('涉及支持者', Object.keys(byAgent).length, '按责任人统计')}
          </div>
          <div class="toolbar" style="justify-content:space-between"><div class="chart-card" style="flex:1"><h3>支持者投诉统计</h3>${Object.entries(byAgent).map(([k, v]) => `<div class="mix-row"><span class="mix-label">${U.esc(k)}</span><span class="mix-track"><i style="width:${Math.round((v / Math.max(1, data.complaints.length)) * 100)}%"></i></span><b>${v}</b></div>`).join('') || '<div class="muted small">暂无投诉</div>'}</div>
          <div class="table-card" style="flex:1.4"><div class="table-head"><h3>投诉明细</h3><button class="btn sm" id="dcExport">导出</button></div><div style="overflow-x:auto"><table><thead><tr><th>工单 ID</th><th>投诉时间</th><th>类型</th><th>备注</th><th>上升级别</th><th>受理人</th><th>升级时间</th></tr></thead><tbody>${data.complaints.map((x) => `<tr><td class="mono tiny">${U.esc(x.id)}</td><td>${U.timeShort(x.at)}</td><td>${U.esc(x.type)}</td><td>${U.esc(x.note)}</td><td>${U.esc(x.level)}</td><td>${U.esc(x.receiver) || '—'}</td><td>${U.timeShort(x.escalateAt)}</td></tr>`).join('') || '<tr><td colspan="7"><div class="empty">暂无投诉</div></td></tr>'}</tbody></table></div></div></div>`;
        $('dcExport')?.addEventListener('click', () => exportRows(`complaints-${tenantId}-${data.range.end}.csv`, ['工单ID', '投诉时间', '类型', '备注', '级别', '受理人', '升级时间'], data.complaints.map((x) => [x.id, x.at, x.type, x.note, x.level, x.receiver, x.escalateAt])));
      }

      if (orderTab === 'bad') {
        op.innerHTML = `
          <div class="metric-grid">
            ${metric('差评工单', data.badReviews.length, '任一评分低于阈值')}
            ${metric('差评率', data.details.length ? Math.round((data.badReviews.length / data.details.length) * 100) + '%' : '0%', '占周期工单')}
            ${metric('服务差评', data.badReviews.filter((x) => Number.isFinite(Number(x.service))).length, '服务评分低')}
            ${metric('产品差评', data.badReviews.filter((x) => Number.isFinite(Number(x.product))).length, '产品评分低')}
          </div>
          <div class="table-card"><div class="table-head"><h3>差评明细</h3><span class="muted small">仅展示已评价会话</span></div><table><thead><tr><th>工单 ID</th><th>时间</th><th>服务</th><th>产品</th><th>文档</th><th>备注</th><th>责任人</th></tr></thead><tbody>${data.badReviews.map((x) => `<tr><td class="mono tiny">${U.esc(x.id)}</td><td>${U.timeShort(x.at)}</td><td>${x.service ?? '—'}</td><td>${x.product ?? '—'}</td><td>${x.document ?? '—'}</td><td>${U.esc(x.comment) || '—'}</td><td>${U.esc(x.owner) || '—'}</td></tr>`).join('') || '<tr><td colspan="7"><div class="empty">暂无差评</div></td></tr>'}</tbody></table></div>`;
      }
    }

    if (datahubTab === 'smart') {
      const inner = [{ key: 'cutout', label: '搜索拦截数据' }, { key: 'search', label: '搜索数据明细' }, { key: 'cards', label: '知识卡片' }];
      pane.innerHTML = `<div style="margin-bottom:12px">${tabStrip(inner, smartTab, 'data-stab2')}</div><div id="smartPane"></div>`;
      bindTabs('data-stab2', smartTab, async (k) => { smartTab = k; await renderDatahub(); });
      const sp = $('smartPane');
      if (smartTab === 'cutout') {
        sp.innerHTML = `<div class="metric-grid">
          ${metric('搜索量', data.search.total, '网页 + 群聊')}
          ${metric('拦截量', data.search.blocked, '未返回有效结果')}
          ${metric('搜索拦截率', data.search.rate + '%', '拦截 / 搜索')}
          ${metric('机器人拦截率', data.robot.rate + '%', '机器人工单 / 总量')}
          ${metric('知识卡片使用', data.knowledgeCards.reduce((a, x) => a + x.uses, 0), '引用次数')}
          ${metric('热门知识', data.knowledgeCards.length, '被引用文档数')}
        </div><div class="chart-card"><h3>搜索与人工趋势</h3><div class="sub">浅蓝总会话，深蓝人工工单</div><div class="bars">${bars}</div><div class="legend"><span>总会话</span><span class="blue">人工工单</span></div></div>`;
      }
      if (smartTab === 'search') {
        sp.innerHTML = `<div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">搜索数据明细</h3><button class="btn sm" id="dsExport">导出</button></div>
          <div style="overflow-x:auto"><table class="table" style="min-width:980px"><thead><tr><th>日期</th><th>搜索内容</th><th>返回内容</th><th>是否点击</th><th>点击标题</th><th>类型</th><th>用户</th><th>渠道</th><th>租户</th><th>部门</th></tr></thead><tbody>
          ${data.searchRows.map((x) => `<tr><td>${U.esc(x.date)}</td><td>${U.esc(x.query)}</td><td>${U.esc(x.returned)}</td><td>${x.clicked ? '是' : '否'}</td><td>${U.esc(x.clickTitle)}</td><td>${U.esc(x.clickType)}</td><td>${U.esc(x.user)}</td><td>${U.esc(x.channel)}</td><td>${U.esc(x.tenantName)}</td><td>${U.esc(x.department)}</td></tr>`).join('') || '<tr><td colspan="10"><div class="empty">暂无搜索数据</div></td></tr>'}
          </tbody></table></div>`;
        $('dsExport')?.addEventListener('click', () => exportRows(`search-${tenantId}-${data.range.end}.csv`, ['日期', '搜索内容', '返回内容', '是否点击', '点击标题', '类型', '用户', '渠道', '租户', '部门'], data.searchRows.map((x) => [x.date, x.query, x.returned, x.clicked ? '是' : '否', x.clickTitle, x.clickType, x.user, x.channel, x.tenantName, x.department])));
      }
      if (smartTab === 'cards') {
        sp.innerHTML = `<div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">知识卡片</h3><button class="btn sm" id="dkExport">导出</button></div>
          <table class="table"><thead><tr><th>标题</th><th>分类</th><th>知识点链接</th><th>使用次数</th><th>创建时间</th></tr></thead><tbody>
          ${data.knowledgeCards.map((x) => `<tr><td><b>${U.esc(x.title)}</b></td><td>${U.esc(x.category)}</td><td class="mono tiny">${U.esc(x.link)}</td><td>${x.uses}</td><td>${U.timeShort(x.createdAt)}</td></tr>`).join('') || '<tr><td colspan="5"><div class="empty">暂无知识卡片引用</div></td></tr>'}
          </tbody></table>`;
        $('dkExport')?.addEventListener('click', () => exportRows(`knowledge-cards-${tenantId}-${data.range.end}.csv`, ['标题', '分类', '链接', '使用次数', '创建时间'], data.knowledgeCards.map((x) => [x.title, x.category, x.link, x.uses, x.createdAt])));
      }
    }

    if (datahubTab === 'portrait') {
      const barsFor = (list, title) => {
        const mx = Math.max(1, ...list.map((x) => x.count));
        return `<div class="chart-card"><h3>${title}</h3>${list.map((x) => `<div class="mix-row"><span class="mix-label">${U.esc(x.name)}</span><span class="mix-track"><i style="width:${Math.round((x.count / mx) * 100)}%"></i></span><b>${x.count}</b></div>`).join('')}</div>`;
      };
      pane.innerHTML = `<div class="metric-grid">
        ${metric('提问数据', data.portrait.asks, '访客与人工交互轮次')}
        ${metric('搜索数据', data.portrait.searches, '知识检索次数')}
        ${metric('覆盖部门', data.portrait.departments.length, '一级部门')}
        ${metric('活跃时段', data.portrait.hours.slice().sort((a, b) => b.count - a.count)[0]?.hour || '—', '提问最多')}
      </div><div class="dash-2col">${barsFor(data.portrait.departments, '一级部门分布')}${barsFor(data.portrait.tenures, '入职年限分布')}</div>
      <div class="chart-card"><h3>咨询时段分布</h3><div class="bars">${(() => { const mx = Math.max(1, ...data.portrait.hours.map((x) => x.count)); return data.portrait.hours.map((x) => `<div class="bar-col"><div class="bar-value">${x.count}</div><div class="bar-wrap"><div class="bar" style="height:${Math.max(3, Math.round((x.count / mx) * 100))}%"></div></div><div class="bar-label">${U.esc(x.hour)}</div></div>`).join(''); })()}</div></div>`;
    }

    if (datahubTab === 'monitor') {
      const inner = [{ key: 'supporters', label: '支持者' }, { key: 'conversations', label: '工单' }];
      pane.innerHTML = `<div style="margin-bottom:12px">${tabStrip(inner, monitorTab, 'data-mtab')}</div><div id="monitorPane"></div>`;
      bindTabs('data-mtab', monitorTab, async (k) => { monitorTab = k; await renderDatahub(); });
      const mp = $('monitorPane');
      if (monitorTab === 'supporters') {
        mp.innerHTML = `<div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">支持者实时监控</h3><button class="btn sm ghost" id="dmRefresh">手动刷新</button></div>
          <table class="table"><thead><tr><th>支持者</th><th>状态</th><th>在线</th><th>进行中</th><th>今日工单</th><th>服务时长</th><th>满意度</th><th>投诉升级</th><th>质检分</th></tr></thead><tbody>
          ${data.monitor.supporters.map((x) => `<tr><td><span class="strong">${U.esc(x.name)}</span><div class="sub">${U.esc(x.team)}${tenantId === 'all' ? ' · ' + U.esc(x.tenantName) : ''}</div></td>
          <td><span class="badge status-${x.status}"><span class="badge-dot"></span>${({ online: '在线', break: '小休', offline: '离线' })[x.status]}</span></td><td>${x.online ? '是' : '否'}</td><td>${x.open}</td><td>${x.handled}</td><td>${x.serviceHours}h</td><td>${x.satisfaction || '—'}</td><td>${x.complaints}</td><td>${x.inspection}</td></tr>`).join('')}
          </tbody></table>`;
        $('dmRefresh')?.addEventListener('click', () => { U.toast('已刷新演示数据', 'ok'); renderDatahub(); });
      }
      if (monitorTab === 'conversations') {
        mp.innerHTML = `<div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">工单实时监控</h3><button class="btn sm ghost" id="dmRefresh2">手动刷新</button></div>
          <div style="overflow-x:auto"><table class="table" style="min-width:960px"><thead><tr><th>工单链接</th><th>问题描述</th><th>责任人</th><th>状态</th><th>创建时间</th><th>处理时长</th><th>满意度</th><th>是否升级</th><th>租户</th></tr></thead><tbody>
          ${data.monitor.conversations.map((x) => `<tr><td class="mono tiny">${U.esc(x.id)}</td><td>${U.esc(x.description)}</td><td>${U.esc(x.owner)}</td><td>${U.esc((U.STATUS[x.status] || {}).label || x.status)}</td><td>${U.timeShort(x.createdAt)}</td><td>${U.minuteLabel(x.durationSec)}</td><td>${x.satisfaction ?? '—'}</td><td>${x.escalated ? '是' : '否'}</td><td>${U.esc(x.tenantName)}</td></tr>`).join('') || '<tr><td colspan="9"><div class="empty">暂无进行中的工单</div></td></tr>'}
          </tbody></table></div>`;
        $('dmRefresh2')?.addEventListener('click', () => { U.toast('已刷新演示数据', 'ok'); renderDatahub(); });
      }
    }

    if (datahubTab === 'product') {
      const scores = data.productScores.map((x) => x.score);
      const avgScore = scores.length ? Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10 : 0;
      const bad = data.productScores.filter((x) => x.score <= 2).length;
      pane.innerHTML = `<div class="toolbar" style="justify-content:space-between"><div class="metric-grid" style="flex:1;margin:0">
        ${metric('产品评分', avgScore || '—', '平均分')}
        ${metric('评价数量', data.productScores.length, '仅已评价会话')}
        ${metric('差评数量', bad, '2 星及以下')}
        ${metric('已解决占比', data.productScores.length ? Math.round((data.productScores.filter((x) => x.resolved).length / data.productScores.length) * 100) + '%' : '—', '评价时选择已解决')}
      </div><button class="btn sm" id="dpExport">导出</button></div>
      <table class="table"><thead><tr><th>提交时间</th><th>提交人</th><th>提交页面</th><th>评分</th><th>评价内容</th></tr></thead><tbody>
      ${data.productScores.map((x) => `<tr><td>${U.timeShort(x.at)}</td><td>${U.esc(x.user)}</td><td>${U.esc(x.page)}</td><td>${x.score}</td><td>${U.esc(x.content)}</td></tr>`).join('') || '<tr><td colspan="5"><div class="empty">暂无产品评分</div></td></tr>'}
      </tbody></table>`;
      $('dpExport')?.addEventListener('click', () => exportRows(`product-scores-${tenantId}-${data.range.end}.csv`, ['提交时间', '提交人', '提交页面', '评分', '评价内容'], data.productScores.map((x) => [x.at, x.user, x.page, x.score, x.content])));
    }

    if (datahubTab === 'assessment') {
      pane.innerHTML = `<div class="toolbar" style="justify-content:space-between"><h3 style="margin:0">人员考核</h3><button class="btn sm" id="daExport">导出</button></div>
        <div style="overflow-x:auto"><table class="table" style="min-width:1080px"><thead><tr><th>工单责任人</th><th>工单规模</th><th>进行中</th><th>服务满意度</th><th>差评率</th><th>解决率</th><th>一线解决率</th><th>15 分钟响应</th><th>30 分钟响应</th><th>2 小时解决</th><th>4 小时解决</th><th>服务分</th><th>平均响应</th><th>平均解决</th><th>平均挂起</th></tr></thead><tbody>
        ${data.assessment.map((x) => `<tr><td><b>${U.esc(x.name)}</b><div class="sub">${U.esc(x.team)}</div></td><td>${x.scale}</td><td>${x.open}</td><td>${x.satisfaction || '—'}</td><td>${x.scale ? Math.round((x.complaints / x.scale) * 100) + '%' : '—'}</td><td>${x.resolveRate}%</td><td>${x.firstLineResolve}%</td><td>${x.within15}%</td><td>${x.within30}%</td><td>${x.within2h}%</td><td>${x.within4h}%</td><td>${x.satisfaction || '—'}</td><td>${U.minuteLabel(x.avgResp)}</td><td>${U.minuteLabel(x.avgResolve)}</td><td>${U.minuteLabel(x.suspendAvg)}</td></tr>`).join('') || '<tr><td colspan="15"><div class="empty">暂无客服数据</div></td></tr>'}
        </tbody></table></div>`;
      $('daExport')?.addEventListener('click', () => exportRows(`assessment-${tenantId}-${data.range.end}.csv`, ['责任人', '工单规模', '进行中', '满意度', '解决率', '15分钟响应', '30分钟响应', '2小时解决', '4小时解决', '平均响应', '平均解决'], data.assessment.map((x) => [x.name, x.scale, x.open, x.satisfaction, x.resolveRate, x.within15, x.within30, x.within2h, x.within4h, x.avgResp, x.avgResolve])));
    }
  }

  boot();
  // export nothing; the file is the page controller
  window.__adminState = { get tenantId() { return tenantId; }, get section() { return section; } };
})();
