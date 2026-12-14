import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, startChrome, findChrome, sleep, waitFor, loginAdmin, loginAgent, pinFor, createConversation } from './helpers.mjs';

const hasChrome = !!findChrome();

async function withEnv(fn) {
  const srv = await startServer();
  const chrome = await startChrome();
  try {
    const out = await fn(srv, chrome);
    assert.deepEqual(chrome.errors(), [], '页面不应出现未捕获异常');
    return out;
  } finally {
    await chrome.close();
    srv.stop();
  }
}

async function bootVisitorAndStart(chrome, base, name) {
  await chrome.navigate(base + '/', { wait: 1200 });
  const started = await chrome.ev(`(async () => {
    for (let i = 0; i < 80; i++) {
      if (document.querySelectorAll('#tenantSwitch select').length) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    const start = document.getElementById('startPanel');
    if (start && start.style.display !== 'none') {
      document.getElementById('visitorName').value = ${JSON.stringify(name)};
      document.getElementById('startBtn').click();
    }
    for (let i = 0; i < 100; i++) {
      if (!document.getElementById('input').disabled) break;
      await new Promise((r) => setTimeout(r, 250));
    }
    return { id: localStorage.getItem('ld_conv'), token: localStorage.getItem('ld_token'), enabled: !document.getElementById('input').disabled };
  })()`);
  assert.ok(started.enabled && started.id, '访客会话应创建成功');
  return started;
}

test('访客贴图：Ctrl+V 截图生成缩略图并可发送', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootVisitorAndStart(chrome, srv.base, '贴图用例');
    const pasted = await chrome.ev(`(async () => {
      const canvas = document.createElement('canvas');
      canvas.width = 320; canvas.height = 180;
      const g = canvas.getContext('2d');
      g.fillStyle = '#f6f7f9'; g.fillRect(0, 0, 320, 180);
      g.fillStyle = '#334155'; g.font = '20px sans-serif'; g.fillText('PASTE TEST', 40, 90);
      const blob = await new Promise((r) => canvas.toBlob(r, 'image/png'));
      const file = new File([blob], 'image.png', { type: 'image/png' });
      const dt = new DataTransfer();
      dt.items.add(file);
      const e = new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true });
      document.getElementById('input').dispatchEvent(e);
      await new Promise((r) => setTimeout(r, 300));
      return { prevented: e.defaultPrevented, thumbs: document.querySelectorAll('#attachPreview .attach-thumb').length };
    })()`);
    assert.equal(pasted.prevented, true, '含图片的粘贴应阻止默认行为');
    assert.equal(pasted.thumbs, 1, '应出现 1 个缩略图');

    const sent = await chrome.ev(`(async () => {
      document.getElementById('input').value = '这是粘贴的截图';
      document.getElementById('sendBtn').click();
      const t0 = performance.now();
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          if (document.querySelectorAll('#chatBody .msg.visitor img').length) { clearInterval(iv); resolve(); }
          if (performance.now() - t0 > 6000) { clearInterval(iv); resolve(); }
        }, 100);
      });
      const img = document.querySelector('#chatBody .msg.visitor img');
      return { src: img ? img.src : '', w: img ? img.naturalWidth : 0, thumbs: document.querySelectorAll('#attachPreview .attach-thumb').length };
    })()`);
    assert.ok(sent.src.includes('/uploads/'), '消息里应显示已上传图片');
    assert.ok(sent.src.includes('token='), '访客端附件 URL 应带会话 token');
    assert.equal(sent.w, 320, '带 token 的附件应真实渲染出来');
    assert.equal(sent.thumbs, 0, '发送后待发附件应清空');

    const r = await fetch(sent.src);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get('content-type'), 'image/png');
    const anon = await fetch(sent.src.replace(/([?&])token=[^&]*/, '$1token=bad'));
    assert.equal(anon.status, 403, 'token 不对时附件不可读');
  });
});

test('SSE 不通时访客也能自动对账补齐 AI 回复与新消息', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.call('Page.addScriptToEvaluateOnNewDocument', {
      source: 'window.EventSource = class { constructor(){ this.readyState = 0; window.__fakeES = this; } close(){} addEventListener(){} };',
    });
    const started = await bootVisitorAndStart(chrome, srv.base, '对账用例');
    const fake = await chrome.ev('!!window.__fakeES');
    assert.ok(fake, '用例应在 SSE 被替换的环境下运行');

    const reply = await chrome.ev(`(async () => {
      const t0 = performance.now();
      document.getElementById('input').value = '发布流程是什么？';
      document.getElementById('sendBtn').click();
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          if (document.querySelectorAll('#chatBody .msg.bot, #chatBody .msg.ai').length >= 2) { clearInterval(iv); resolve(); }
          if (performance.now() - t0 > 12000) { clearInterval(iv); resolve(); }
        }, 100);
      });
      return { ms: Math.round(performance.now() - t0), bots: document.querySelectorAll('#chatBody .msg.bot, #chatBody .msg.ai').length };
    })()`);
    assert.ok(reply.bots >= 2, 'AI 回复应通过快照对账出现');
    assert.ok(reply.ms < 12000);

    const inj = await fetch(`${srv.base}/api/conversations/${started.id}/messages`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: started.token, text: '服务端注入：无 SSE 也要同步' }),
    });
    assert.equal(inj.status, 200);
    const got = await waitFor(() => chrome.ev(`document.getElementById('chatBody').textContent.includes('服务端注入：无 SSE 也要同步')`), { timeout: 10000 });
    assert.equal(got, true, '定时对账应在 10s 内同步到注入消息');
  });
});

test('客服台点会话立即切视图，详情慢也不阻塞；二次打开命中缓存', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/login.html?role=agent');
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('loginPin')) break; await new Promise((r) => setTimeout(r, 250)); }
      document.getElementById('loginPin').value = '1001';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(2000);
    await chrome.navigate(srv.base + '/agent.html', { wait: 1600 });
    await waitFor(() => chrome.ev(`document.querySelectorAll('.conv-item').length > 0`), { timeout: 8000 });

    await chrome.call('Network.enable');
    await chrome.call('Network.emulateNetworkConditions', { offline: false, latency: 450, downloadThroughput: -1, uploadThroughput: -1 });

    const first = await chrome.ev(`(async () => {
      const items = [...document.querySelectorAll('.conv-item')];
      const t0 = performance.now();
      items[0].click();
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          if (document.querySelector('.agent-page').classList.contains('show-thread')) { clearInterval(iv); resolve(); }
        }, 5);
        setTimeout(() => { clearInterval(iv); resolve(); }, 3000);
      });
      return {
        ms: Math.round(performance.now() - t0),
        loading: !!document.querySelector('#threadBody .loading-block'),
        id: items[0].dataset.id,
      };
    })()`);
    assert.equal(first.ms < 300, true, '点击到切换视图应 <300ms（当前 ' + first.ms + 'ms）');

    const loaded = await waitFor(() => chrome.ev(`!document.querySelector('#threadBody .loading-block') && document.querySelectorAll('#threadBody .msg').length > 0`), { timeout: 8000 });
    assert.equal(loaded, true, '详情返回后应渲染消息');

    const cached = await chrome.ev(`(async () => {
      const items = [...document.querySelectorAll('.conv-item')];
      const other = items.find((x) => x.dataset.id !== ${JSON.stringify(first.id)});
      if (!other) return { skipped: true };
      other.click();
      await new Promise((r) => setTimeout(r, 1200));
      const back = items.find((x) => x.dataset.id === ${JSON.stringify(first.id)});
      const t0 = performance.now();
      back.click();
      await new Promise((r) => setTimeout(r, 60));
      return { ms: Math.round(performance.now() - t0), msgs: document.querySelectorAll('#threadBody .msg').length };
    })()`);
    if (!cached.skipped) {
      assert.ok(cached.msgs > 0, '缓存重开应在 60ms 内直接渲染消息');
      assert.ok(cached.ms < 120, '缓存重开应即时（当前 ' + cached.ms + 'ms）');
    }
  });
});

test('客服工作台：后台配置的标签字段可填写并写入会话', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootAgentPage(chrome, srv.base);
    const res = await chrome.ev(`(async () => {
      const item = document.querySelector('.conv-item');
      const id = item.dataset.id;
      item.click();
      for (let i = 0; i < 80; i++) { if (document.getElementById('tagsBtn')) break; await new Promise((r) => setTimeout(r, 100)); }
      const controls = [...document.querySelectorAll('#visitorInfo [data-lf]')];
      const pick = (name) => controls.find((el) => { const kv = el.closest('.kv'); return kv && kv.textContent.includes(name); });
      const urgent = pick('紧急');
      const source = pick('来源');
      if (!urgent || !source) return { err: '缺少标签字段', count: controls.length };
      urgent.value = 'P1';
      source.value = '网页';
      document.getElementById('tagsBtn').click();
      for (let i = 0; i < 80; i++) {
        if ([...document.querySelectorAll('.toast')].some((x) => x.textContent.includes('标签已保存'))) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const c = await fetch('/api/agent/conversations/' + encodeURIComponent(id)).then((r) => r.json());
      return {
        id,
        fields: (c.conversation.meta && c.conversation.meta.fields) || [],
        toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent),
        errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(res.err, undefined);
    assert.deepEqual(res.errs, [], '不应出现错误 toast：' + JSON.stringify(res));
    assert.ok(res.fields.some((f) => f.name === '紧急' && f.value === 'P1'), '紧急字段应写入会话：' + JSON.stringify(res));
    assert.ok(res.fields.some((f) => f.name === '来源' && f.value === '网页'), '来源字段应写入会话：' + JSON.stringify(res));
    const admin = await loginAdmin(srv.base);
    const view = await admin('/api/conversations/' + encodeURIComponent(res.id));
    assert.ok((view.data.conversation.meta.fields || []).some((f) => f.name === '紧急' && f.value === 'P1'), '后台会话详情应可追溯标签字段');
  });
});

async function bootAgentPage(chrome, base, pin = '1001', agentId = 'a1') {
  await chrome.navigate(base + '/login.html?role=agent', { wait: 1000 });
  await chrome.ev(`(async () => {
    for (let i = 0; i < 80; i++) { if (document.getElementById('loginAgent') && document.getElementById('loginAgent').options.length) break; await new Promise((r) => setTimeout(r, 250)); }
    document.getElementById('loginAgent').value = ${JSON.stringify(agentId)};
    document.getElementById('loginPin').value = ${JSON.stringify(pin)};
    document.getElementById('loginBtn').click();
    return true;
  })()`);
  await sleep(2000);
  await chrome.navigate(base + '/agent.html', { wait: 1600 });
  await waitFor(() => chrome.ev(`document.querySelectorAll('.conv-item').length > 0`), { timeout: 8000 });
}

test('访客点“结束会话”可结案并出现评分入口', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootVisitorAndStart(chrome, srv.base, '访客结案');
    const res = await chrome.ev(`(async () => {
      document.getElementById('endBtn').click();
      await new Promise((r) => setTimeout(r, 250));
      const go = document.querySelector('#endGo');
      if (!go) return { err: '未出现确认弹窗' };
      go.click();
      const t0 = performance.now();
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          if (document.getElementById('headStatus').textContent.includes('已结束')) { clearInterval(iv); resolve(); }
          if (performance.now() - t0 > 5000) { clearInterval(iv); resolve(); }
        }, 100);
      });
      return {
        status: document.getElementById('headStatus').textContent,
        csat: document.getElementById('csatBar').style.display,
        endHidden: document.getElementById('endBtn').style.display === 'none',
        inputDisabled: document.getElementById('input').disabled,
        toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(res.err, undefined, '应弹出结束确认');
    assert.match(res.status, /已结束/);
    assert.notEqual(res.csat, 'none', '应出现满意度评分入口');
    assert.equal(res.endHidden, true, '结束后结束按钮应隐藏');
    assert.equal(res.inputDisabled, true, '结束后输入框应禁用');
    assert.ok(res.toasts.some((x) => x.includes('会话已结束')));
  });
});

test('客服快捷查询知识标题能列出并打开知识库文档', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootAgentPage(chrome, srv.base);
    const res = await chrome.ev(`(async () => {
      document.getElementById('lookupInput').value = '发布流程与回滚';
      document.getElementById('lookupBtn').click();
      const t0 = performance.now();
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          if (document.querySelector('#lookupResult .doc-hit')) { clearInterval(iv); resolve(); }
          if (performance.now() - t0 > 5000) { clearInterval(iv); resolve(); }
        }, 100);
      });
      const hit = document.querySelector('#lookupResult .doc-hit');
      if (!hit) return { err: '未出现知识库结果', html: document.getElementById('lookupResult').innerHTML.slice(0, 120) };
      const title = hit.textContent;
      hit.click();
      await new Promise((r) => setTimeout(r, 800));
      const modal = document.querySelector('.modal .pre');
      return { title, modalText: modal ? modal.textContent.slice(0, 40) : '', toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent) };
    })()`);
    assert.equal(res.err, undefined, '快捷查询应返回知识库文档');
    assert.ok(res.title.includes('发布流程与回滚'));
    assert.ok(res.modalText.length > 0, '点击文档结果应打开正文弹窗');
    assert.ok(!res.toasts.some((x) => /失败|错误|unauthorized/i.test(x)));
  });
});

test('客服“结束会话”不报错，重复点击幂等', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootAgentPage(chrome, srv.base);
    const res = await chrome.ev(`(async () => {
      window.__errs = [];
      window.addEventListener('error', (e) => window.__errs.push(e.message));
      window.addEventListener('unhandledrejection', (e) => window.__errs.push(String(e.reason)));
      document.querySelector('.conv-item').click();
      await new Promise((r) => setTimeout(r, 1200));
      document.getElementById('closeBtn').click();
      await new Promise((r) => setTimeout(r, 250));
      const go = document.querySelector('#closeGo');
      if (!go) return { err: '未出现结束弹窗' };
      go.click();
      go.click();
      const t0 = performance.now();
      await new Promise((resolve) => {
        const iv = setInterval(() => {
          if (/已结束|已关闭|已解决/.test(document.getElementById('threadSub').textContent)) { clearInterval(iv); resolve(); }
          if (performance.now() - t0 > 6000) { clearInterval(iv); resolve(); }
        }, 100);
      });
      return {
        sub: document.getElementById('threadSub').textContent,
        toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent),
        errs: window.__errs.slice(),
      };
    })()`);
    assert.equal(res.err, undefined);
    assert.match(res.sub, /已结束|已关闭|已解决/);
    assert.equal(res.errs.length, 0, '不应有前端异常');
    assert.ok(res.toasts.some((x) => x.includes('会话已结束')), '应提示结束成功');
    assert.ok(!res.toasts.some((x) => /错误|失败|unauthorized|会话已结束$/i.test(x) && x.includes('错误')), '不应出现报错 toast');
  });
});

test('客服台顶栏提供租户后台入口', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootAgentPage(chrome, srv.base);
    const link = await chrome.ev(`(() => {
      const a = document.getElementById('adminLink');
      if (!a) return { err: 'missing' };
      const r = a.getBoundingClientRect();
      return { href: a.getAttribute('href'), text: a.textContent.trim(), visible: r.width > 0 && r.height > 0, top: Math.round(r.top) };
    })()`);
    assert.equal(link.err, undefined, '客服台应存在租户后台入口');
    assert.match(link.href, /\/admin\.html$/, '入口应指向租户后台');
    assert.ok(link.text.includes('租户后台'));
    assert.equal(link.visible, true);
    assert.ok(link.top < 70, '入口应位于顶栏');

    await chrome.ev(`document.getElementById('adminLink').click()`);
    await waitFor(() => chrome.ev(`location.pathname === '/admin.html' && !!document.getElementById('adminRolePill') && document.getElementById('adminRolePill').textContent.trim() === '租户管理员'`), { timeout: 10000 });
    const loc = await chrome.ev(`location.pathname + location.search`);
    assert.match(loc, /\/admin\.html$/, '租户管理员点击入口应免密进入本租户后台');
    const scoped = await chrome.ev(`(() => ({ pill: document.getElementById('adminRolePill').textContent.trim(), locked: document.getElementById('tenantSelect').disabled }))()`);
    assert.equal(scoped.pill, '租户管理员');
    assert.equal(scoped.locked, true, '进入后台后租户应锁定为本人租户');
  });
});

test('开启提问表单后，访客转人工先弹表单，选模块直接派单', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    const admin = await loginAdmin(srv.base);
    const saved = await admin('/api/admin/settings', { method: 'PUT', body: {
      tenantId: 'acme',
      handoffForm: { enabled: true, title: '请选择问题模块', help: '选择后直接派给对应负责人', domains: [{ label: '发布域', agentId: 'a1' }] },
    } });
    assert.equal(saved.status, 200);

    await bootVisitorAndStart(chrome, srv.base, '表单用例');
    const opened = await chrome.ev(`(async () => {
      document.getElementById('handoffBtn').click();
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('[data-hf-name="module"]')) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      const sel = document.querySelector('[data-hf-name="module"]');
      const btns = [...document.querySelectorAll('.modal-foot .btn')].map((b) => Math.round(b.getBoundingClientRect().width));
      return {
        has: !!sel,
        options: sel ? sel.options.length : 0,
        title: document.querySelector('.modal h3')?.textContent || '',
        fields: document.querySelectorAll('.modal [data-hf-name]').length,
        btnWidths: btns,
      };
    })()`);
    assert.equal(opened.has, true, '转人工应弹出表单');
    assert.ok(opened.options >= 2, '表单应有模块选项');
    assert.ok(opened.fields >= 2, '表单应包含 JSON 配置的多个字段');
    assert.equal(Math.abs(opened.btnWidths[0] - opened.btnWidths[1]) <= 1, true, '取消与提交按钮应等宽');
    assert.match(opened.title, /模块/);

    const submitted = await chrome.ev(`(async () => {
      const sel = document.querySelector('[data-hf-name="module"]');
      sel.selectedIndex = 1;
      document.getElementById('handoffGo').click();
      for (let i = 0; i < 80; i++) {
        const banner = document.getElementById('handoffBanner');
        if (banner && banner.style.display !== 'none' && /人工已接入/.test(document.getElementById('handoffText').textContent)) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      return {
        banner: document.getElementById('handoffText').textContent,
        modal: !!document.querySelector('[data-hf-name="module"]'),
        status: document.getElementById('handoffStatus').textContent,
        formSummary: [...document.querySelectorAll('#chatBody .msg.system')].map((x) => x.textContent).join('|'),
      };
    })()`);
    assert.ok(/人工已接入/.test(submitted.banner), '选模块后应直接接入人工');
    assert.equal(submitted.status, '人工中');
    assert.equal(submitted.modal, false, '提交后表单应关闭');
    assert.match(submitted.formSummary, /转人工表单/, '会话中应留表单摘要');
  });
});

test('租户后台：值班多模式页签与提问表单设置可渲染', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/login.html?role=admin', { wait: 1000 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminPin')) break; await new Promise((r) => setTimeout(r, 250)); }
      document.getElementById('adminPin').value = '9000';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(2000);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1600 });

    const duty = await chrome.ev(`(async () => {
      document.querySelector('.nav-item[data-section="duty"]').click();
      for (let i = 0; i < 80; i++) {
        if (document.getElementById('dutyTabs')) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const tabs = [...document.querySelectorAll('#dutyTabs [data-duty-tab]')].map((b) => b.textContent.trim());
      return { tabs, current: document.querySelector('[data-duty-panel="weekly"]') ? 'ok' : 'missing' };
    })()`);
    assert.deepEqual(duty.tabs, ['按星期', '按月', '固定', '按模块', '单日覆盖']);
    assert.equal(duty.current, 'ok');

    const monthly = await chrome.ev(`(async () => {
      document.querySelector('#dutyTabs [data-duty-tab="monthly"]').click();
      await new Promise((r) => setTimeout(r, 100));
      const p = document.querySelector('[data-duty-panel="monthly"]');
      return { visible: p && p.style.display !== 'none', hasSelect: !!document.getElementById('monthlyMonth') };
    })()`);
    assert.equal(monthly.visible, true);
    assert.equal(monthly.hasSelect, true);

    const settings = await chrome.ev(`(async () => {
      document.querySelector('.nav-item[data-section="config"]').click();
      for (let i = 0; i < 100; i++) { const b = document.querySelector('[data-subtab="settings"]'); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 60)); }
      for (let i = 0; i < 80; i++) {
        if (document.getElementById('formJson')) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const json = document.getElementById('formJson');
      let parsed = null;
      try { parsed = JSON.parse(json ? json.value : 'null'); } catch {}
      return {
        toggle: !!document.getElementById('formEnabled'),
        editor: !!json,
        example: document.getElementById('formExample')?.textContent.length || 0,
        fields: parsed && Array.isArray(parsed.fields) ? parsed.fields.length : 0,
        preview: !!document.getElementById('previewForm'),
        save: !!document.getElementById('saveForm'),
        actionWidths: [...document.querySelectorAll('.form-actions.eq .btn')].map((b) => Math.round(b.getBoundingClientRect().width)),
        errors: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(settings.toggle, true, '应有提问表单开关');
    assert.equal(settings.editor, true, '应有 JSON 编辑器');
    assert.ok(settings.example > 100, '旁边应有 JSON 示例');
    assert.ok(settings.fields >= 2, '编辑器内应是可解析的 JSON 表单');
    assert.equal(settings.preview, true);
    assert.equal(Math.abs(settings.actionWidths[0] - settings.actionWidths[1]) <= 1, true, '预览与保存按钮应等宽');
    assert.equal(settings.save, true);
    assert.equal(settings.errors.length, 0, '页面不应出现报错');

    const preview = await chrome.ev(`(async () => {
      document.getElementById('previewForm').click();
      await new Promise((r) => setTimeout(r, 200));
      return {
        modal: !!document.querySelector('.modal [data-hf-name]') || document.querySelectorAll('.modal .field').length >= 2,
        title: document.querySelector('.modal h3')?.textContent || '',
      };
    })()`);
    assert.equal(preview.modal, true, '点击预览应弹出表单');
    assert.ok(preview.title.length > 0);
  });
});

test('会话列表：状态与归属两个下拉筛选可用', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootAgentPage(chrome, srv.base);
    const ui = await chrome.ev(`(async () => {
      const st = document.getElementById('statusFilter');
      const sc = document.getElementById('scopeFilter');
      const allCount = Number(document.getElementById('convCount').textContent);
      sc.value = 'mine';
      sc.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 800));
      const mineCount = Number(document.getElementById('convCount').textContent);
      st.value = 'closed';
      st.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 800));
      return {
        statusOptions: [...st.options].map((o) => o.textContent.trim()),
        scopeOptions: [...sc.options].map((o) => o.textContent.trim()),
        allCount, mineCount,
        closedCount: Number(document.getElementById('convCount').textContent),
        errors: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.deepEqual(ui.statusOptions, ['全部进行中', '留言 / 待接入', '进行中', '已挂起', '待确认', '已解决', '已关闭 / 已解决', '全部状态']);
    assert.deepEqual(ui.scopeOptions, ['指派给我的', '全部会话', '我参与的']);
    assert.ok(ui.mineCount <= ui.allCount, '指派给我的不应多于全部会话');
    assert.equal(ui.errors.length, 0, '筛选不应报错');
    assert.ok(Number.isFinite(ui.closedCount));
  });
});

test('异常事件页：列表、筛选、新增、编辑与拉群', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootAgentPage(chrome, srv.base);
    await chrome.navigate(srv.base + '/exception.html', { wait: 1500 });
    const initial = await waitFor(() => chrome.ev(`(() => {
      const rows = document.querySelectorAll('.ops-table tbody tr').length;
      if (!rows) return null;
      return {
        rows,
        counts: [...document.querySelectorAll('.ops-count')].map((x) => x.textContent.trim()),
        nav: [...document.querySelectorAll('.agent-nav-link')].map((x) => x.textContent.trim()),
        head: document.querySelector('.ops-head h1')?.textContent || '',
      };
    })()`), { timeout: 8000 });
    assert.ok(initial, '异常事件列表应加载');
    assert.ok(initial.rows >= 4, '应有演示异常事件');
    assert.ok(initial.counts.some((x) => x.includes('全部事件')));
    assert.equal(initial.head, '异常事件');
    assert.ok(initial.nav.includes('工作台') && initial.nav.includes('异常事件'));

    const filtered = await chrome.ev(`(async () => {
      const sel = document.getElementById('fStatus');
      sel.value = '处理中';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      await new Promise((r) => setTimeout(r, 900));
      const rows = [...document.querySelectorAll('.ops-table tbody tr')];
      return {
        rows: rows.length,
        statuses: rows.map((r) => r.children[3].textContent.trim()),
      };
    })()`);
    assert.ok(filtered.rows >= 1);
    assert.ok(filtered.statuses.every((x) => x === '处理中'));

    const created = await chrome.ev(`(async () => {
      document.getElementById('newIncident').click();
      for (let i = 0; i < 50; i++) {
        if (document.getElementById('incTitle')) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      document.getElementById('incTitle').value = 'E2E 异常事件：队列积压';
      document.getElementById('incDesc').value = '自动化验收创建的演示事件，仅保存在本地。';
      const level = document.getElementById('incLevel');
      level.value = 'P2';
      document.getElementById('incSave').click();
      for (let i = 0; i < 80; i++) {
        if (!document.getElementById('incTitle') && [...document.querySelectorAll('.ops-table tbody tr')].some((r) => r.textContent.includes('E2E 异常事件：队列积压'))) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      return {
        found: [...document.querySelectorAll('.ops-table tbody tr')].some((r) => r.textContent.includes('E2E 异常事件：队列积压')),
        toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent),
        errors: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(created.found, true, '新增事件应出现在列表');
    assert.ok(created.toasts.some((x) => x.includes('事件已创建')));
    assert.equal(created.errors.length, 0);

    const grouped = await chrome.ev(`(async () => {
      const row = [...document.querySelectorAll('.ops-table tbody tr')].find((r) => r.textContent.includes('E2E 异常事件：队列积压'));
      const btn = row.querySelector('[data-group]');
      if (!btn) return { err: '没有拉群按钮' };
      btn.click();
      for (let i = 0; i < 60; i++) {
        if (document.querySelector('.modal')?.textContent.includes('临时协作群已创建')) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      const text = document.querySelector('.modal')?.textContent || '';
      return { text, toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent) };
    })()`);
    assert.equal(grouped.err, undefined, '应有拉群操作');
    assert.ok(grouped.text.includes('mock-room.invalid'), '应展示本地演示群链接');
    assert.ok(!/dingtalk|\u9489\u9489/i.test(grouped.text), '不应声称调用真实群机器人');
  });
});

test('个人设置页：资料与提醒保存后可恢复', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootAgentPage(chrome, srv.base);
    await chrome.navigate(srv.base + '/profile.html', { wait: 1500 });
    const initial = await waitFor(() => chrome.ev(`(() => {
      if (!document.getElementById('pNickname')) return null;
      return {
        nickname: document.getElementById('pNickname').value,
        colors: document.querySelectorAll('.profile-color').length,
        toggles: ['pSound', 'pFlash', 'pNotify', 'pOnline'].every((id) => document.getElementById(id)),
      };
    })()`), { timeout: 8000 });
    assert.ok(initial, '个人设置页应加载');
    assert.ok(initial.nickname.length >= 2);
    assert.equal(initial.colors, 6);
    assert.equal(initial.toggles, true);

    const saved = await chrome.ev(`(async () => {
      document.getElementById('pNickname').value = '小满同学';
      document.querySelector('.profile-color[data-color="#4a86f7"]').click();
      document.getElementById('saveProfile').click();
      for (let i = 0; i < 60; i++) {
        if ([...document.querySelectorAll('.toast')].some((x) => x.textContent.includes('个人信息已保存'))) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      document.getElementById('pSound').checked = false;
      document.getElementById('saveNotify').click();
      for (let i = 0; i < 60; i++) {
        if ([...document.querySelectorAll('.toast')].some((x) => x.textContent.includes('提醒设置已保存'))) break;
        await new Promise((r) => setTimeout(r, 120));
      }
      return {
        preview: document.getElementById('previewName').textContent,
        top: document.getElementById('topAgent').textContent,
        errors: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(saved.preview, '小满同学');
    assert.ok(saved.top.includes('小满同学'));
    assert.equal(saved.errors.length, 0);

    await chrome.navigate(srv.base + '/profile.html', { wait: 1500 });
    const restored = await waitFor(() => chrome.ev(`(() => {
      if (!document.getElementById('pNickname')) return null;
      return {
        nickname: document.getElementById('pNickname').value,
        sound: document.getElementById('pSound').checked,
        previewBg: document.getElementById('avatarPreview').style.background,
      };
    })()`), { timeout: 8000 });
    assert.equal(restored.nickname, '小满同学', '刷新后应恢复昵称');
    assert.equal(restored.sound, false, '刷新后应恢复提醒开关');
  });
});

test('租户后台：数据看板与派单策略可交互', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/login.html?role=admin', { wait: 1000 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminPin')) break; await new Promise((r) => setTimeout(r, 250)); }
      document.getElementById('adminPin').value = '9000';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(2000);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1600 });

    const analytics = await chrome.ev(`(async () => {
      document.querySelector('.nav-item[data-section="data"]').click();
      for (let i = 0; i < 100; i++) { const b = document.querySelector('[data-subtab="analytics"]'); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 60)); }
      for (let i = 0; i < 80; i++) {
        if (document.getElementById('analyticsDays')) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return {
        metrics: document.querySelectorAll('.metric').length,
        bars: document.querySelectorAll('.bars .bar-col').length,
        exportBtn: !!document.getElementById('analyticsExport'),
        statusRows: document.querySelectorAll('.mix-row').length,
        errors: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(analytics.metrics, 8, '应有 8 个数据指标');
    assert.equal(analytics.bars, 14, '默认应显示 14 天趋势');
    assert.equal(analytics.exportBtn, true);
    assert.ok(analytics.statusRows >= 3);
    assert.equal(analytics.errors.length, 0);

    const seven = await chrome.ev(`(async () => {
      const sel = document.getElementById('analyticsDays');
      sel.value = '7';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      for (let i = 0; i < 60; i++) {
        if (document.querySelectorAll('.bars .bar-col').length === 7) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      return { bars: document.querySelectorAll('.bars .bar-col').length };
    })()`);
    assert.equal(seven.bars, 7, '切换近 7 天后应重绘图表');

    const dispatch = await chrome.ev(`(async () => {
      document.querySelector('.nav-item[data-section="duty"]').click();
      for (let i = 0; i < 100; i++) { const b = document.querySelector('[data-subtab="dispatch"]'); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 60)); }
      for (let i = 0; i < 80; i++) {
        if (document.getElementById('saveDispatch')) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const rr = document.querySelector('input[name="dispatchMode"][value="roundRobin"]');
      rr.click();
      document.getElementById('dSmart').checked = true;
      document.getElementById('dSmart').dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('dComplaint').value = '30';
      document.getElementById('dComplaint').dispatchEvent(new Event('input', { bubbles: true }));
      document.getElementById('saveDispatch').click();
      for (let i = 0; i < 80; i++) {
        if ([...document.querySelectorAll('.toast')].some((x) => x.textContent.includes('派单策略已保存'))) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      const tenant = window.__adminState.tenantId;
      const r = await fetch('/api/admin/dispatch?tenant=' + encodeURIComponent(tenant), { credentials: 'same-origin' }).then((x) => x.json());
      return {
        saved: r.dispatch,
        active: document.querySelector('.dispatch-mode.active b')?.textContent || '',
        errors: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(dispatch.saved.mode, 'roundRobin', '后台应保存轮询模式');
    assert.equal(dispatch.saved.avoidComplaintDays, 30, '应保存投诉规避天数');
    assert.equal(dispatch.active, '轮询模式');
    assert.equal(dispatch.errors.length, 0);
  });
});

test('后台配置台：角色分组可增删，支持者状态可切换', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/login.html?role=admin', { wait: 1000 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminPin')) break; await new Promise((r) => setTimeout(r, 250)); }
      document.getElementById('adminPin').value = '9000';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(1800);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1500 });

    const added = await chrome.ev(`(async () => {
      document.querySelector('.nav-item[data-section="service"]').click();
      for (let i = 0; i < 100; i++) { const b = document.querySelector('[data-subtab="groups"]'); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 60)); }
      for (let i = 0; i < 80; i++) { if (document.getElementById('addGroup')) break; await new Promise((r) => setTimeout(r, 200)); }
      document.getElementById('addGroup').click();
      await new Promise((r) => setTimeout(r, 100));
      document.getElementById('gName').value = 'E2E 临时分组';
      document.querySelector('.modal input[type=checkbox]').checked = true;
      document.getElementById('gSave').click();
      for (let i = 0; i < 80; i++) {
        if (document.querySelector('#content') && document.querySelector('#content').textContent.includes('E2E 临时分组')) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      const row = [...document.querySelectorAll('tbody tr')].find((r) => r.textContent.includes('E2E 临时分组'));
      return { visible: !!row, rowText: row ? row.textContent : '', errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent) };
    })()`);
    assert.equal(added.visible, true, '新增角色分组应出现在表中');
    assert.ok(added.rowText.includes('林小满') || added.rowText.includes('陈一鸣'), '应显示所选值班人员');
    assert.equal(added.errs.length, 0);

    const deleted = await chrome.ev(`(async () => {
      const row = [...document.querySelectorAll('tbody tr')].find((r) => r.textContent.includes('E2E 临时分组'));
      row.querySelector('[data-del]').click();
      for (let i = 0; i < 60; i++) { if (document.getElementById('confirmGo')) break; await new Promise((r) => setTimeout(r, 100)); }
      document.getElementById('confirmGo').click();
      for (let i = 0; i < 80; i++) {
        if (!document.querySelector('#content').textContent.includes('E2E 临时分组')) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return { gone: !document.querySelector('#content').textContent.includes('E2E 临时分组'), errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent) };
    })()`);
    assert.equal(deleted.gone, true, '删除分组后应从表中移除');
    assert.equal(deleted.errs.length, 0);

    const status = await chrome.ev(`(async () => {
      document.querySelector('.nav-item[data-section="service"]').click();
      for (let i = 0; i < 100; i++) { const b = document.querySelector('[data-subtab="supporter"]'); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 60)); }
      for (let i = 0; i < 80; i++) { if (document.getElementById('supporterRows')) break; await new Promise((r) => setTimeout(r, 200)); }
      const sel = document.querySelector('select[data-agent="a3"]');
      sel.value = 'break';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      for (let i = 0; i < 40; i++) {
        if (document.querySelector('#content').textContent.includes('小休')) break;
        await new Promise((r) => setTimeout(r, 150));
      }
      const row = [...document.querySelectorAll('#supporterRows tr')].find((r) => r.textContent.includes('周可'));
      return { rowText: row ? row.textContent : '', errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent) };
    })()`);
    assert.ok(status.rowText.includes('小休'), '支持者状态应切换为小休');
    assert.equal(status.errs.length, 0);

    const tabs = await chrome.ev(`(async () => {
      document.querySelector('.nav-item[data-section="config"]').click();
      for (let i = 0; i < 100; i++) { const b = document.querySelector('[data-subtab="userconfig"]'); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 60)); }
      for (let i = 0; i < 80; i++) { if (document.querySelector('[data-utab]')) break; await new Promise((r) => setTimeout(r, 200)); }
      const userTabs = [...document.querySelectorAll('[data-utab]')].map((b) => b.textContent.trim());
      document.querySelector('[data-utab="robot"]').click();
      for (let i = 0; i < 60; i++) { if (document.getElementById('rbNick')) break; await new Promise((r) => setTimeout(r, 150)); }
      document.getElementById('rbNick').value = 'E2E 助手';
      document.getElementById('rbSave').click();
      await new Promise((r) => setTimeout(r, 400));
      const toast = [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' ');
      document.querySelector('.nav-item[data-section="config"]').click();
      for (let i = 0; i < 100; i++) { const b = document.querySelector('[data-subtab="notify"]'); if (b) { b.click(); break; } await new Promise((r) => setTimeout(r, 60)); }
      for (let i = 0; i < 80; i++) { if (document.getElementById('ndSave')) break; await new Promise((r) => setTimeout(r, 200)); }
      return { userTabs, toast, notify: !!document.getElementById('ndSave') };
    })()`);
    assert.ok(tabs.userTabs.length >= 8, '用户端配置应有完整二级页签');
    assert.ok(tabs.toast.includes('机器人配置已保存'), '保存机器人配置应提示成功');
    assert.equal(tabs.notify, true, '通知设置页应渲染保存按钮');
  });
});

test('工作台配置：标签字段、快捷用语与搜索匹配可保存', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/login.html?role=admin', { wait: 1000 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminPin')) break; await new Promise((r) => setTimeout(r, 250)); }
      document.getElementById('adminPin').value = '9000';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(1800);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1500 });

    const saved = await chrome.ev(`(async () => {
      const waitFor = async (fn, n = 100) => { for (let i = 0; i < n; i++) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 100)); } return null; };
      document.querySelector('.nav-item[data-section="config"]').click();
      await waitFor(() => document.querySelector('[data-subtab="workbenchcfg"]'));
      document.querySelector('[data-subtab="workbenchcfg"]').click();
      await waitFor(() => document.querySelector('[data-wtab="labels"]'));
      document.querySelector('[data-wtab="labels"]').click();
      await waitFor(() => document.getElementById('lbAdd'));
      document.getElementById('lbAdd').click();
      await waitFor(() => document.getElementById('lbName'));
      document.getElementById('lbName').value = 'E2E 字段';
      document.getElementById('lbType').value = 'select';
      document.getElementById('lbOptions').value = ['甲', '乙'].join(String.fromCharCode(10));
      document.getElementById('lbSave').click();
      const labelRow = await waitFor(() => [...document.querySelectorAll('#wbPane tbody tr')].find((r) => r.textContent.includes('E2E 字段')));
      const labelToast = [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' ');

      document.querySelector('[data-wtab="quick"]').click();
      await waitFor(() => document.getElementById('qpAdd'));
      document.getElementById('qpAdd').click();
      await waitFor(() => document.getElementById('qpName'));
      document.getElementById('qpName').value = 'E2E 目录';
      document.getElementById('qpText').value = ['用语一', '用语二'].join(String.fromCharCode(10));
      document.getElementById('qpSave').click();
      const quickRow = await waitFor(() => [...document.querySelectorAll('#wbPane tbody tr')].find((r) => r.textContent.includes('E2E 目录')));

      document.querySelector('.nav-item[data-section="kb"]').click();
      await waitFor(() => document.querySelector('[data-subtab="knowledge"]'));
      document.querySelector('[data-subtab="knowledge"]').click();
      await waitFor(() => document.querySelector('[data-ktab="matches"]'));
      document.querySelector('[data-ktab="matches"]').click();
      await waitFor(() => document.getElementById('kmAdd'));
      document.getElementById('kmAdd').click();
      await waitFor(() => document.getElementById('kmWord'));
      document.getElementById('kmWord').value = 'E2E关键词';
      document.getElementById('kmSave').click();
      const matchRow = await waitFor(() => [...document.querySelectorAll('#ktPane tbody tr')].find((r) => r.textContent.includes('E2E关键词')));
      return {
        label: !!labelRow, quick: !!quickRow, match: !!matchRow,
        labelToast,
        errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(saved.label, true, '新增标签字段应出现在表中');
    assert.equal(saved.quick, true, '新增快捷用语目录应出现在表中');
    assert.equal(saved.match, true, '新增搜索匹配应出现在表中');
    assert.ok(saved.labelToast.includes('字段已新增'), '保存标签字段应提示成功');
    assert.deepEqual(saved.errs, []);
  });
});

test('租户后台顶栏可跳转客服工作台', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/login.html?role=admin', { wait: 1000 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminPin')) break; await new Promise((r) => setTimeout(r, 250)); }
      document.getElementById('adminPin').value = '9000';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(1800);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1500 });

    const link = await chrome.ev(`(() => {
      const a = document.getElementById('agentLink');
      if (!a) return null;
      const r = a.getBoundingClientRect();
      return {
        href: a.getAttribute('href'),
        label: a.textContent.trim(),
        visible: r.width > 0 && r.height > 0 && r.right <= document.documentElement.clientWidth && r.left >= 0,
      };
    })()`);
    assert.ok(link, '后台顶栏应有客服工作台入口');
    assert.equal(link.href, '/agent.html');
    assert.ok(link.label.includes('客服工作台'), '入口文案应为客服工作台');
    assert.equal(link.visible, true, '入口应在视口内可见');

    await chrome.navigate(srv.base + '/agent.html', { wait: 2400 });
    const after = await chrome.ev(`location.pathname + location.search`);
    assert.ok(after.startsWith('/login.html') && after.includes('role=agent'), '未登录客服账号时应跳转客服登录');
  });
});

test('用户端配置下发到访客页：昵称、引导语、公告与常驻按钮', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    const admin = await loginAdmin(srv.base);
    const put = await admin('/api/admin/console', { method: 'PUT', body: {
      tenantId: 'acme', section: 'userTerminal', value: {
        basic: { guide: '访客页配置引导语', themeColor: '#5f7f9c', logoText: 'LD', features: ['问题咨询', '产品反馈'] },
        robot: { nickname: '支付助手' },
        permanentButtons: [{ id: 'pb_e2e', name: '查发布流程', desc: '快速填入', clickType: 'message', target: '发布流程是什么？', enabled: true }],
        announcements: [{ id: 'an_e2e', title: 'E2E 配置公告', type: '服务公告', start: '2026-01-01', end: '2026-12-31', creator: '管理员', createdAt: '2026-01-01T00:00:00.000Z', status: true }],
      },
    } });
    assert.equal(put.status, 200);

    await chrome.navigate(srv.base + '/', { wait: 1600 });
    const ui = await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.querySelectorAll('#tenantSwitch select').length) break; await new Promise((r) => setTimeout(r, 200)); }
      const title = document.getElementById('tenantTitle').textContent;
      const sub = document.getElementById('tenantSub').textContent;
      const ann = document.getElementById('visitorAnnouncement');
      const buttons = [...document.querySelectorAll('#visitorButtons .visitor-quick-btn')].map((b) => b.textContent.trim());
      const quick = document.querySelector('#visitorButtons .visitor-quick-btn');
      if (quick) quick.click();
      await new Promise((r) => setTimeout(r, 120));
      return {
        title, sub, ann: ann.style.display !== 'none' ? document.getElementById('announcementText').textContent : '',
        buttons, input: document.getElementById('input').value,
        features: [...document.querySelectorAll('#heroFeatures span')].map((x) => x.textContent.trim()),
        errs: window.__errs || [],
      };
    })()`);
    assert.ok(ui.title.includes('支付助手'), '访客页应显示配置的机器人昵称');
    assert.ok(ui.sub.includes('访客页配置引导语'), '访客页应显示配置的引导语');
    assert.ok(ui.ann.includes('E2E 配置公告'), '应展示生效中的公告');
    assert.deepEqual(ui.buttons, ['查发布流程']);
    assert.equal(ui.input, '发布流程是什么？', '常驻按钮应填入问题');
    assert.deepEqual(ui.features, ['问题咨询', '产品反馈']);
  });
});

test('数据中心：六大视图、明细列配置与人员考核可渲染', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/login.html?role=admin', { wait: 1000 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminPin')) break; await new Promise((r) => setTimeout(r, 250)); }
      document.getElementById('adminPin').value = '9000';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(1800);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1500 });

    const core = await chrome.ev(`(async () => {
      document.querySelector('.nav-item[data-section="data"]').click();
      for (let i = 0; i < 100; i++) { if (document.querySelector('[data-dhtab]')) break; await new Promise((r) => setTimeout(r, 200)); }
      const primary = [...document.querySelectorAll('[data-dhtab]')].map((b) => b.textContent.trim());
      const metrics = [...document.querySelectorAll('#dhPane .metric .value')].map((x) => x.textContent.trim());
      return { primary, metrics, errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent) };
    })()`);
    assert.deepEqual(core.primary, ['工单大盘', '智能服务', '用户画像', '实时监控', '产品评分', '人员考核']);
    assert.ok(core.metrics.length >= 8, '核心指标页应有指标卡');
    assert.equal(core.errs.length, 0);

    const details = await chrome.ev(`(async () => {
      document.querySelector('[data-otab="details"]').click();
      for (let i = 0; i < 100; i++) { if (document.getElementById('dhCols')) break; await new Promise((r) => setTimeout(r, 200)); }
      const headerCount = document.querySelectorAll('#orderPane thead th').length;
      document.getElementById('dhCols').click();
      for (let i = 0; i < 40; i++) { if (document.querySelector('.dhCol')) break; await new Promise((r) => setTimeout(r, 100)); }
      const checkboxes = document.querySelectorAll('.dhCol').length;
      const first = document.querySelector('.dhCol');
      first.checked = false;
      document.getElementById('dhColSave').click();
      await new Promise((r) => setTimeout(r, 600));
      return { headerCount, checkboxes, after: document.querySelectorAll('#orderPane thead th').length, toast: [...document.querySelectorAll('.toast')].map((x) => x.textContent).join(' ') };
    })()`);
    assert.ok(details.headerCount >= 10, '明细表应显示多列');
    assert.ok(details.checkboxes >= 30, '列配置应覆盖完整字段');
    assert.ok(details.after <= details.headerCount, '隐藏一列后表头应减少');
    assert.ok(details.toast.includes('显示列已保存'));

    const smart = await chrome.ev(`(async () => {
      document.querySelector('[data-dhtab="smart"]').click();
      for (let i = 0; i < 60; i++) { if (document.querySelector('[data-stab2]')) break; await new Promise((r) => setTimeout(r, 150)); }
      document.querySelector('[data-stab2="cards"]').click();
      for (let i = 0; i < 60; i++) { if (document.getElementById('dkExport')) break; await new Promise((r) => setTimeout(r, 150)); }
      const cards = document.querySelectorAll('#smartPane tbody tr').length;
      document.querySelector('[data-dhtab="assessment"]').click();
      for (let i = 0; i < 60; i++) { if (document.getElementById('daExport')) break; await new Promise((r) => setTimeout(r, 150)); }
      const rows = document.querySelectorAll('#dhPane tbody tr').length;
      return { cards, rows, errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent) };
    })()`);
    assert.ok(smart.cards >= 1, '知识卡片页应有数据');
    assert.ok(smart.rows >= 3, '人员考核应有客服行');
    assert.equal(smart.errs.length, 0);
  });
});

test('访客页：历史会话抽屉、工单检索与产品反馈入口', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    const conv = await bootVisitorAndStart(chrome, srv.base, '抽屉用例');
    const ui = await chrome.ev(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const hist0 = JSON.parse(localStorage.getItem('ld_hist_v1') || '{}');
      document.getElementById('historyBtn').click();
      await wait(350);
      const hd = document.getElementById('historyDrawer');
      const histOpen = !hd.hidden && hd.classList.contains('open');
      const histRows = hd.querySelectorAll('.vp-hist-row').length;
      hd.querySelector('[data-drawer-close="historyDrawer"]').click();
      await wait(350);

      document.getElementById('ticketBtn').click();
      const td = document.getElementById('ticketDrawer');
      for (let i = 0; i < 40; i++) { if (td.querySelector('.vp-ticket-row') || td.querySelector('.vp-empty:not(.loading)')) break; await wait(150); }
      const allRows = td.querySelectorAll('.vp-ticket-row').length;
      document.getElementById('ticketSearch').value = 'T-1042';
      document.getElementById('ticketSearchBtn').click();
      for (let i = 0; i < 40; i++) { if (td.querySelector('[data-ticket="T-1042"]')) break; await wait(150); }
      const hit = td.querySelector('[data-ticket="T-1042"]');
      const hitTitle = hit ? hit.querySelector('.vp-ticket-title').textContent : '';
      if (hit) hit.click();
      await wait(350);
      const ticketClosed = td.hidden;
      const input = document.getElementById('input').value;

      document.getElementById('feedbackBtn').click();
      await wait(250);
      const modal = [...document.querySelectorAll('.modal')].pop();
      const modalText = modal ? modal.textContent : '';
      if (modal) modal.querySelector('[data-close]').click();
      await wait(100);
      return {
        histOpen, histRows, persisted: (hist0.acme || []).length,
        allRows, hitTitle, ticketClosed, input, modalText,
        errs: window.__errs || [],
      };
    })()`);
    assert.equal(ui.histOpen, true, '点击会话列表应打开抽屉');
    assert.ok(ui.persisted >= 1 && ui.histRows >= 1, '新会话应写入本机历史并可回看');
    assert.ok(ui.allRows >= 3, '溯问参考应列出工单');
    assert.ok(ui.hitTitle.includes('回调'), '按单号检索应命中对应工单');
    assert.equal(ui.ticketClosed, true, '选择工单后应关闭抽屉');
    assert.ok(ui.input.includes('T-1042'), '选择工单应填入提问');
    assert.ok(ui.modalText.includes('演示环境'), '产品反馈应展示演示环境占位说明');
  });
});

test('嵌入式组件：右下角图标打开浮窗并可展开为完整页面', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/widget-demo.html', { wait: 900 });
    const r = await chrome.ev(`(async () => {
      const wait = (ms) => new Promise((res) => setTimeout(res, ms));
      const fab = document.getElementById('orbFab');
      const panel = document.getElementById('orbPanel');
      fab.click();
      const frame = document.getElementById('orbFrame');
      let d = null;
      for (let i = 0; i < 60; i++) {
        d = frame.contentDocument;
        if (d && d.body && d.body.classList.contains('vp-embed') && d.getElementById('sendBtn')) break;
        await wait(200);
      }
      const open = panel.classList.contains('open');
      const embedOk = !!(d && d.body.classList.contains('vp-embed'));
      const dockBtns = d ? d.querySelectorAll('.vp-dock-btn').length : 0;
      const hasCard = d ? !!d.querySelector('.vp-page .chat-card') : false;
      window.__openUrl = '';
      const ow = window.open;
      window.open = (u) => { window.__openUrl = u; return null; };
      document.getElementById('orbExpand').click();
      window.open = ow;
      const opened = window.__openUrl;
      document.getElementById('orbClose').click();
      await wait(150);
      return { open, embedOk, dockBtns, hasCard, opened, closed: !panel.classList.contains('open') };
    })()`);
    assert.equal(r.open, true, '点击图标应展开浮窗');
    assert.equal(r.embedOk, true, '浮窗内应加载嵌入模式页面');
    assert.equal(r.dockBtns, 3, '嵌入页应保留三个功能入口');
    assert.equal(r.hasCard, true, '嵌入页应渲染对话卡片');
    assert.ok(r.opened.includes('/index.html?tenant=acme'), '展开应跳转完整答疑页');
    assert.equal(r.closed, true, '关闭按钮应收起浮窗');
  });
});

test('访客页布局：各宽度下输入区可见、无横向溢出、功能入口不遮挡', { timeout: 120000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    for (const [w, h, mobile] of [[1440, 920, false], [1024, 768, false], [390, 844, true]]) {
      await chrome.call('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile });
      await bootVisitorAndStart(chrome, srv.base, '布局用例');
      const r = await chrome.ev(`(() => {
        const vw = document.documentElement.clientWidth, vh = document.documentElement.clientHeight;
        const comp = document.querySelector('.vp-page .composer').getBoundingClientRect();
        const dock = [...document.querySelectorAll('.vp-dock-btn')].map((b) => b.getBoundingClientRect());
        const hit = (a, b) => !(a.right <= b.left || a.left >= b.right || a.bottom <= b.top || a.top >= b.bottom);
        const over = [];
        document.querySelectorAll('body *').forEach((el) => {
          const cs = getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden' || el.closest('[hidden]')) return;
          const b = el.getBoundingClientRect();
          if (!b.width || !b.height) return;
          if (b.right > vw + 1 || b.left < -1) over.push(el.id || String(el.className));
        });
        const card = document.querySelector('.vp-page .chat-card');
        return {
          composerInView: comp.bottom <= vh + 1 && comp.top >= 0,
          dockOverComposer: dock.some((b) => hit(b, comp)),
          overflow: over.slice(0, 5),
          cardClipped: card.scrollHeight > card.clientHeight + 1,
        };
      })()`);
      assert.ok(r.composerInView, `${w}×${h} 输入区应在视口内`);
      assert.equal(r.dockOverComposer, false, `${w}×${h} 功能入口不应遮挡输入区`);
      assert.deepEqual(r.overflow, [], `${w}×${h} 不应出现横向溢出`);
      assert.equal(r.cardClipped, false, `${w}×${h} 对话卡内容不应被裁切`);
    }
  });
});

test('租户管理员：登录后租户锁定，成员与权限页可看到角色', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await chrome.navigate(srv.base + '/login.html?role=tenantAdmin', { wait: 1000 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('loginAgent') && document.getElementById('loginAgent').options.length) break; await new Promise((r) => setTimeout(r, 250)); }
      const sel = document.getElementById('loginTenant');
      sel.value = 'acme';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('loginAgent').value = 'a1';
      document.getElementById('loginPin').value = '1001';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(2000);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1600 });

    const state = await chrome.ev(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminRolePill').textContent.trim() === '租户管理员') break; await wait(200); }
      const sel = document.getElementById('tenantSelect');
      const pill = document.getElementById('adminRolePill').textContent.trim();
      document.querySelector('.nav-item[data-section="service"]').click();
      for (let i = 0; i < 80; i++) { if (document.querySelector('[data-subtab="members"]')) break; await wait(150); }
      const tabs = [...document.querySelectorAll('[data-subtab]')].map((b) => b.textContent.trim());
      document.querySelector('[data-subtab="members"]').click();
      for (let i = 0; i < 80; i++) { if (document.querySelector('#content tbody tr')) break; await wait(200); }
      const rows = [...document.querySelectorAll('#content tbody tr')].map((r) => r.textContent);
      return {
        options: [...sel.options].map((o) => o.value),
        disabled: sel.disabled,
        pill,
        tabs,
        hasLin: rows.some((x) => x.includes('林小满')),
        hasRole: rows.some((x) => x.includes('租户管理员')),
        masked: rows.every((x) => !/1001|1002|1003|1004|1005/.test(x)) && rows.some((x) => x.includes('••••••')),
        errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.deepEqual(state.options, ['acme'], '租户下拉只应有本租户');
    assert.equal(state.disabled, true, '租户管理员应锁定租户选择');
    assert.equal(state.pill, '租户管理员');
    assert.ok(state.tabs.includes('成员与权限'), '客服团队应有成员与权限页');
    assert.equal(state.hasLin, true, '成员列表应包含林小满');
    assert.equal(state.hasRole, true, '成员列表应展示租户管理员角色');
    assert.equal(state.masked, true, '成员列表 PIN 应只显示掩码');
    assert.deepEqual(state.errs, []);
  });
});

test('后台改 PIN：列表只显示掩码，重置后旧会话立即失效', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    const agent = await loginAgent(srv.base, { agentId: 'a2', pin: pinFor('a2') });
    assert.equal((await agent('/api/agent/profile')).status, 200, '改 PIN 前客服会话可用');

    await chrome.navigate(srv.base + '/login.html?role=admin', { wait: 1000 });
    await chrome.ev(`(() => { document.getElementById('adminPin').value = '9000'; document.getElementById('loginBtn').click(); return true; })()`);
    await sleep(1800);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1600 });

    const res = await chrome.ev(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      document.querySelector('.nav-item[data-section="service"]').click();
      for (let i = 0; i < 80; i++) { if (document.querySelector('[data-subtab="agents"]')) break; await wait(150); }
      document.querySelector('[data-subtab="agents"]').click();
      for (let i = 0; i < 80; i++) { if (document.querySelector('[data-pin="a2"]')) break; await wait(150); }
      const before = [...document.querySelectorAll('#content tbody tr')].map((r) => r.textContent);
      const btn = document.querySelector('[data-pin="a2"]');
      if (!btn) return { before, hasModal: false, toasts: [], errs: [] };
      btn.click();
      for (let i = 0; i < 80; i++) { if (document.getElementById('agPinNew')) break; await wait(100); }
      const hasModal = !!document.getElementById('agPinNew');
      if (hasModal) {
        document.getElementById('agPinNew').value = '1099';
        document.getElementById('agPinSave').click();
      }
      for (let i = 0; i < 80; i++) { if ([...document.querySelectorAll('.toast')].some((x) => x.textContent.includes('旧会话已失效'))) break; await wait(150); }
      return {
        before, hasModal,
        toasts: [...document.querySelectorAll('.toast')].map((x) => x.textContent),
        errs: [...document.querySelectorAll('.toast.error')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(res.hasModal, true, '应弹出改 PIN 对话框');
    assert.equal(res.before.every((x) => !/1001|1002|1003/.test(x)), true, '列表不应显示明文 PIN');
    assert.equal(res.before.some((x) => x.includes('••••••')), true, '列表应显示掩码');
    assert.deepEqual(res.errs, [], '不应出现错误 toast：' + JSON.stringify(res));
    assert.ok(res.toasts.some((x) => x.includes('旧会话已失效')), '应提示旧会话失效：' + JSON.stringify(res.toasts));
    assert.equal((await agent('/api/agent/profile')).status, 401, '改 PIN 后旧客服会话应立即失效');
    const renewed = await loginAgent(srv.base, { agentId: 'a2', pin: '1099' });
    assert.equal((await renewed('/api/agent/profile')).status, 200, '新 PIN 可重新登录');
  });
});

test('租户管理员会话被吊销后回到「租户管理员」登录标签', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    const admin = await loginAdmin(srv.base);
    const created = await admin('/api/admin/agents', { method: 'POST', body: { tenantId: 'acme', name: '回跳验证', pin: '7001', role: 'tenantAdmin' } });
    const agentId = created.data.agent.id;

    await chrome.navigate(srv.base + '/login.html?role=tenantAdmin', { wait: 1200 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('loginAgent').options.length) break; await new Promise((r) => setTimeout(r, 200)); }
      document.getElementById('loginTenant').value = 'acme';
      document.getElementById('loginTenant').dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('loginAgent').value = '${agentId}';
      document.getElementById('loginPin').value = '7001';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(2200);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1800 });
    const pill = await chrome.ev(`(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminRolePill')) break; await wait(200); }
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminRolePill').textContent.trim()) break; await wait(200); }
      return document.getElementById('adminRolePill').textContent.trim();
    })()`);
    assert.equal(pill, '租户管理员', '应落在租户管理员后台');

    const upd = await admin(`/api/admin/agents/${agentId}`, { method: 'PUT', body: { tenantId: 'acme', pin: '7002' } });
    assert.equal(upd.data.pinChanged, true);

    // 数据报表不在预取缓存里，点击必然发一次真实请求，从而触发 401 回登录页
    await chrome.ev(`(() => { document.querySelector('.nav-item[data-section="data"]').click(); return true; })()`);
    await sleep(2500);
    const landed = await chrome.ev(`(() => ({
      url: location.pathname + location.search,
      tab: (document.querySelector('.role-tabs button.active') || {}).textContent,
      booted: document.getElementById('loginTenant') ? document.getElementById('loginTenant').options.length > 0 : false,
    }))()`);
    assert.equal(landed.url, '/login.html?role=tenantAdmin', '租户管理员会话失效应回到租户管理员标签：' + JSON.stringify(landed));
    assert.equal(landed.tab, '租户管理员', '登录页应选中租户管理员标签');

    await admin(`/api/admin/agents/${agentId}`, { method: 'DELETE', body: { tenantId: 'acme' } });
  });
});

test('工作台入口按角色显示：租户管理员免密进后台，普通客服不可见', { timeout: 150000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    await bootAgentPage(chrome, srv.base, '1001', 'a1');
    const visible = await chrome.ev(`(() => { const a = document.getElementById('adminLink'); return !!a && getComputedStyle(a).display !== 'none'; })()`);
    assert.equal(visible, true, '租户管理员应看到后台入口');

    await chrome.ev(`document.getElementById('adminLink').click(); true`);
    await waitFor(() => chrome.ev(`location.pathname === '/admin.html' && document.getElementById('adminRolePill').textContent.trim() === '租户管理员'`), { timeout: 10000 });
    const scoped = await chrome.ev(`(() => ({ pill: document.getElementById('adminRolePill').textContent.trim(), locked: document.getElementById('tenantSelect').disabled }))()`);
    assert.equal(scoped.pill, '租户管理员');
    assert.equal(scoped.locked, true, '免密进入后台也应锁定本租户');

    await chrome.ev(`document.getElementById('logoutBtn').click(); true`);
    await waitFor(() => chrome.ev(`location.pathname === '/login.html'`), { timeout: 8000 });

    await chrome.navigate(srv.base + '/login.html?role=agent', { wait: 800 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('loginAgent') && document.getElementById('loginAgent').options.length) break; await new Promise((r) => setTimeout(r, 200)); }
      const sel = document.getElementById('loginTenant');
      sel.value = 'acme';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      document.getElementById('loginAgent').value = 'a2';
      document.getElementById('loginPin').value = '1002';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(1800);
    await chrome.navigate(srv.base + '/agent.html', { wait: 1600 });
    await waitFor(() => chrome.ev(`(() => { const a = document.getElementById('adminLink'); return !!a && getComputedStyle(a).display === 'none'; })()`), { timeout: 10000 });
    const hidden = await chrome.ev(`(() => { const a = document.getElementById('adminLink'); return !a || getComputedStyle(a).display === 'none'; })()`);
    assert.equal(hidden, true, '普通客服不应看到后台入口');
  });
});

test('平台管理员从后台进工作台：租户筛选、完整接待、切租户', { timeout: 180000 }, async (t) => {
  if (!hasChrome) return t.skip('未找到 Chrome，跳过浏览器用例');
  await withEnv(async (srv, chrome) => {
    const mk = async (tenantId, name) => {
      const conv = await createConversation(srv.base, { tenantId, name });
      await conv.post('需要人工确认一下');
      await conv.handoff();
      return conv;
    };
    const acmeConv = await mk('acme', '巡视访客A');
    const globexConv = await mk('globex', '巡视访客B');
    await chrome.navigate(srv.base + '/login.html?role=admin', { wait: 1200 });
    await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.getElementById('adminPin')) break; await new Promise((r) => setTimeout(r, 250)); }
      document.getElementById('adminPin').value = '9000';
      document.getElementById('loginBtn').click();
      return true;
    })()`);
    await sleep(2000);
    await chrome.navigate(srv.base + '/admin.html', { wait: 1800 });
    await chrome.ev(`(() => { const s = document.getElementById('tenantSelect'); s.value = 'acme'; s.dispatchEvent(new Event('change', { bubbles: true })); return true; })()`);
    await sleep(1200);

    await chrome.ev(`document.getElementById('agentLink').click(); true`);
    await waitFor(() => chrome.ev(`location.pathname === '/agent.html' && document.getElementById('topAgent').textContent.includes('平台管理员')`), { timeout: 12000 });

    const chrome0 = await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) { if (document.querySelectorAll('.conv-item').length) break; await new Promise((r) => setTimeout(r, 250)); }
      const sel = document.getElementById('tenantFilter');
      return {
        tenantVisible: getComputedStyle(sel).display !== 'none',
        options: [...sel.options].map((o) => o.value),
        value: sel.value,
        head: document.getElementById('topAgent').textContent.trim(),
        headHref: document.getElementById('topAgent').getAttribute('href'),
        onlineHidden: getComputedStyle(document.querySelector('.online-toggle')).display === 'none',
        adminVisible: getComputedStyle(document.getElementById('adminLink')).display !== 'none',
        names: [...document.querySelectorAll('.conv-item')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(chrome0.tenantVisible, true, '巡视身份应在会话过滤器里看到租户下拉');
    assert.deepEqual(chrome0.options.sort(), ['acme', 'globex', 'nimbus']);
    assert.equal(chrome0.value, 'acme');
    assert.match(chrome0.head, /平台管理员 · 平台巡视/);
    assert.equal(chrome0.headHref, null, '巡视身份没有个人设置页');
    assert.equal(chrome0.onlineHidden, true, '巡视身份不参与在线接待开关');
    assert.equal(chrome0.adminVisible, true, '巡视身份应能直接回平台后台');
    assert.equal(chrome0.names.some((x) => x.includes('巡视访客A')), true, '应列出 acme 的会话');
    assert.equal(chrome0.names.some((x) => x.includes('巡视访客B')), false, '不应看到其他租户的会话');

    const replied = await chrome.ev(`(async () => {
      const item = [...document.querySelectorAll('.conv-item')].find((x) => x.textContent.includes('巡视访客A'));
      if (!item) return { err: '列表里没有巡视访客A' };
      item.click();
      for (let i = 0; i < 80; i++) { if (document.querySelector('.agent-page').classList.contains('show-thread')) break; await new Promise((r) => setTimeout(r, 50)); }
      for (let i = 0; i < 80; i++) { if (!document.querySelector('#threadBody .loading-block')) break; await new Promise((r) => setTimeout(r, 100)); }
      document.getElementById('replyInput').value = '平台巡视来处理了';
      document.getElementById('replyBtn').click();
      for (let i = 0; i < 100; i++) {
        if ([...document.querySelectorAll('#threadBody .msg.agent')].some((m) => m.textContent.includes('平台巡视来处理了'))) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      const mine = [...document.querySelectorAll('#threadBody .msg.agent')].find((m) => m.textContent.includes('平台巡视来处理了'));
      return { sent: !!mine, who: mine ? (mine.textContent || '') : '' };
    })()`);
    assert.equal(replied.sent, true, '巡视身份应能直接回复：' + JSON.stringify(replied));

    const seen = await acmeConv.conversation();
    const agentMsg = (seen.data.conversation.messages || []).filter((m) => m.role === 'agent').pop();
    assert.equal(agentMsg?.text, '平台巡视来处理了');
    assert.equal(agentMsg?.agentName, '平台管理员', '访客侧署名应为平台管理员');

    const switched = await chrome.ev(`(() => {
      const sel = document.getElementById('tenantFilter');
      sel.value = 'globex';
      sel.dispatchEvent(new Event('change', { bubbles: true }));
      return true;
    })()`);
    assert.equal(switched, true);
    await sleep(3000);
    const after = await chrome.ev(`(async () => {
      for (let i = 0; i < 80; i++) {
        if (location.pathname === '/agent.html' && document.getElementById('tenantFilter').value === 'globex'
            && document.querySelectorAll('.conv-item').length) break;
        await new Promise((r) => setTimeout(r, 200));
      }
      return {
        path: location.pathname,
        tenant: document.getElementById('topTenant').textContent.trim(),
        names: [...document.querySelectorAll('.conv-item')].map((x) => x.textContent),
      };
    })()`);
    assert.equal(after.path, '/agent.html', '切租户后应停留在工作台');
    assert.equal(after.names.some((x) => x.includes('巡视访客B')), true, '切租户后应看到 globex 的会话：' + JSON.stringify(after.names));
    assert.equal(after.names.some((x) => x.includes('巡视访客A')), false, '切走后不应再看到 acme 的会话');
    assert.ok(after.tenant, '顶栏应显示新租户名');
  });
});
