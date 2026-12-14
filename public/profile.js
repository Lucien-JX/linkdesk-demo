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

  const COLORS = ['#2f6fed', '#4a86f7', '#2e9e6b', '#8b7fd6', '#c04a43', '#5b6b82'];
  let me = null;
  let palette = COLORS.slice();
  let selectedColor = COLORS[0];

  async function boot() {
    try {
      me = await U.api('/api/agent/me');
    } catch (e) {
      if (e.status === 401) { location.href = '/login.html?role=agent'; return; }
      U.toast(e.message, 'error');
      return;
    }
    bind();
    render();
  }

  function bind() {
    $('pNickname').addEventListener('input', updatePreview);
    $('saveProfile').addEventListener('click', saveProfile);
    $('saveNotify').addEventListener('click', saveNotify);
    $('pNotify').addEventListener('change', async (e) => {
      if (e.target.checked && 'Notification' in window && Notification.permission === 'default') {
        try {
          const perm = await Notification.requestPermission();
          if (perm !== 'granted') U.toast('浏览器通知权限未开启，仅保留站内提示', '');
        } catch {}
      }
    });
    $('pOnline').addEventListener('change', toggleOnline);
    $('logoutBtn').addEventListener('click', async () => {
      await U.api('/api/logout', { method: 'POST', body: { role: 'agent' } }).catch(() => {});
      location.href = '/login.html?role=agent';
    });
  }

  function render() {
    const p = me.profile || {};
    $('topTenant').textContent = `${me.tenant.name} · 个人设置`;
    $('topAgent').textContent = `${p.nickname || me.agent.name} · ${me.agent.team}`;
    $('pNickname').value = p.nickname || me.agent.name;
    $('pPhone').value = p.phone || '';
    $('pSound').checked = p.sound !== false;
    $('pFlash').checked = p.flash !== false;
    $('pNotify').checked = !!p.browserNotify;
    $('pOnline').checked = !!me.agent.online;
    selectedColor = p.avatarColor || me.agent.avatarColor || COLORS[0];
    palette = COLORS.slice();
    if (!palette.includes(selectedColor)) palette.unshift(selectedColor);
    renderColors();
    updatePreview();
    updateStatusNote();
  }

  function renderColors() {
    $('colorList').innerHTML = palette.map((c) => `
      <button type="button" class="profile-color ${c === selectedColor ? 'active' : ''}" data-color="${U.esc(c)}"
        style="background:${U.esc(c)}" title="${U.esc(c)}" aria-label="选择头像颜色 ${U.esc(c)}"></button>`).join('');
    $('colorList').querySelectorAll('[data-color]').forEach((b) => b.addEventListener('click', () => {
      selectedColor = b.dataset.color;
      renderColors();
      updatePreview();
    }));
  }

  function updatePreview() {
    const name = $('pNickname').value.trim() || me.agent.name;
    $('avatarPreview').textContent = Array.from(String(name))[0] || '?';
    $('avatarPreview').style.background = selectedColor;
    $('previewName').textContent = name;
    $('previewTeam').textContent = `${me.agent.team} · ${me.tenant.name}`;
  }

  function updateStatusNote() {
    const d = me.duty;
    const base = me.agent.online ? '当前为在线接待状态' : '当前为离线状态';
    if (!d) { $('statusNote').textContent = base; return; }
    if (d.covered) {
      const names = (d.agents || []).map((a) => a.name + (a.online ? '(在线)' : '(离线)')).join('、') || '无值班人';
      $('statusNote').textContent = `${base} · 值班 ${d.window} · ${names}`;
    } else {
      $('statusNote').textContent = `${base} · 非值班时间${d.next ? '，下次 ' + d.next : ''}`;
    }
  }

  async function saveProfile() {
    const nickname = $('pNickname').value.trim();
    if (nickname.length < 2) return U.toast('昵称至少 2 个字符', 'error');
    const btn = $('saveProfile');
    U.busy(btn, true, '保存中');
    try {
      const r = await U.api('/api/agent/profile', { method: 'PUT', body: {
        nickname,
        phone: $('pPhone').value.trim(),
        avatarColor: selectedColor,
      } });
      me.profile = r.profile;
      me.agent = r.agent;
      $('topAgent').textContent = `${r.profile.nickname} · ${r.agent.team}`;
      U.toast('个人信息已保存', 'ok');
    } catch (e) {
      U.toast(e.message, 'error');
    } finally {
      U.busy(btn, false);
    }
  }

  async function saveNotify() {
    const btn = $('saveNotify');
    U.busy(btn, true, '保存中');
    try {
      const r = await U.api('/api/agent/profile', { method: 'PUT', body: {
        sound: $('pSound').checked,
        flash: $('pFlash').checked,
        browserNotify: $('pNotify').checked,
      } });
      me.profile = r.profile;
      U.toast('提醒设置已保存', 'ok');
    } catch (e) {
      U.toast(e.message, 'error');
    } finally {
      U.busy(btn, false);
    }
  }

  async function toggleOnline(e) {
    const online = e.target.checked;
    try {
      await U.api('/api/agent/status', { method: 'PUT', body: { online } });
      me.agent.online = online;
      updateStatusNote();
      U.toast(online ? '已切换为在线接待' : '已切换为离线', 'ok');
    } catch (err) {
      e.target.checked = !online;
      U.toast(err.message, 'error');
    }
  }

  boot();
})();
