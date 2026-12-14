import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, createConversation, loginAgent, loginAdmin, loginTenantAdmin, makeClient, waitFor, sleep, pinFor } from './helpers.mjs';

let srv;
before(async () => { srv = await startServer(); });
after(async () => { srv?.stop(); });

const API = () => srv.base;

test('创建会话后 AI 能给出带引用的回答', async () => {
  const conv = await createConversation(API());
  const q = await conv.post('发布流程是什么？');
  assert.equal(q.status, 200);
  const at = q.data.message.at;
  const replied = await waitFor(async () => {
    const r = await conv.conversation();
    const msgs = r.data.conversation.messages;
    const bot = msgs.find((m) => m.role === 'bot' && m.at > at && m.text.length > 20);
    return bot || null;
  }, { timeout: 8000 });
  assert.ok(replied, 'AI 应在 8s 内回复');
  assert.match(replied.text, /发布/);
  assert.ok(Array.isArray(replied.citations) && replied.citations.length >= 1, '知识库回答应带引用');
});

test('转人工立即返回快照，并取消仍在流式输出的 AI 回答', async () => {
  const conv = await createConversation(API());
  const q = await conv.post('发布流程是什么？');
  assert.equal(q.status, 200);
  const h = await conv.handoff();
  assert.equal(h.status, 200);
  assert.equal(h.data.ok, true);
  assert.ok(h.data.conversation, '转人工响应应包含会话快照');
  assert.ok(h.data.conversation.messages.length >= 2, '快照应包含已有消息');
  assert.ok(['QUEUED', 'ASSIGNED'].includes(h.data.conversation.status));

  await sleep(1800);
  const snap = (await conv.conversation()).data.conversation;
  const handoffAt = Date.parse(snap.handoffAt);
  const lateBots = snap.messages.filter((m) => m.role === 'bot' && Date.parse(m.at) > handoffAt);
  assert.equal(lateBots.length, 0, '转人工后不应再追加 AI 回答');
});

test('其他客服回复已分配会话时自动接管', async () => {
  const conv = await createConversation(API());
  await conv.post('你好');
  await conv.handoff();
  let snap = (await conv.conversation()).data.conversation;
  let assignee = snap.assignee ? snap.assignee.id : '';
  if (!assignee) {
    const claimant = await loginAgent(API(), { agentId: 'a2', pin: '1002' });
    const r = await claimant(`/api/agent/conversations/${conv.id}/claim`, { method: 'POST' });
    assert.equal(r.status, 200);
    snap = (await conv.conversation()).data.conversation;
    assignee = snap.assignee.id;
  }
  const responderId = assignee === 'a2' ? 'a1' : 'a2';
  const pin = responderId === 'a1' ? '1001' : '1002';
  const agent = await loginAgent(API(), { agentId: responderId, pin });
  const rep = await agent(`/api/agent/conversations/${conv.id}/reply`, { method: 'POST', body: { text: '接管测试回复' } });
  assert.equal(rep.status, 200);
  snap = (await conv.conversation()).data.conversation;
  assert.equal(snap.assignee.id, responderId, '回复者应成为会话负责人');
  assert.ok(snap.messages.some((m) => m.role === 'system' && m.text.includes('已接管会话')), '应出现接管系统消息');
});

test('访客与客服双向已读回执', async () => {
  const conv = await createConversation(API());
  await conv.post('在吗？');
  await conv.handoff();
  let snap = (await conv.conversation()).data.conversation;
  let agentId = snap.assignee ? snap.assignee.id : '';
  let agent;
  if (!agentId) {
    agent = await loginAgent(API(), { agentId: 'a1', pin: '1001' });
    assert.equal((await agent(`/api/agent/conversations/${conv.id}/claim`, { method: 'POST' })).status, 200);
    agentId = 'a1';
  } else {
    agent = await loginAgent(API(), { agentId, pin: agentId === 'a1' ? '1001' : '1002' });
  }

  const read = await agent(`/api/agent/conversations/${conv.id}/read`, { method: 'POST' });
  assert.equal(read.status, 200);
  snap = (await conv.conversation()).data.conversation;
  assert.ok(snap.agentReadAt, '客服读取后 agentReadAt 应有值');

  const rep = await agent(`/api/agent/conversations/${conv.id}/reply`, { method: 'POST', body: { text: '已读回执测试回复' } });
  assert.equal(rep.status, 200);
  const vread = await conv.read();
  assert.equal(vread.status, 200);
  assert.ok(vread.data.readAt);

  const detail = await agent(`/api/agent/conversations/${conv.id}`);
  const v = detail.data.conversation.visitorReadAt;
  assert.ok(v, '访客读取后 visitorReadAt 应有值');
  assert.ok(Date.parse(v) >= Date.parse(rep.data.message.at), '访客已读水位应覆盖客服回复');
});

test('粘贴截图上传：PNG 可传、伪装内容拒绝、超限拒绝、可随消息发送', async () => {
  const conv = await createConversation(API());
  const qs = `token=${encodeURIComponent(conv.token)}`;
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
    'base64',
  );

  const okUp = await fetch(`${API()}/api/conversations/${conv.id}/uploads?${qs}&name=${encodeURIComponent('截图-1.png')}`, {
    method: 'POST', headers: { 'content-type': 'image/png' }, body: png,
  });
  assert.equal(okUp.status, 200);
  const att = (await okUp.json()).attachment;
  assert.equal(att.kind, 'image');
  assert.equal((await fetch(API() + att.url)).status, 401, '附件不再是能力 URL，匿名不可读');
  const img = await fetch(`${API()}${att.url}${att.url.includes('?') ? '&' : '?'}${qs}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');

  const fake = await fetch(`${API()}/api/conversations/${conv.id}/uploads?${qs}&name=x.png`, {
    method: 'POST', headers: { 'content-type': 'image/png' }, body: 'not really a png',
  });
  assert.equal(fake.status, 400);

  const big = await fetch(`${API()}/api/conversations/${conv.id}/uploads?${qs}&name=x.png`, {
    method: 'POST', headers: { 'content-type': 'image/png' }, body: Buffer.alloc(10 * 1024 * 1024 + 1),
  });
  assert.equal(big.status, 413);

  const msg = await conv.post('', { attachments: [att.id] });
  assert.equal(msg.status, 200);
  assert.equal(msg.data.message.attachments[0].id, att.id);
  const snap = (await conv.conversation()).data.conversation;
  const saved = snap.messages.find((m) => m.id === msg.data.message.id);
  assert.ok(saved.attachments && saved.attachments.length === 1, '消息应携带附件');
});

test('SSE 推送访客消息与 AI 流式事件', async () => {
  const conv = await createConversation(API());
  const ac = new AbortController();
  const res = await fetch(`${API()}/api/conversations/${conv.id}/stream?token=${encodeURIComponent(conv.token)}`, { signal: ac.signal });
  assert.equal(res.status, 200);
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let text = '';
  const loop = (async () => {
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        text += dec.decode(value, { stream: true });
        if (text.includes('event: bot_end')) break;
      }
    } catch {}
  })();
  await sleep(250);
  const q = await conv.post('发布流程是什么？');
  assert.equal(q.status, 200);
  await Promise.race([loop, sleep(8000)]);
  ac.abort();
  assert.ok(text.includes('event: message'), '应收到访客消息事件');
  assert.ok(text.includes('event: bot_start'), '应收到 AI 开始事件');
  assert.ok(text.includes('event: bot_end'), '应收到 AI 结束事件');
});

test('访客可以结束会话，重复结束幂等', async () => {
  const conv = await createConversation(API(), { name: '访客结案用例' });
  const q = await conv.post('你好');
  assert.equal(q.status, 200);
  const close = await fetch(`${API()}/api/conversations/${conv.id}/close`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: conv.token }),
  });
  assert.equal(close.status, 200);
  const data = await close.json();
  assert.equal(data.conversation.status, 'CLOSED');
  assert.ok(data.conversation.messages.some((m) => m.role === 'system' && m.text.includes('访客结束')), '应有访客结束的系统消息');

  const again = await fetch(`${API()}/api/conversations/${conv.id}/close`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ token: conv.token }),
  });
  assert.equal(again.status, 200, '重复结束应幂等');
  assert.equal((await again.json()).alreadyClosed, true);
});

test('客服结束会话幂等，不因重复点击报错', async () => {
  const conv = await createConversation(API(), { name: '客服结案用例' });
  await conv.post('你好');
  await conv.handoff();
  const agent = await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  const close = await agent(`/api/agent/conversations/${conv.id}/close`, { method: 'POST', body: { note: '已处理' } });
  assert.equal(close.status, 200);
  assert.equal(close.data.ok, true);
  const again = await agent(`/api/agent/conversations/${conv.id}/close`, { method: 'POST', body: { note: '' } });
  assert.equal(again.status, 200);
  assert.equal(again.data.alreadyClosed, true);
});

test('快捷查询可以按知识库标题命中文档', async () => {
  const agent = await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  const r = await agent(`/api/agent/lookup?q=${encodeURIComponent('发布流程与回滚')}`);
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.data.docs) && r.data.docs.length >= 1, '应返回知识库文档结果');
  assert.equal(r.data.docs[0].title, '发布流程与回滚');
});

test('值班支持按月与固定配置，并参与转人工路由', async () => {
  const admin = await loginAdmin(API());
  const tenantId = 'globex';
  const duty = await admin(`/api/admin/duty?tenant=${tenantId}`);
  for (const r of duty.data.rules) {
    await admin(`/api/admin/duty/rule/${r.id}`, { method: 'DELETE', body: { tenantId } });
  }
  for (const o of duty.data.overrides) {
    await admin(`/api/admin/duty/override/${o.id}`, { method: 'DELETE', body: { tenantId } });
  }
  const g1 = await loginAgent(API(), { tenantId: 'globex', agentId: 'g1', pin: '2001' });
  assert.equal((await g1('/api/agent/status', { method: 'PUT', body: { online: true } })).status, 200);

  const month = new Date(Date.now() + 8 * 3600 * 1000).getUTCMonth() + 1;
  const m = await admin('/api/admin/duty/monthly', { method: 'POST', body: { tenantId, month, agentIds: ['g1'] } });
  assert.equal(m.status, 200);
  const conv1 = await createConversation(API(), { tenantId, name: '按月路由' });
  const h1 = await conv1.handoff();
  assert.equal(h1.status, 200);
  assert.equal(h1.data.conversation.status, 'ASSIGNED');
  assert.equal(h1.data.conversation.assignee.id, 'g1', '应按当月配置路由到 g1');

  assert.equal((await admin(`/api/admin/duty/monthly/${m.data.monthly.id}`, { method: 'DELETE', body: { tenantId } })).status, 200);
  const f = await admin('/api/admin/duty/fixed', { method: 'PUT', body: { tenantId, agentIds: ['g1'] } });
  assert.equal(f.status, 200);
  const conv2 = await createConversation(API(), { tenantId, name: '固定路由' });
  const h2 = await conv2.handoff();
  assert.equal(h2.status, 200);
  assert.equal(h2.data.conversation.status, 'ASSIGNED');
  assert.equal(h2.data.conversation.assignee.id, 'g1', '无星期/按月命中时应走固定值班');
});

test('提问表单开启后：缺模块返回表单，选模块直接派单', async () => {
  const admin = await loginAdmin(API());
  const tenantId = 'globex';
  const g1 = await loginAgent(API(), { tenantId: 'globex', agentId: 'g1', pin: '2001' });
  await g1('/api/agent/status', { method: 'PUT', body: { online: false } });

  const saved = await admin('/api/admin/settings', { method: 'PUT', body: {
    tenantId,
    handoffForm: {
      enabled: true,
      title: '请选择模块',
      help: '选择后直接派给模块负责人',
      domains: [
        { label: '平台域', agentId: 'g1' },
        { label: '告警域', agentId: 'g2' },
      ],
    },
  } });
  assert.equal(saved.status, 200);
  const domains = saved.data.settings.handoffForm.domains;
  assert.equal(domains.length, 2);

  const publicTenants = await fetch(`${API()}/api/public/tenants`).then((r) => r.json());
  const globex = publicTenants.tenants.find((t) => t.id === tenantId);
  assert.equal(globex.handoffForm.enabled, true);
  assert.equal(globex.handoffForm.options.length, 2);

  const conv = await createConversation(API(), { tenantId, name: '表单缺模块' });
  const missing = await conv.handoff();
  assert.equal(missing.status, 428);
  assert.equal(missing.data.needForm, true);
  assert.ok(missing.data.handoffForm.options.length >= 2);

  const h = await conv.handoff({ domainId: domains[0].id });
  assert.equal(h.status, 200);
  assert.equal(h.data.conversation.status, 'ASSIGNED');
  assert.equal(h.data.conversation.assignee.id, 'g1', '选模块后应直接派给模块负责人（即使其离线）');
  assert.equal(h.data.conversation.meta.module, '平台域');
  assert.ok(h.data.conversation.messages.some((m) => m.role === 'system' && m.text.includes('已按模块「平台域」')), '应有模块派单系统消息');
});

test('输入“转人工”时自动弹出表单，而不是直接排队', async () => {
  const admin = await loginAdmin(API());
  await admin('/api/admin/settings', { method: 'PUT', body: {
    tenantId: 'globex',
    handoffForm: { enabled: true, title: '请选择模块', help: '', domains: [{ label: '平台域', agentId: 'g1' }, { label: '告警域', agentId: 'g2' }] },
  } });
  const conv = await createConversation(API(), { tenantId: 'globex', name: '文本转人工' });
  const r = await conv.post('转人工');
  assert.equal(r.status, 200);
  assert.equal(r.data.needHandoffForm, true, '开启表单后应返回表单配置');
  assert.ok(r.data.handoffForm.options.length >= 2);
  const snap = (await conv.conversation()).data.conversation;
  assert.equal(snap.status, 'BOT', '未选择模块前不应转人工');
});

test('JSON 表单：多字段校验、URL/描述入会话、模块直派', async () => {
  const admin = await loginAdmin(API());
  const schema = {
    title: '请补充转人工信息',
    description: '选择模块并填写链接和描述',
    dispatchField: 'module',
    fields: [
      { name: 'module', label: '问题所属模块', type: 'select', required: true, options: [
        { label: '发布域', value: 'release', agentId: 'a1' },
        { label: '测试域', value: 'test', agentId: 'a2' },
      ] },
      { name: 'url', label: '相关链接', type: 'url', required: true, placeholder: 'https://…' },
      { name: 'desc', label: '问题描述', type: 'textarea', required: true },
    ],
  };
  const saved = await admin('/api/admin/settings', { method: 'PUT', body: { tenantId: 'acme', handoffForm: { enabled: true, schema } } });
  assert.equal(saved.status, 200);
  const publicTenants = await fetch(`${API()}/api/public/tenants`).then((r) => r.json());
  const acme = publicTenants.tenants.find((t) => t.id === 'acme');
  assert.deepEqual(acme.handoffForm.fields.map((f) => f.type), ['select', 'url', 'textarea']);
  assert.equal(acme.handoffForm.fields[1].required, true);

  const conv = await createConversation(API(), { name: 'JSON 表单用例' });
  const missing = await conv.handoff({ formData: { module: 'release' } });
  assert.equal(missing.status, 422);
  assert.ok(missing.data.fields.some((f) => f.field === 'url'), '应校验 URL 必填');
  assert.ok(missing.data.fields.some((f) => f.field === 'desc'), '应校验描述必填');

  const badUrl = await conv.handoff({ formData: { module: 'release', url: 'example.com', desc: 'x' } });
  assert.equal(badUrl.status, 422);
  assert.ok(badUrl.data.fields.some((f) => f.field === 'url'));

  const ok = await conv.handoff({ formData: { module: 'release', url: 'https://example.com/t-1', desc: '发布后接口 502' } });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.conversation.status, 'ASSIGNED');
  assert.equal(ok.data.conversation.assignee.id, 'a1');
  assert.equal(ok.data.conversation.meta.module, '发布域');
  const summary = ok.data.conversation.messages.find((m) => m.role === 'system' && m.text.includes('访客提交转人工表单'));
  assert.ok(summary, '应有表单摘要系统消息');
  assert.match(summary.text, /相关链接：https:\/\/example\.com\/t-1/);
  assert.match(summary.text, /问题描述：发布后接口 502/);
});

test('客服列表支持状态与归属筛选；转派后原客服出现在“我参与的”', async () => {
  const conv = await createConversation(API(), { name: '归属筛选用例' });
  await conv.post('这个需要转给别的同学');
  await conv.handoff();
  let snap = (await conv.conversation()).data.conversation;
  let fromId = snap.assignee ? snap.assignee.id : '';
  if (!fromId) {
    const claimant = await loginAgent(API(), { tenantId: 'acme', agentId: 'a1', pin: '1001' });
    assert.equal((await claimant(`/api/agent/conversations/${conv.id}/claim`, { method: 'POST' })).status, 200);
    snap = (await conv.conversation()).data.conversation;
    fromId = snap.assignee.id;
  }
  const targetId = fromId === 'a1' ? 'a2' : 'a1';
  const pin = (id) => ({ a1: '1001', a2: '1002', a3: '1003' }[id]);
  const from = await loginAgent(API(), { tenantId: 'acme', agentId: fromId, pin: pin(fromId) });
  const target = await loginAgent(API(), { tenantId: 'acme', agentId: targetId, pin: pin(targetId) });
  const tr = await from(`/api/agent/conversations/${conv.id}/transfer`, { method: 'POST', body: { agentId: targetId } });
  assert.equal(tr.status, 200);

  const all = await from(`/api/agent/conversations?status=open&assignment=all`);
  assert.ok(all.data.conversations.some((c) => c.id === conv.id), '全部会话应包含');

  const mineFrom = await from(`/api/agent/conversations?status=open&assignment=mine`);
  assert.ok(!mineFrom.data.conversations.some((c) => c.id === conv.id), '转出后不再属于我的指派');

  const involved = await from(`/api/agent/conversations?status=open&assignment=involved`);
  assert.ok(involved.data.conversations.some((c) => c.id === conv.id), '转出后应出现在我参与的');

  const mineTarget = await target(`/api/agent/conversations?status=open&assignment=mine`);
  assert.ok(mineTarget.data.conversations.some((c) => c.id === conv.id), '目标客服应看到指派给我的');

  const involvedTarget = await target(`/api/agent/conversations?status=open&assignment=involved`);
  assert.ok(!involvedTarget.data.conversations.some((c) => c.id === conv.id), '当前责任人不出现在我参与的');
});

test('异常事件：筛选、新增、编辑、拉群与租户隔离', async () => {
  const agent = await loginAgent(API(), { tenantId: 'acme', agentId: 'a1', pin: '1001' });
  const list = await agent('/api/agent/incidents');
  assert.equal(list.status, 200);
  assert.ok(list.data.incidents.length >= 4, 'acme 应有多条演示异常事件');
  assert.ok(list.data.counts.total >= 4);

  const filtered = await agent('/api/agent/incidents?status=' + encodeURIComponent('处理中'));
  assert.equal(filtered.status, 200);
  assert.ok(filtered.data.incidents.every((x) => x.status === '处理中'));
  assert.ok(filtered.data.incidents.length >= 1);

  const badDate = await agent('/api/agent/incidents?from=2026-12-20&to=2026-12-01');
  assert.equal(badDate.status, 400, '开始日期晚于结束日期应被拒绝');

  const created = await agent('/api/agent/incidents', { method: 'POST', body: {
    title: '自动化用例：回调队列积压',
    level: 'P2',
    env: '预发',
    status: '处理中',
    category: '人工上报',
    description: '队列积压超过 1 万条，需要确认消费者扩容。',
    result: '已通知值班同学扩容。',
    ticketKey: 'T-9999',
  } });
  assert.equal(created.status, 200);
  const id = created.data.incident.id;
  assert.ok(id);
  assert.equal(created.data.incident.tenantId, 'acme');

  const updated = await agent(`/api/agent/incidents/${encodeURIComponent(id)}`, { method: 'PUT', body: {
    status: '已恢复',
    result: '扩容完成，队列回落到 200 条。',
  } });
  assert.equal(updated.status, 200);
  assert.equal(updated.data.incident.status, '已恢复');
  assert.match(updated.data.incident.result, /队列回落/);

  const missing = await agent('/api/agent/incidents', { method: 'POST', body: { title: '' } });
  assert.equal(missing.status, 422);

  const group = await agent(`/api/agent/incidents/${encodeURIComponent(id)}/group`, { method: 'POST' });
  assert.equal(group.status, 200);
  assert.equal(group.data.mock, true);
  assert.match(group.data.room.url, /mock-room\.invalid/);

  const other = await loginAgent(API(), { tenantId: 'globex', agentId: 'g1', pin: '2001' });
  const glist = await other('/api/agent/incidents');
  assert.equal(glist.status, 200);
  assert.ok(glist.data.counts.total >= 2);
  assert.ok(!glist.data.incidents.some((x) => x.id === id), '跨租户不应看到 acme 事件');
});

test('客服个人设置：资料与提醒偏好可保存并校验', async () => {
  const agent = await loginAgent(API(), { tenantId: 'acme', agentId: 'a1', pin: '1001' });
  const before = await agent('/api/agent/me');
  assert.equal(before.status, 200);
  assert.ok(before.data.profile && before.data.profile.nickname);

  const saved = await agent('/api/agent/profile', { method: 'PUT', body: {
    nickname: '小满同学',
    phone: '13800000000',
    avatarColor: '#5f7f9c',
    sound: false,
    flash: true,
    browserNotify: true,
  } });
  assert.equal(saved.status, 200);
  assert.equal(saved.data.profile.nickname, '小满同学');
  assert.equal(saved.data.profile.phone, '13800000000');
  assert.equal(saved.data.profile.sound, false);
  assert.equal(saved.data.profile.browserNotify, true);

  const after = await agent('/api/agent/me');
  assert.equal(after.data.profile.nickname, '小满同学', '刷新后应恢复已保存资料');

  const short = await agent('/api/agent/profile', { method: 'PUT', body: { nickname: 'x' } });
  assert.equal(short.status, 400);
  const badPhone = await agent('/api/agent/profile', { method: 'PUT', body: { phone: 'not-a-number' } });
  assert.equal(badPhone.status, 400);
});

test('客服列表支持关键词搜索与优先级排序', async () => {
  const agent = await loginAgent(API(), { tenantId: 'acme', agentId: 'a1', pin: '1001' });
  const search = await agent('/api/agent/conversations?status=all&assignment=all&q=' + encodeURIComponent('赵敏'));
  assert.equal(search.status, 200);
  assert.ok(search.data.conversations.length >= 1);
  assert.ok(search.data.conversations.every((c) => [c.visitorName, c.lastMessage?.text || ''].join(' ').includes('赵敏')
    || (c.tags || []).join(' ').includes('赵敏')));

  const sorted = await agent('/api/agent/conversations?status=all&assignment=all&sort=priority');
  assert.equal(sorted.status, 200);
  const rank = { P0: 0, P1: 1, P2: 2, P3: 3 };
  const ranks = sorted.data.conversations.map((c) => rank[c.priority] ?? 9);
  assert.deepEqual(ranks, ranks.slice().sort((a, b) => a - b), '优先级排序应有序');
});

test('后台数据看板接口：周期序列与指标可用', async () => {
  const admin = await loginAdmin(API());
  const seven = await admin('/api/admin/analytics?tenant=acme&days=7');
  assert.equal(seven.status, 200);
  assert.equal(seven.data.series.length, 7);
  assert.equal(seven.data.days, 7);
  assert.ok(seven.data.range.from <= seven.data.range.to);
  for (const key of ['total', 'today', 'open', 'handoffRate', 'resolutionRate', 'avgFirstResponseSec', 'avgCsat']) {
    assert.equal(typeof seven.data.metrics[key], 'number');
  }
  const thirty = await admin('/api/admin/analytics?tenant=acme&days=30');
  assert.equal(thirty.data.series.length, 30);
  const missing = await admin('/api/admin/analytics?tenant=nope&days=7');
  assert.equal(missing.status, 404);
});

test('派单策略：固定顺序与投诉规避真实影响转人工路由', async () => {
  const admin = await loginAdmin(API());
  await admin('/api/admin/settings', { method: 'PUT', body: { tenantId: 'acme', handoffForm: { enabled: false } } });
  const duty = await admin('/api/admin/duty?tenant=acme');
  for (const r of duty.data.rules) {
    await admin(`/api/admin/duty/rule/${encodeURIComponent(r.id)}`, { method: 'DELETE', body: { tenantId: 'acme' } });
  }
  const fixed = await admin('/api/admin/duty/fixed', { method: 'PUT', body: { tenantId: 'acme', agentIds: ['a1', 'a2'] } });
  assert.equal(fixed.status, 200);
  await admin('/api/admin/agents/a1', { method: 'PUT', body: { tenantId: 'acme', online: true } });
  await admin('/api/admin/agents/a2', { method: 'PUT', body: { tenantId: 'acme', online: true } });

  const cfg1 = await admin('/api/admin/dispatch', { method: 'PUT', body: {
    tenantId: 'acme', mode: 'fixedOrder', smart: false, avoidComplaintDays: 0, avoidBadReviewDays: 0,
  } });
  assert.equal(cfg1.status, 200);
  assert.equal(cfg1.data.dispatch.mode, 'fixedOrder');

  const c1 = await createConversation(API(), { name: '固定顺序用例' });
  const h1 = await c1.handoff();
  assert.equal(h1.status, 200);
  assert.equal(h1.data.conversation.assignee.id, 'a1', '固定顺序应优先选择列表中的 a1');

  const agent = await loginAgent(API(), { tenantId: 'acme', agentId: 'a1', pin: '1001' });
  const tag = await agent('/api/agent/conversations/c_demo_1/tags', { method: 'POST', body: { tags: ['投诉'], priority: 'P2' } });
  assert.equal(tag.status, 200);

  const cfg2 = await admin('/api/admin/dispatch', { method: 'PUT', body: {
    tenantId: 'acme', mode: 'fixedOrder', smart: true, avoidComplaintDays: 30, avoidBadReviewDays: 0, badReviewMaxScore: 2,
  } });
  assert.equal(cfg2.status, 200);
  assert.equal(cfg2.data.dispatch.smart, true);

  const c2 = await createConversation(API(), { name: '投诉规避用例' });
  const h2 = await c2.handoff();
  assert.equal(h2.status, 200);
  assert.equal(h2.data.conversation.assignee.id, 'a2', 'a1 命中投诉规避后应改派 a2');
});

test('工作台六态流转：挂起、恢复、解决、重新开启与无效关闭', async () => {
  const conv = await createConversation(API(), { name: '状态流转用例' });
  await conv.post('需要人工协助');
  const h = await conv.handoff();
  assert.equal(h.status, 200);
  const agentId = h.data.conversation.assignee ? h.data.conversation.assignee.id : '';
  const agent = agentId
    ? await loginAgent(API(), { agentId, pin: agentId === 'a1' ? '1001' : agentId === 'a2' ? '1002' : '1003' })
    : await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  if (!agentId) {
    assert.equal((await agent(`/api/agent/conversations/${conv.id}/claim`, { method: 'POST' })).status, 200);
  }
  const act = (action) => agent(`/api/agent/conversations/${conv.id}/state`, { method: 'POST', body: { action } });

  assert.equal((await act('suspend')).status, 200);
  let snap = (await conv.conversation()).data.conversation;
  assert.equal(snap.status, 'SUSPENDED');
  const blocked = await agent(`/api/agent/conversations/${conv.id}/reply`, { method: 'POST', body: { text: '挂起中回复' } });
  assert.equal(blocked.status, 409, '挂起状态应拒绝回复');

  assert.equal((await act('resume')).status, 200);
  snap = (await conv.conversation()).data.conversation;
  assert.equal(snap.status, 'ASSIGNED');

  assert.equal((await act('resolve')).status, 200);
  snap = (await conv.conversation()).data.conversation;
  assert.equal(snap.status, 'RESOLVED', 'acme 未开启待确认时应直接解决');

  assert.equal((await act('reopen')).status, 200);
  snap = (await conv.conversation()).data.conversation;
  assert.equal(snap.status, 'ASSIGNED');
  assert.ok(snap.messages.some((m) => m.text.includes('重新开启')));

  assert.equal((await act('invalid')).status, 200);
  snap = (await conv.conversation()).data.conversation;
  assert.equal(snap.status, 'CLOSED');
  assert.equal(snap.closeReason, 'invalid');
});

test('状态守卫：已结束会话不能接入或转交，转交需目标存在', async () => {
  const admin = await loginAdmin(API());
  const conv = await createConversation(API(), { name: '状态守卫用例' });
  await conv.post('需要人工协助');
  await conv.handoff();
  const snap = (await conv.conversation()).data.conversation;
  const agentId = snap.assignee ? snap.assignee.id : '';
  const agents = (await admin('/api/admin/agents?tenant=acme')).data.agents;
  const owner = agents.find((a) => a.id === agentId);
  const ownerAgent = owner
    ? await loginAgent(API(), { agentId: owner.id, pin: pinFor(owner.id) })
    : await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  if (!snap.assignee) assert.equal((await ownerAgent(`/api/agent/conversations/${conv.id}/claim`, { method: 'POST' })).status, 200);
  assert.equal((await ownerAgent(`/api/agent/conversations/${conv.id}/close`, { method: 'POST', body: {} })).status, 200);

  const otherId = agents.find((a) => a.id !== (owner ? owner.id : 'a1'));
  const other = await loginAgent(API(), { agentId: otherId.id, pin: pinFor(otherId.id) });
  const claim = await other(`/api/agent/conversations/${conv.id}/claim`, { method: 'POST' });
  assert.equal(claim.status, 409, '已关闭会话不能被再次接入');
  const transfer = await other(`/api/agent/conversations/${conv.id}/transfer`, { method: 'POST', body: { agentId: otherId.id } });
  assert.equal(transfer.status, 409, '已关闭会话不能转交');
  const involved = await other('/api/agent/conversations?status=all&assignment=involved');
  assert.ok(!involved.data.conversations.some((c) => c.id === conv.id), '被拒绝的接入不应写入参与人');

  const active = await createConversation(API(), { name: '转交目标校验' });
  await active.post('需要人工协助');
  await active.handoff();
  const aSnap = (await active.conversation()).data.conversation;
  const aAgent = aSnap.assignee
    ? await loginAgent(API(), { agentId: aSnap.assignee.id, pin: pinFor(aSnap.assignee.id) })
    : await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  if (!aSnap.assignee) await aAgent(`/api/agent/conversations/${active.id}/claim`, { method: 'POST' });
  assert.equal((await aAgent(`/api/agent/conversations/${active.id}/transfer`, { method: 'POST', body: { agentId: 'no_such_agent' } })).status, 404);
  assert.equal((await aAgent(`/api/agent/conversations/${active.id}/transfer`, { method: 'POST', body: { agentId: otherId.id } })).status, 200);
  const after = (await active.conversation()).data.conversation;
  assert.equal(after.assignee.id, otherId.id);
  assert.equal(after.status, 'ASSIGNED');
  assert.equal(after.closeReason, '');
});

test('值班与排班输入校验：非法时间/日期/顺序返回 400', async () => {
  const admin = await loginAdmin(API());
  const baseRule = { tenantId: 'acme', weekday: 1, start: '09:00', end: '18:00' };
  assert.equal((await admin('/api/admin/duty/rule', { method: 'POST', body: { ...baseRule, start: '99:99' } })).status, 400);
  assert.equal((await admin('/api/admin/duty/rule', { method: 'POST', body: { ...baseRule, end: 'x' } })).status, 400);
  assert.equal((await admin('/api/admin/duty/rule', { method: 'POST', body: { ...baseRule, weekday: 9 } })).status, 400);
  assert.equal((await admin('/api/admin/duty/rule', { method: 'POST', body: { ...baseRule, start: '18:00', end: '09:00' } })).status, 400);
  assert.equal((await admin('/api/admin/duty/rule', { method: 'POST', body: baseRule })).status, 200);

  const baseOv = { tenantId: 'acme', date: '2026-12-20', start: '09:00', end: '18:00' };
  assert.equal((await admin('/api/admin/duty/override', { method: 'POST', body: { ...baseOv, date: '2026-13-40' } })).status, 400);
  assert.equal((await admin('/api/admin/duty/override', { method: 'POST', body: { ...baseOv, start: '25:00' } })).status, 400);
  assert.equal((await admin('/api/admin/duty/override', { method: 'POST', body: baseOv })).status, 200);
});

test('删除客服：忙碌时拒绝，删除后清理值班与角色分组引用', async () => {
  const admin = await loginAdmin(API());
  const created = (await admin('/api/admin/agents', { method: 'POST', body: { tenantId: 'acme', name: '临时客服', pin: '7777' } })).data.agent;
  const consoleBefore = (await admin('/api/admin/console?tenant=acme')).data;
  await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'roleGroups',
    value: [...consoleBefore.roleGroups, { id: 'rg_tmp', name: '临时分组', agentIds: [created.id], scheduleMode: 'fixed', editor: '管理员' }],
  } });

  const conv = await createConversation(API(), { name: '删除客服用例' });
  await conv.post('需要人工协助');
  await conv.handoff();
  const snap = (await conv.conversation()).data.conversation;
  const agents = (await admin('/api/admin/agents?tenant=acme')).data.agents;
  const tmpAgent = await loginAgent(API(), { agentId: created.id, pin: '7777' });
  if (!snap.assignee) {
    assert.equal((await tmpAgent(`/api/agent/conversations/${conv.id}/claim`, { method: 'POST' })).status, 200);
  } else {
    const ownerAgent = await loginAgent(API(), { agentId: snap.assignee.id, pin: pinFor(snap.assignee.id) });
    assert.equal((await ownerAgent(`/api/agent/conversations/${conv.id}/transfer`, { method: 'POST', body: { agentId: created.id } })).status, 200);
  }
  const blocked = await admin(`/api/admin/agents/${created.id}`, { method: 'DELETE', body: { tenantId: 'acme' } });
  assert.equal(blocked.status, 400, '有进行中会话时删除应被拒绝');

  assert.equal((await tmpAgent(`/api/agent/conversations/${conv.id}/close`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await admin(`/api/admin/agents/${created.id}`, { method: 'DELETE', body: { tenantId: 'acme' } })).status, 200);
  const consoleAfter = (await admin('/api/admin/console?tenant=acme')).data;
  assert.ok(!consoleAfter.agents.some((a) => a.id === created.id), '客服应已删除');
  assert.ok(!JSON.stringify(consoleAfter.roleGroups).includes(created.id), '角色分组不应再引用已删除客服');
  assert.ok(!consoleAfter.roleGroups.some((g) => g.id === 'rg_tmp'), '空分组应被移除');
});

test('服务与产品评价独立提交，七星期租户与重复提交限制', async () => {
  const acmeConv = await createConversation(API(), { name: '评价用例' });
  await acmeConv.post('需要结束并评价');
  await acmeConv.handoff();
  const snap = (await acmeConv.conversation()).data.conversation;
  const agentId = snap.assignee ? snap.assignee.id : 'a1';
  const agent = await loginAgent(API(), { agentId, pin: agentId === 'a2' ? '1002' : '1001' });
  if (!snap.assignee) await agent(`/api/agent/conversations/${acmeConv.id}/claim`, { method: 'POST' });
  assert.equal((await agent(`/api/agent/conversations/${acmeConv.id}/close`, { method: 'POST', body: {} })).status, 200);

  const visitor = makeClient(API());
  const rating = await visitor(`/api/conversations/${acmeConv.id}/csat`, {
    method: 'POST', body: { token: acmeConv.token, ratings: { service: 5, product: 4 } },
  });
  assert.equal(rating.status, 200);
  assert.equal(rating.data.ratings.service, 5);
  assert.equal(rating.data.ratings.product, 4);
  assert.equal(rating.data.ratings.mode, 5);

  const again = await visitor(`/api/conversations/${acmeConv.id}/csat`, {
    method: 'POST', body: { token: acmeConv.token, ratings: { service: 3, product: 3 } },
  });
  assert.equal(again.status, 409, '重复评价应被拒绝');

  const globex = await createConversation(API(), { tenantId: 'globex', name: '七星评价用例' });
  await globex.post('需要结束并评价');
  await globex.handoff();
  const gSnap = (await globex.conversation()).data.conversation;
  const gId = gSnap.assignee ? gSnap.assignee.id : 'g1';
  const gAgent = await loginAgent(API(), { tenantId: 'globex', agentId: gId, pin: gId === 'g2' ? '2002' : '2001' });
  if (!gSnap.assignee) await gAgent(`/api/agent/conversations/${globex.id}/claim`, { method: 'POST' });
  assert.equal((await gAgent(`/api/agent/conversations/${globex.id}/close`, { method: 'POST', body: {} })).status, 200);
  const gVisitor = makeClient(API());
  const seven = await gVisitor(`/api/conversations/${globex.id}/csat`, {
    method: 'POST', body: { token: globex.token, ratings: { service: 7, product: 6, document: 5 }, resolved: true },
  });
  assert.equal(seven.status, 200);
  assert.equal(seven.data.ratings.mode, 7);
  assert.equal(seven.data.ratings.document, 5);
});

test('工作台业务优先级排序与日期筛选校验', async () => {
  const agent = await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  const all = await agent('/api/agent/conversations?status=all&sort=business');
  assert.equal(all.status, 200);
  const ranks = all.data.conversations.map((c) => c.businessRank);
  assert.deepEqual(ranks, ranks.slice().sort((a, b) => a - b), '业务优先级应有序');
  assert.ok(all.data.conversations.some((c) => (c.flags || []).some((f) => f.key === 'complaint')), '应识别投诉标记');

  const badRange = await agent('/api/agent/conversations?status=all&from=2026-12-31&to=2026-12-01');
  assert.equal(badRange.status, 400);

  const suspended = await agent('/api/agent/conversations?status=suspended');
  assert.equal(suspended.status, 200);
  assert.ok(Array.isArray(suspended.data.conversations));
});

test('后台配置台：角色分组校验、支持者状态与工作台配置落库', async () => {
  const admin = await loginAdmin(API());
  const first = await admin('/api/admin/console?tenant=acme');
  assert.equal(first.status, 200);
  assert.ok(Array.isArray(first.data.roleGroups) && first.data.roleGroups.length >= 1, '应有角色分组');
  assert.ok(first.data.agents.every((a) => ['online', 'break', 'offline'].includes(a.supportStatus)));

  const base = first.data.roleGroups;
  const duplicate = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'roleGroups', value: [...base, { ...base[0], id: 'rg_dup' }],
  } });
  assert.equal(duplicate.status, 400, '重复组名应被拒绝');

  const empty = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'roleGroups', value: [{ id: 'rg_empty', name: '空组', agentIds: [], scheduleMode: 'weekday' }],
  } });
  assert.equal(empty.status, 400, '空值班人员分组应被拒绝');

  const added = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'roleGroups', value: [...base, { id: 'rg_new', name: '临时分组', agentIds: ['a1'], scheduleMode: 'fixed', editor: '管理员' }],
  } });
  assert.equal(added.status, 200);
  assert.ok(added.data.data.some((g) => g.id === 'rg_new'));
  const removed = await admin('/api/admin/console', { method: 'PUT', body: { tenantId: 'acme', section: 'roleGroups', value: base } });
  assert.equal(removed.status, 200);
  assert.ok(!removed.data.data.some((g) => g.id === 'rg_new'));

  const brk = await admin('/api/admin/supporter-status', { method: 'PUT', body: { tenantId: 'acme', agentId: 'a3', status: 'break' } });
  assert.equal(brk.status, 200);
  assert.equal(brk.data.agent.supportStatus, 'break');
  const list = await admin('/api/admin/supporter-status?tenant=acme');
  assert.equal(list.data.agents.find((a) => a.id === 'a3').supportStatus, 'break');
  const bad = await admin('/api/admin/supporter-status', { method: 'PUT', body: { tenantId: 'acme', agentId: 'a3', status: 'sleep' } });
  assert.equal(bad.status, 400);
  await admin('/api/admin/supporter-status', { method: 'PUT', body: { tenantId: 'acme', agentId: 'a3', status: 'offline' } });

  const wb = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'workbench', value: { requireConfirm: true, autoSuspend: true, autoSuspendMinutes: 45, pendingMinutes: 90 },
  } });
  assert.equal(wb.status, 200);
  const after = await admin('/api/admin/console?tenant=acme');
  assert.equal(after.data.workbench.requireConfirm, true);
  assert.equal(after.data.workbench.autoSuspendMinutes, 45);
  assert.equal(after.data.workbench.pendingMinutes, 90);
  await admin('/api/admin/console', { method: 'PUT', body: { tenantId: 'acme', section: 'workbench', value: { requireConfirm: false, autoSuspend: false } } });
});

test('用户端配置驱动访客侧，评价标签限 5 个，通知数值与 webhook 校验', async () => {
  const admin = await loginAdmin(API());
  const ut = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'userTerminal', value: {
      basic: { guide: '配置台写入的引导语', themeColor: '#5f7f9c', logoText: 'LD', features: ['问题咨询', '产品反馈'] },
      robot: { nickname: '支付助手' },
      conversation: { visitorClose: false },
      permanentButtons: [
        { id: 'pb_test_1', name: '查发布', desc: '填入发布问题', clickType: 'message', target: '发布流程是什么？', enabled: true },
        { id: 'pb_test_2', name: '停用按钮', desc: '', clickType: 'message', target: 'x', enabled: false },
      ],
      announcements: [{ id: 'an_test', title: '配置台公告', type: '服务公告', start: '2026-01-01', end: '2026-12-31', creator: '管理员', createdAt: '2026-01-01T00:00:00.000Z', status: true }],
    },
  } });
  assert.equal(ut.status, 200);
  assert.equal(ut.data.data.basic.guide, '配置台写入的引导语');
  const pubs = await fetch(API() + '/api/public/tenants').then((r) => r.json());
  const acme = pubs.tenants.find((t) => t.id === 'acme');
  assert.equal(acme.userTerminal.basic.guide, '配置台写入的引导语');
  assert.equal(acme.userTerminal.robot.nickname, '支付助手');
  assert.equal(acme.userTerminal.permanentButtons.length, 1, '停用按钮不应下发');
  assert.equal(acme.announcement.title, '配置台公告');

  const rating = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'rating', value: {
      mode: 7, badThreshold: 3, serviceEnabled: true, productEnabled: true, documentEnabled: true,
      serviceBadTags: ['a', 'b', 'c', 'd', 'e', 'f'], productBadTags: ['p1'], documentBadTags: ['d1', 'd2'],
    },
  } });
  assert.equal(rating.status, 200);
  assert.equal(rating.data.data.mode, 7);
  assert.equal(rating.data.data.serviceBadTags.length, 5, '差评标签最多 5 个');
  assert.equal(rating.data.data.documentEnabled, true);

  const badWh = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'notification', value: { support: { dispatch: { enabled: true, people: '', webhooks: [{ name: 'bad', url: 'http://mock.invalid/x' }] } } },
  } });
  assert.equal(badWh.status, 400, 'webhook 必须是 https');
  const okWh = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'notification', value: { support: { dispatch: { enabled: true, people: '林小满', webhooks: [{ name: '值班群', url: 'https://mock-hook.invalid/ld' }] } } },
  } });
  assert.equal(okWh.status, 200);
  const resp = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'notification', value: { support: { response: { thresholdMinutes: 2000, intervalMinutes: 0, maxTimes: 99 } } },
  } });
  assert.equal(resp.status, 200);
  assert.equal(resp.data.data.support.response.thresholdMinutes, 1440);
  assert.equal(resp.data.data.support.response.intervalMinutes, 1);
  assert.equal(resp.data.data.support.response.maxTimes, 10);
  assert.equal(resp.data.data.support.dispatch.people, '林小满', '保存响应卡片不应回滚派单卡片');
});

test('知识运营、OpenApi 与消息订阅配置', async () => {
  const admin = await loginAdmin(API());
  const k = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'knowledgeOps', value: {
      hotSearches: [{ word: '发布', count: 9, blocked: false }, { word: '敏感词', count: 2, blocked: true }],
      searchMatches: [{ id: 'sm_test', keyword: '发版', docId: 'd-release', enabled: true }],
    },
  } });
  assert.equal(k.status, 200);
  assert.equal(k.data.data.hotSearches[1].blocked, true);
  assert.equal(k.data.data.searchMatches[0].docId, 'd-release');

  const sys = await admin('/api/admin/console', { method: 'PUT', body: {
    tenantId: 'acme', section: 'system', value: {
      openApi: { enabled: true, appKey: 'ld_test_key', callbackUrl: 'https://mock-callback.invalid/test', ipWhitelist: '10.0.0.1' },
      subscribe: { enabled: true, events: ['conversation.created', 'rating.submitted'], endpoint: 'https://mock-subscribe.invalid/test' },
    },
  } });
  assert.equal(sys.status, 200);
  assert.equal(sys.data.data.openApi.enabled, true);
  assert.equal(sys.data.data.openApi.appSecret, '••••••', '密钥应脱敏返回');
  assert.equal(sys.data.data.subscribe.events.length, 2);
  assert.equal(sys.data.data.subscribe.secret, '••••••');
});

test('数据中心：核心指标、明细、搜索与人员考核共用派生数据', async () => {
  const admin = await loginAdmin(API());
  const r = await admin('/api/admin/datahub?tenant=acme&days=30');
  assert.equal(r.status, 200);
  const d = r.data;
  assert.equal(d.range.days, 30);
  assert.equal(d.series.length, 30);
  assert.ok(d.overview.total >= 1);
  assert.ok(Array.isArray(d.details) && d.details.length >= 1);
  const row = d.details[0];
  for (const key of ['id', 'tenantName', 'owner', 'status', 'channel', 'department', 'rounds', 'responseSec', 'resolveSec', 'valid', 'complaint', 'opinion', 'productScore', 'resolved']) {
    assert.ok(key in row, `明细应包含 ${key}`);
  }
  assert.ok(Array.isArray(d.searchRows));
  assert.ok(Array.isArray(d.knowledgeCards));
  assert.ok('total' in d.search && 'blocked' in d.search);
  assert.equal(d.monitor.supporters.length, 5, 'acme 应有五名支持者');
  assert.ok(Array.isArray(d.productScores));
  assert.equal(d.assessment.length, 5);
  assert.ok('within15' in d.assessment[0] && 'avgResolve' in d.assessment[0]);

  const all = await admin('/api/admin/datahub?tenant=all&days=7');
  assert.equal(all.status, 200);
  assert.ok(all.data.overview.total >= d.overview.total, '全部租户应不少于单租户');
});

test('Review 回归：资料脱敏、JSON 顶层校验与配置类型保护', async () => {
  const agent = await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  const prof = await agent('/api/agent/profile');
  assert.equal(prof.status, 200);
  assert.ok(prof.data.tenant.agents.every((a) => !('pin' in a)), '客服资料不应返回同事 PIN');
  assert.ok(!JSON.stringify(prof.data).includes('appSecret'), '客服资料不应返回系统密钥');
  assert.ok(!JSON.stringify(prof.data).includes('"secret"'), '客服资料不应返回订阅密钥');

  const nullBody = await makeClient(API())('/api/login', { method: 'POST', body: 'null' });
  assert.equal(nullBody.status, 400, 'null 请求体应返回 400');
  const arrayBody = await makeClient(API())('/api/login', { method: 'POST', body: '[]' });
  assert.equal(arrayBody.status, 400, '数组请求体应返回 400');

  const admin = await loginAdmin(API());
  await admin('/api/admin/console', { method: 'PUT', body: { tenantId: 'acme', section: 'system', value: { subscribe: { secret: 'review-secret' } } } });
  const settings = await admin('/api/admin/settings?tenant=acme');
  assert.equal(settings.status, 200);
  assert.equal(settings.data.settings.system.openApi.appSecret, '••••••', 'settings 视图应脱敏');
  assert.equal(settings.data.settings.system.subscribe.secret, '••••••', '订阅密钥应脱敏');

  const badValue = await admin('/api/admin/console', { method: 'PUT', body: { tenantId: 'acme', section: 'workbench', value: 'oops' } });
  assert.equal(badValue.status, 400, '配置值必须是对象');
  const badGroups = await admin('/api/admin/console', { method: 'PUT', body: { tenantId: 'acme', section: 'roleGroups', value: {} } });
  assert.equal(badGroups.status, 400, '角色分组必须是数组');

  const before = (await admin('/api/admin/console?tenant=acme')).data.userTerminal.basic.guide;
  const typeClash = await admin('/api/admin/console', { method: 'PUT', body: { tenantId: 'acme', section: 'userTerminal', value: { basic: [] } } });
  assert.equal(typeClash.status, 200);
  const after = (await admin('/api/admin/console?tenant=acme')).data.userTerminal.basic.guide;
  assert.equal(after, before, '数组不能覆盖对象配置');
});

test('Review 回归：BOT 接管补 handoffAt，待确认不提前写 resolvedAt', async () => {
  const conv = await createConversation(API(), { name: 'BOT接管用例' });
  await conv.post('发布流程是什么？');
  const agent = await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  assert.equal((await agent(`/api/agent/conversations/${conv.id}/claim`, { method: 'POST' })).status, 200);
  const snap = (await agent(`/api/agent/conversations/${conv.id}`)).data.conversation;
  assert.equal(snap.status, 'ASSIGNED');
  assert.ok(snap.handoffAt, 'BOT 会话被接管应补 handoffAt');

  const g = await createConversation(API(), { tenantId: 'globex', name: '待确认用例' });
  await g.post('需要人工协助');
  await g.handoff();
  const gSnap = (await g.conversation()).data.conversation;
  const gAgent = await loginAgent(API(), { tenantId: 'globex', agentId: gSnap.assignee ? gSnap.assignee.id : 'g1', pin: gSnap.assignee && gSnap.assignee.id === 'g2' ? '2002' : '2001' });
  if (!gSnap.assignee) assert.equal((await gAgent(`/api/agent/conversations/${g.id}/claim`, { method: 'POST' })).status, 200);
  assert.equal((await gAgent(`/api/agent/conversations/${g.id}/state`, { method: 'POST', body: { action: 'resolve' } })).status, 200);
  assert.equal((await g.conversation()).data.conversation.status, 'PENDING');

  const admin = await loginAdmin(API());
  const dh = await admin('/api/admin/datahub?tenant=globex&days=30');
  const row = dh.data.details.find((x) => x.id === g.id);
  assert.ok(row, '待确认会话应出现在明细中');
  assert.equal(row.status, 'PENDING');
  assert.equal(row.closedAt, null, '待确认不应有结案时间');
  assert.equal(row.resolveSec, null, '待确认不应计算解决时长');
});

test('公开工单检索：关键词/单号过滤、字段收敛与租户隔离', async () => {
  const home = await fetch(`${API()}/api/public/tickets?tenant=acme`);
  assert.equal(home.status, 200);
  const data = await home.json();
  assert.ok(data.tickets.length >= 5, 'acme 应有种子工单');
  assert.deepEqual(
    Object.keys(data.tickets[0]).sort(),
    ['key', 'owner', 'priority', 'status', 'title', 'type', 'updatedAt'].sort(),
    '公开接口只返回列表所需字段',
  );

  const byText = await (await fetch(`${API()}/api/public/tickets?tenant=acme&q=${encodeURIComponent('回调')}`)).json();
  assert.ok(byText.tickets.some((x) => x.key === 'T-1042'), '关键词应命中支付回调工单');

  const byKey = await (await fetch(`${API()}/api/public/tickets?tenant=acme&q=t-1051`)).json();
  assert.deepEqual(byKey.tickets.map((x) => x.key), ['T-1051'], '单号检索应忽略大小写');

  const none = await (await fetch(`${API()}/api/public/tickets?tenant=acme&q=${encodeURIComponent('不存在的关键词zzz')}`)).json();
  assert.equal(none.tickets.length, 0);

  const globex = await (await fetch(`${API()}/api/public/tickets?tenant=globex`)).json();
  assert.ok(!globex.tickets.some((x) => x.key === 'T-1042'), '租户之间工单不应串号');

  assert.equal((await fetch(`${API()}/api/public/tickets?tenant=nope`)).status, 404);
});

test('后台与客服会话并存：双角色 Cookie 互不顶替，7 天滑动有效期', async () => {
  const login = (payload) => fetch(`${API()}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const adminRes = await login({ role: 'admin', pin: '9000' });
  assert.equal(adminRes.status, 200);
  const adminCookie = adminRes.headers.getSetCookie()[0];
  assert.match(adminCookie, /^ld_admin=/, '管理员会话应写入独立 Cookie');
  assert.match(adminCookie, /Max-Age=604800/, '会话有效期应为 7 天');

  const agentRes = await login({ role: 'agent', tenantId: 'acme', agentId: 'a1', pin: '1001' });
  assert.equal(agentRes.status, 200);
  const agentCookie = agentRes.headers.getSetCookie()[0];
  assert.match(agentCookie, /^ld_agent=/, '客服会话应写入独立 Cookie');

  const both = { Cookie: `${adminCookie.split(';')[0]}; ${agentCookie.split(';')[0]}` };
  assert.equal((await fetch(`${API()}/api/admin/overview?tenant=acme`, { headers: both })).status, 200, '同一浏览器两个控制台应同时有效');
  assert.equal((await fetch(`${API()}/api/agent/conversations?status=open`, { headers: both })).status, 200);
  const meAgent = await (await fetch(`${API()}/api/me?role=agent`, { headers: both })).json();
  assert.equal(meAgent.user.role, 'agent', '/api/me 可按角色取会话');
  const meAdmin = await (await fetch(`${API()}/api/me?role=admin`, { headers: both })).json();
  assert.equal(meAdmin.user.role, 'admin');

  const onlyAgent = { Cookie: agentCookie.split(';')[0] };
  assert.equal((await fetch(`${API()}/api/admin/overview?tenant=acme`, { headers: onlyAgent })).status, 401, '客服 Cookie 不能访问后台接口');

  const out = await fetch(`${API()}/api/logout`, { method: 'POST', headers: { ...onlyAgent, 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'agent' }) });
  assert.equal(out.status, 200);
  assert.ok(out.headers.getSetCookie().every((c) => /ld_agent=|ld_session=/.test(c)), '退出只清理当前角色与旧版 Cookie');
  assert.equal((await fetch(`${API()}/api/agent/conversations?status=open`, { headers: onlyAgent })).status, 200, '旧 Cookie 在服务端仍有效，仅浏览器清除');
  assert.equal((await fetch(`${API()}/api/admin/overview?tenant=acme`, { headers: both })).status, 200, '退出客服不影响后台会话');
});

test('租户管理员：后台锁定本租户，越权读写被拒绝', async () => {
  const ta = await loginTenantAdmin(API());
  const tenants = await ta('/api/admin/tenants');
  assert.equal(tenants.status, 200);
  assert.equal(tenants.data.scope, 'tenant');
  assert.equal(tenants.data.tenantId, 'acme');
  assert.deepEqual(tenants.data.tenants.map((t) => t.id), ['acme'], '租户管理员只应看到自己的租户');

  assert.equal((await ta('/api/admin/overview?tenant=globex')).status, 403, '不应读取其他租户数据');
  assert.equal((await ta('/api/admin/agents', { method: 'POST', body: { tenantId: 'globex', name: '越权成员', pin: '9999' } })).status, 403, '不应写入其他租户');
  assert.equal((await ta('/api/admin/agents?tenant=globex')).status, 403);

  const all = await ta('/api/admin/overview?tenant=all');
  assert.equal(all.status, 200, 'tenant=all 应被收窄到本租户');
  assert.equal(all.data.tenantId, 'acme');

  const put = await ta('/api/admin/agents/a4', { method: 'PUT', body: { tenantId: 'acme', role: 'tenantAdmin' } });
  assert.equal(put.status, 200, '租户管理员应能在本租户内调整成员角色');
  assert.equal(put.data.agent.role, 'tenantAdmin');
  await ta('/api/admin/agents/a4', { method: 'PUT', body: { tenantId: 'acme', role: 'agent' } });
});

test('租户管理员：工作台免密进入后台，普通客服与未授权账号被拒绝', async () => {
  const a1 = await loginAgent(API(), { agentId: 'a1', pin: '1001' });
  const enter = await a1('/api/agent/enter-admin', { method: 'POST' });
  assert.equal(enter.status, 200);
  const tenants = await a1('/api/admin/tenants');
  assert.equal(tenants.status, 200);
  assert.equal(tenants.data.scope, 'tenant');

  const a2 = await loginAgent(API(), { agentId: 'a2', pin: '1002' });
  assert.equal((await a2('/api/agent/enter-admin', { method: 'POST' })).status, 403, '普通客服不能进入后台');

  const plain = makeClient(API());
  const wrongRole = await plain('/api/login', { method: 'POST', body: { role: 'tenantAdmin', tenantId: 'acme', agentId: 'a2', pin: '1002' } });
  assert.equal(wrongRole.status, 403, '非租户管理员不能用租户管理员入口登录');
});

test('成员与权限：每个租户至少保留一名租户管理员', async () => {
  const admin = await loginAdmin(API());
  const demote = await admin('/api/admin/agents/a1', { method: 'PUT', body: { tenantId: 'acme', role: 'agent' } });
  assert.equal(demote.status, 400, '最后一名租户管理员不能被降级');
  const del = await admin('/api/admin/agents/a1', { method: 'DELETE', body: { tenantId: 'acme' } });
  assert.equal(del.status, 400, '最后一名租户管理员不能被删除');

  await admin('/api/admin/agents/a3', { method: 'PUT', body: { tenantId: 'acme', role: 'tenantAdmin' } });
  const ta3 = await loginTenantAdmin(API(), { agentId: 'a3', pin: '1003' });
  assert.equal((await ta3('/api/admin/tenants')).data.scope, 'tenant');
  await admin('/api/admin/agents/a3', { method: 'PUT', body: { tenantId: 'acme', role: 'agent' } });
  assert.equal((await ta3('/api/admin/tenants')).status, 401, '降级后已有后台会话立即失效');
  const plain = makeClient(API());
  const relogin = await plain('/api/login', { method: 'POST', body: { role: 'tenantAdmin', tenantId: 'acme', agentId: 'a3', pin: '1003' } });
  assert.equal(relogin.status, 403, '降级后不能再租户管理员登录');
});

test('跨租户会话不可读：管理员会话范围与会话租户一致才放行', async () => {
  const ta = await loginTenantAdmin(API());
  assert.equal((await ta('/api/conversations/c_demo_3')).status, 401, 'acme 租户管理员不能读取 globex 会话');
  assert.equal((await ta('/api/conversations/c_demo_3/stream')).status, 401, 'SSE 也不能跨租户订阅');

  const admin = await loginAdmin(API());
  assert.equal((await admin('/api/conversations/c_demo_3')).status, 200, '平台管理员可读取任意租户会话');

  const globex = await loginAgent(API(), { tenantId: 'globex', agentId: 'g1', pin: '2001' });
  assert.equal((await globex('/api/conversations/c_demo_3')).status, 200, '本租户客服可读取');
  const acme = await loginAgent(API(), { tenantId: 'acme', agentId: 'a2', pin: '1002' });
  assert.equal((await acme('/api/conversations/c_demo_3')).status, 401, '其他租户客服不可读取');
});

test('登录失败限流：同一账号连续试错后返回 429', async () => {
  const admin = await loginAdmin(API());
  const created = await admin('/api/admin/agents', { method: 'POST', body: { tenantId: 'acme', name: '限流临时账号', pin: '4242' } });
  assert.equal(created.status, 200);
  const agentId = created.data.agent.id;
  const c = makeClient(API());
  let last = null;
  for (let i = 0; i < 10; i += 1) {
    last = await c('/api/login', { method: 'POST', body: { role: 'agent', tenantId: 'acme', agentId, pin: '0000' } });
    assert.equal(last.status, 401, `第 ${i + 1} 次错误 PIN 应返回 401`);
  }
  const blocked = await c('/api/login', { method: 'POST', body: { role: 'agent', tenantId: 'acme', agentId, pin: '4242' } });
  assert.equal(blocked.status, 429, '达到失败上限后应拒绝尝试，即使 PIN 正确');
  assert.ok(blocked.headers.get('retry-after'), '应返回 Retry-After');

  assert.equal((await admin(`/api/admin/agents/${agentId}`, { method: 'DELETE', body: { tenantId: 'acme' } })).status, 200);
});

test('安全响应头与跨站写请求拦截', async () => {
  const headers = (await fetch(`${API()}/admin.html`)).headers;
  assert.equal(headers.get('x-content-type-options'), 'nosniff');
  assert.equal(headers.get('x-frame-options'), 'SAMEORIGIN');
  assert.match(headers.get('content-security-policy') || '', /frame-ancestors 'self'/);
  assert.equal(headers.get('referrer-policy'), 'same-origin');

  const cross = await fetch(`${API()}/api/logout`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' },
    body: JSON.stringify({ role: 'agent' }),
  });
  assert.equal(cross.status, 403, '跨站来源的写请求应被拒绝');
});

test('PIN 只存哈希：接口不回显、库里无明文', async () => {
  const admin = await loginAdmin(API());
  const list = await admin('/api/admin/agents?tenant=acme');
  assert.equal(list.status, 200);
  const a1 = list.data.agents.find((a) => a.id === 'a1');
  assert.equal(a1.hasPin, true, '应告知该成员已设置登录凭证');
  assert.equal('pin' in a1, false, '列表不应回显 pin 字段');

  const raw = JSON.parse(fs.readFileSync(path.join(srv.dataDir, 'db.json'), 'utf8'));
  const stored = raw.tenants.find((t) => t.id === 'acme').agents.find((a) => a.id === 'a1').pin;
  assert.equal(typeof stored, 'object', '库里 PIN 应是凭证对象');
  assert.ok(stored && stored.salt && stored.hash, '凭证应含 salt 与 hash');
  assert.equal(JSON.stringify(raw.settings.adminPin).includes('"9000"'), false, '平台管理员 PIN 不应是明文');
  assert.equal(JSON.stringify(stored).includes('1001'), false, '成员凭证里不应出现原 PIN');

  const created = await admin('/api/admin/agents', { method: 'POST', body: { tenantId: 'acme', name: '哈希校验账号', pin: '5353' } });
  assert.equal('pin' in created.data.agent, false, '新增响应也不应回显 PIN');
  assert.equal((await admin(`/api/admin/agents/${created.data.agent.id}`, { method: 'DELETE', body: { tenantId: 'acme' } })).status, 200);
});

test('改 PIN 吊销旧会话，非法 PIN 不落任何变更', async () => {
  const admin = await loginAdmin(API());
  const created = await admin('/api/admin/agents', { method: 'POST', body: { tenantId: 'acme', name: '轮换账号', pin: '5150', role: 'tenantAdmin' } });
  const agentId = created.data.agent.id;

  const agent = await loginAgent(API(), { agentId, pin: '5150' });
  const ta = await loginTenantAdmin(API(), { agentId, pin: '5150' });
  assert.equal((await agent('/api/agent/profile')).status, 200, '改 PIN 前客服会话可用');
  assert.equal((await ta('/api/admin/tenants')).status, 200, '改 PIN 前后台会话可用');

  const bad = await admin(`/api/admin/agents/${agentId}`, { method: 'PUT', body: { tenantId: 'acme', name: '不该生效的改名', pin: 'x' } });
  assert.equal(bad.status, 400, '非法 PIN 应直接拒绝');
  const afterBad = (await admin('/api/admin/agents?tenant=acme')).data.agents.find((a) => a.id === agentId);
  assert.equal(afterBad.name, '轮换账号', '校验失败时不应留下半更新');

  const upd = await admin(`/api/admin/agents/${agentId}`, { method: 'PUT', body: { tenantId: 'acme', pin: '6161' } });
  assert.equal(upd.status, 200);
  assert.equal(upd.data.pinChanged, true);
  assert.equal((await agent('/api/agent/profile')).status, 401, '改 PIN 后旧客服会话立即失效');
  assert.equal((await ta('/api/admin/tenants')).status, 401, '改 PIN 后旧后台会话立即失效');

  const plain = makeClient(API());
  assert.equal((await plain('/api/login', { method: 'POST', body: { role: 'agent', tenantId: 'acme', agentId, pin: '5150' } })).status, 401, '旧 PIN 不能再登录');
  const renewed = await loginAgent(API(), { agentId, pin: '6161' });
  assert.equal((await renewed('/api/agent/profile')).status, 200, '新 PIN 可重新登录');
  assert.equal((await admin(`/api/admin/agents/${agentId}`, { method: 'DELETE', body: { tenantId: 'acme' } })).status, 200);
});

test('附件读取需凭证：匿名 401、越权 403、访客 token 与本租户客服 200', async () => {
  const conv = await createConversation(API(), { name: '附件鉴权用例' });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 7)]);
  const up = await fetch(`${API()}/api/conversations/${conv.id}/uploads?name=shot.png&token=${encodeURIComponent(conv.token)}`, {
    method: 'POST', headers: { 'content-type': 'image/png' }, body: png,
  });
  const upBody = await up.json().catch(() => null);
  assert.equal(up.status, 200, JSON.stringify(upBody));
  const att = upBody.attachment;
  const fileUrl = API() + att.url;
  const withToken = (tok) => fetch(fileUrl + (fileUrl.includes('?') ? '&' : '?') + 'token=' + encodeURIComponent(tok));

  assert.equal((await fetch(fileUrl)).status, 401, '无凭证不应拿到附件');
  assert.equal((await withToken('wrong_token')).status, 403, '错误 token 应拒绝');
  assert.equal((await withToken(conv.token)).status, 200, '访客自己的会话 token 可读');

  const globex = await loginAgent(API(), { tenantId: 'globex', agentId: 'g1', pin: pinFor('g1') });
  assert.equal((await globex(att.url)).status, 403, '跨租户客服不可读附件');
  const acme = await loginAgent(API(), { agentId: 'a2', pin: pinFor('a2') });
  assert.equal((await acme(att.url)).status, 200, '本租户客服可读');
  const admin = await loginAdmin(API());
  assert.equal((await admin(att.url)).status, 200, '平台管理员可读');
});

test('旧版 Cookie（缺凭据版本）不能读会话、附件，也不能上传', async () => {
  // 模拟 D57 之前签发的会话：签名合法、角色与租户正确，但没有 pv
  const secret = fs.readFileSync(path.join(srv.dataDir, '.secret'), 'utf8').trim();
  const legacy = (payload) => {
    const body = Buffer.from(JSON.stringify({ ...payload, exp: Date.now() + 3600 * 1000 })).toString('base64url');
    const sig = crypto.createHmac('sha256', secret).update(body).digest('base64url');
    return 'ld_agent=' + encodeURIComponent(`${body}.${sig}`);
  };
  const conv = await createConversation(API(), { name: '旧会话吊销用例' });
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(24, 7)]);
  const up = await fetch(`${API()}/api/conversations/${conv.id}/uploads?name=legacy.png&token=${encodeURIComponent(conv.token)}`, {
    method: 'POST', headers: { 'content-type': 'image/png' }, body: png,
  });
  assert.equal(up.status, 200);
  const att = (await up.json()).attachment;

  const asLegacy = (pathname, opts = {}) => fetch(API() + pathname, {
    ...opts, redirect: 'manual',
    headers: { cookie: legacy({ role: 'agent', tenantId: 'acme', agentId: 'a1' }), ...(opts.headers || {}) },
  });

  assert.equal((await asLegacy('/api/agent/profile')).status, 401, '旧 Cookie 不应进工作台');
  assert.equal((await asLegacy(`/api/conversations/${conv.id}?staff=1`)).status, 401, '旧 Cookie 不应读到会话');
  assert.equal((await asLegacy(att.url)).status, 403, '旧 Cookie 不应读到附件');
  const put = await asLegacy(`/api/conversations/${conv.id}/uploads?name=forge.png`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: png });
  assert.equal(put.status, 401, '旧 Cookie 不应替访客上传附件');

  // 正常登录的客服同样这三项都应通过，证明上面是吊销而非功能坏掉
  const agent = await loginAgent(API(), { agentId: 'a1', pin: pinFor('a1') });
  assert.equal((await agent(`/api/conversations/${conv.id}?staff=1`)).status, 200);
  assert.equal((await agent(att.url)).status, 200);
});

test('巡视入口：仅平台管理员可签发，必须指定有效租户', async () => {
  const admin = await loginAdmin(API());
  assert.equal((await admin('/api/agent/enter', { method: 'POST', body: {} })).status, 400, '缺租户应拒绝');
  assert.equal((await admin('/api/agent/enter', { method: 'POST', body: { tenantId: 'nope_x' } })).status, 400, '未知租户应拒绝');

  const enter = await admin('/api/agent/enter', { method: 'POST', body: { tenantId: 'acme' } });
  assert.equal(enter.status, 200);
  const publicTenants = (await (await fetch(`${API()}/api/public/tenants`)).json()).tenants;
  assert.equal(enter.data.tenantName, publicTenants.find((t) => t.id === 'acme').name, '签发响应应回显租户名');
  assert.equal((await admin('/api/admin/tenants')).status, 200, '进工作台不影响后台会话（两份 Cookie 共存）');

  const ta = await loginTenantAdmin(API());
  assert.equal((await ta('/api/agent/enter', { method: 'POST', body: { tenantId: 'globex' } })).status, 403, '租户管理员不能跨租户巡视');
  const anon = makeClient(API());
  assert.equal((await anon('/api/agent/enter', { method: 'POST', body: { tenantId: 'acme' } })).status, 401, '未登录不能签发');
});

test('平台管理员巡视工作台：按租户读取、完整接待、可切换租户', async () => {
  const mine = await createConversation(API(), { tenantId: 'acme', name: '巡视访客A' });
  const theirs = await createConversation(API(), { tenantId: 'globex', name: '巡视访客B' });

  const admin = await loginAdmin(API());
  assert.equal((await admin('/api/agent/enter', { method: 'POST', body: { tenantId: 'acme' } })).status, 200);

  const me = await admin('/api/agent/me');
  assert.equal(me.status, 200);
  assert.equal(me.data.viaPlatform, true);
  assert.equal(me.data.agent.id, 'platform', '操作人应是合成身份');
  assert.equal(me.data.agent.name, '平台管理员');
  assert.deepEqual(me.data.tenants.map((t) => t.id).sort(), ['acme', 'globex', 'nimbus'], '巡视需要全部租户用于切换');
  assert.deepEqual((me.data.agents || []).map((a) => a.id).includes('platform'), false, '合成身份不该混进本租户客服列表');

  const ids = (list) => list.data.conversations.map((c) => c.id);
  assert.ok(ids(await admin('/api/agent/conversations?status=all')).includes(mine.id), '应看到本租户会话');
  assert.ok(!ids(await admin('/api/agent/conversations?status=all')).includes(theirs.id), '巡视会话仍按租户隔离');
  assert.equal((await admin(`/api/agent/conversations/${theirs.id}/reply`, { method: 'POST', body: { text: '越界' } })).status, 404, '跨租户写应被拒');

  assert.equal((await admin(`/api/agent/conversations/${mine.id}/claim`, { method: 'POST' })).status, 200, '巡视可接入');
  const reply = await admin(`/api/agent/conversations/${mine.id}/reply`, { method: 'POST', body: { text: '平台巡视回复' } });
  assert.equal(reply.status, 200, '巡视可回复');
  assert.equal((await admin(`/api/agent/conversations/${mine.id}/tags`, { method: 'POST', body: { tags: ['巡视'] } })).status, 200, '巡视可打标签');
  const detail = await admin(`/api/agent/conversations/${mine.id}`);
  const msg = detail.data.conversation.messages.find((m) => m.text === '平台巡视回复');
  assert.equal(msg.agentName, '平台管理员', '接待人署名应是平台管理员');
  assert.equal(detail.data.conversation.assignee.id, 'platform');
  const visitorView = await mine.conversation();
  assert.ok(visitorView.data.conversation.messages.some((m) => m.role === 'agent' && m.agentName === '平台管理员'), '访客侧同样看到平台管理员');

  const switchTo = await admin('/api/agent/enter', { method: 'POST', body: { tenantId: 'globex' } });
  assert.equal(switchTo.status, 200);
  const after = ids(await admin('/api/agent/conversations?status=all'));
  assert.ok(after.includes(theirs.id), '切换后应看到新租户会话');
  assert.ok(!after.includes(mine.id), '切换后旧租户不可见');

  assert.equal((await admin('/api/agent/profile', { method: 'PUT', body: { nickname: '巡视昵称' } })).status, 403, '巡视身份没有个人设置');
  assert.equal((await admin('/api/agent/status', { method: 'PUT', body: { online: true } })).status, 403, '巡视身份不参与在线排班');
  assert.equal((await admin(`/api/agent/conversations/${theirs.id}/transfer`, { method: 'POST', body: { agentId: 'platform' } })).status, 404, '合成身份不能被当作转派目标');
  assert.equal((await admin('/api/agent/enter-admin', { method: 'POST' })).status, 403, '巡视身份不能再换发后台会话');
  assert.equal((await admin('/api/agent/incidents', { method: 'POST', body: { title: '巡视上报', description: '跨租户可见性用例' } })).data.incident.reporter, '平台管理员', '事件上报人应是平台管理员');
});

test('巡视会话绑定平台凭据版本：pv 被改写作废，真实成员 Cookie 不能冒充巡视', async () => {
  const secret = fs.readFileSync(path.join(srv.dataDir, '.secret'), 'utf8').trim();
  const sign = (payload) => {
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${body}.${crypto.createHmac('sha256', secret).update(body).digest('base64url')}`;
  };

  const admin = await loginAdmin(API());
  await admin('/api/agent/enter', { method: 'POST', body: { tenantId: 'acme' } });
  const raw = decodeURIComponent(admin.cookie().split('; ').find((x) => x.startsWith('ld_agent=')).slice('ld_agent='.length));
  const payload = JSON.parse(Buffer.from(raw.split('.')[0], 'base64url').toString());
  assert.equal(payload.viaPlatform, true);
  assert.ok(payload.pv, '巡视会话应带上平台凭据版本');

  const same = makeClient(API());
  same.setCookie('ld_agent', raw);
  assert.equal((await same('/api/agent/me')).status, 200, '未改动的巡视会话可用');

  const tampered = makeClient(API());
  tampered.setCookie('ld_agent', sign({ ...payload, pv: 'deadbeef0000' }));
  assert.equal((await tampered('/api/agent/me')).status, 401, '凭据版本不符应即时失效');

  const noRole = makeClient(API());
  noRole.setCookie('ld_agent', sign({ role: 'agent', tenantId: 'acme', agentId: 'platform', pv: payload.pv, exp: Date.now() + 3600000 }));
  assert.equal((await noRole('/api/agent/me')).status, 401, '缺 viaPlatform 标记的 platform 身份不被承认');
});
