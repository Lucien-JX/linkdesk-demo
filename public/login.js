(() => {
  const $ = (id) => document.getElementById(id);
  const U = window.UIDesk;
  const params = new URLSearchParams(location.search);
  const roleParam = params.get('role');
  let role = roleParam === 'admin' ? 'admin' : roleParam === 'tenantAdmin' ? 'tenantAdmin' : 'agent';
  let tenants = [];

  function setRole(r) {
    role = r;
    document.querySelectorAll('.role-tabs button').forEach((b) => b.classList.toggle('active', b.dataset.role === r));
    $('agentFields').classList.toggle('hidden', r === 'admin');
    $('adminFields').classList.toggle('hidden', r !== 'admin');
    $('loginError').textContent = '';
  }

  function fillAgents() {
    const t = tenants.find((x) => x.id === $('loginTenant').value) || tenants[0];
    const sel = $('loginAgent');
    sel.innerHTML = (t && t.agents || []).map((a) => `<option value="${U.esc(a.id)}">${U.esc(a.name)} · ${U.esc(a.team)}</option>`).join('');
  }

  async function boot() {
    try {
      const data = await U.api('/api/public/tenants');
      tenants = data.tenants || [];
    } catch (e) {
      $('loginError').textContent = '加载租户失败：' + e.message;
      return;
    }
    $('loginTenant').innerHTML = tenants.map((t) => `<option value="${U.esc(t.id)}">${U.esc(t.name)}</option>`).join('');
    $('loginTenant').addEventListener('change', fillAgents);
    fillAgents();

    setRole(role);
    document.querySelectorAll('.role-tabs button').forEach((b) => b.addEventListener('click', () => setRole(b.dataset.role)));

    if (params.get('tenant')) {
      const wanted = params.get('tenant');
      if (tenants.some((t) => t.id === wanted)) $('loginTenant').value = wanted;
      else $('loginError').textContent = `未知租户 ${wanted}，已回退到 ${tenants[0] ? tenants[0].name : '默认租户'}`;
    }
    fillAgents();
    if (params.get('agent')) $('loginAgent').value = params.get('agent');
    if (params.get('pin')) {
      if (role === 'admin') $('adminPin').value = params.get('pin');
      else $('loginPin').value = params.get('pin');
    }
    if (params.get('auto') === '1') {
      // demo convenience: allow screenshots / deep links to sign in
      setTimeout(login, 80);
    }
  }

  async function login() {
    $('loginError').textContent = '';
    if (role !== 'admin' && (!$('loginTenant').value || !$('loginAgent').value)) {
      $('loginError').textContent = '请选择租户与成员账号';
      return;
    }
    const btn = $('loginBtn');
    U.busy(btn, true, '进入中');
    try {
      if (role === 'agent') {
        await U.api('/api/login', {
          method: 'POST',
          body: { role: 'agent', tenantId: $('loginTenant').value, agentId: $('loginAgent').value, pin: $('loginPin').value.trim() },
        });
        location.href = '/agent.html';
      } else if (role === 'tenantAdmin') {
        await U.api('/api/login', {
          method: 'POST',
          body: { role: 'tenantAdmin', tenantId: $('loginTenant').value, agentId: $('loginAgent').value, pin: $('loginPin').value.trim() },
        });
        location.href = '/admin.html';
      } else {
        await U.api('/api/login', { method: 'POST', body: { role: 'admin', pin: $('adminPin').value.trim() } });
        location.href = '/admin.html';
      }
    } catch (e) {
      $('loginError').textContent = e.message;
    } finally {
      U.busy(btn, false);
    }
  }

  $('loginBtn').addEventListener('click', login);
  $('loginPin').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
  $('adminPin').addEventListener('keydown', (e) => { if (e.key === 'Enter') login(); });
  boot();
})();
