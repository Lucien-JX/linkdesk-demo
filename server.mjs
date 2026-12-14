import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const SECRET_FILE = path.join(DATA_DIR, '.secret');
const PUBLIC_DIR = path.join(__dirname, 'public');
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
const MAX_UPLOAD = 10 * 1024 * 1024;
const MAX_FILES_PER_MSG = 3;
const UPLOAD_EXT = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  pdf: 'application/pdf', txt: 'text/plain', log: 'text/plain', md: 'text/markdown',
  csv: 'text/csv', json: 'application/json', zip: 'application/zip',
};
const MIME_EXT = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'image/gif': 'gif', 'application/pdf': 'pdf', 'text/plain': 'txt', 'text/markdown': 'md', 'text/csv': 'csv', 'application/json': 'json', 'application/zip': 'zip', 'application/x-zip-compressed': 'zip' };
const PORT = Number(process.env.PORT || 8787);
const COOKIE = 'ld_session'; // 旧版单会话 Cookie，仍可读，便于升级时不掉线
const COOKIE_ROLE = { admin: 'ld_admin', agent: 'ld_agent' };
const SESSION_DAYS = 7;
// 演示凭证规则：4–12 位非空白；生产环境由自有身份体系决定强度（或不再使用 PIN）
const PIN_RULE = /^\S{4,12}$/;
const HOUR = 3600 * 1000;
const DAY = 24 * HOUR;
const LOGIN_WINDOW = 10 * 60 * 1000;
const LOGIN_MAX_PER_ACCOUNT = 10;
const LOGIN_MAX_PER_IP = 60;
const LOGIN_FAILS = new Map();
// scrypt 参数（OWASP 推荐档位）：种子/迁移在启动时就要用它，故放在常量区
const SCRYPT_OPTS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(UPLOAD_DIR, { recursive: true });
let SECRET;
if (fs.existsSync(SECRET_FILE)) {
  SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim();
} else {
  SECRET = crypto.randomBytes(32).toString('hex');
  try {
    fs.writeFileSync(SECRET_FILE, SECRET, { flag: 'wx' });
  } catch (e) {
    if (e.code === 'EEXIST') SECRET = fs.readFileSync(SECRET_FILE, 'utf8').trim();
    else throw e;
  }
}

const uid = (prefix) => prefix + crypto.randomBytes(8).toString('hex');
const nowIso = () => new Date().toISOString();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function finishSuspend(c) {
  if (!c.suspendStartedAt) return;
  c.suspendSec = (Number(c.suspendSec) || 0) + Math.max(0, Math.round((Date.now() - Date.parse(c.suspendStartedAt)) / 1000));
  c.suspendStartedAt = null;
}

function cnParts(ms = Date.now()) {
  const d = new Date(ms + 8 * HOUR);
  return {
    dateKey: d.toISOString().slice(0, 10),
    weekday: d.getUTCDay(),
    month: d.getUTCMonth() + 1,
    minutes: d.getUTCHours() * 60 + d.getUTCMinutes(),
  };
}

function cnDateKey(ms) {
  return cnParts(ms).dateKey;
}

function hmToMin(s) {
  const [h, m] = String(s || '00:00').split(':').map(Number);
  return (h || 0) * 60 + (m || 0);
}

function fmtTime(iso) {
  return iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false, timeZone: 'Asia/Shanghai' }) : '-';
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

function seedDb() {
  const now = Date.now();
  const at = (daysAgo, h, m) => {
    const d = new Date();
    d.setDate(d.getDate() - daysAgo);
    d.setHours(h, m, 0, 0);
    return d.getTime();
  };
  const iso = (ms) => new Date(ms).toISOString();
  const M = (role, text, ms, extra = {}) => ({ id: uid('m_'), role, text, at: iso(ms), ...extra });
  const citation = (docId, title, excerpt) => ({ docId, title, excerpt });

  const acmeDocs = [
    {
      id: 'd-release',
      title: '发布流程与回滚',
      keywords: ['发布', '上线', '部署', '回滚', '灰度', '发布单', '窗口'],
      body:
        'Acme Pay 常规发布窗口为每周二、周四 20:00-23:00。发布前需提前 1 个工作日提交发布单，并关联变更单与影响面评估。\n' +
        '发布采用灰度策略：5% → 30% → 100%，每档观察 10 分钟；核心接口错误率超过 0.5% 或 P99 超过基线 20% 时暂停并回滚。\n' +
        '回滚通过发布单上的“回滚”按钮执行，目标 5 分钟内完成；回滚后需在工单中记录原因并通知值班 SRE。\n' +
        '紧急修复可走 hotfix 通道，需要值班 SRE 与模块 owner 双人审批。',
    },
    {
      id: 'd-env',
      title: '预发环境申请',
      keywords: ['预发', '环境', '申请', '测试环境', '审批'],
      body:
        '预发环境通过工单系统申请，工单类型选择“环境申请”，填写分支、依赖服务、所需中间件和预计使用时长。\n' +
        '值班同学会在 2 小时内审批；审批通过后环境自动创建，使用时长默认 3 天，到期自动回收。\n' +
        '预发环境与生产隔离，不允许连接生产数据库；需要生产数据时使用脱敏快照。',
    },
    {
      id: 'd-duty',
      title: '值班与故障升级',
      keywords: ['值班', '升级', '故障', 'SRE', '排班', 'oncall'],
      body:
        '工作日 09:00-18:00 由研发值班同学处理咨询与工单；18:00-次日 09:00 由 SRE 值班。\n' +
        '故障升级顺序：当班研发 → 模块 owner → SRE 值班 → 值班主管。P1 故障需 5 分钟内响应并在故障群同步。\n' +
        '节假日值班以排班表为准；值班人可在后台配置的时间段内接手会话。',
    },
    {
      id: 'd-ticket',
      title: '工单规范',
      keywords: ['工单', '需求', '缺陷', 'bug', '复现', '规范'],
      body:
        '工单类型：需求、缺陷、环境、发布。缺陷工单必须包含复现步骤、期望结果、实际结果和相关日志。\n' +
        '需求工单需写明业务价值、影响范围和期望上线时间，评审通过后进入排期。\n' +
        '工单超过 2 个工作日无进展会自动提醒负责人，超过 5 个工作日升级给主管。',
    },
    {
      id: 'd-mr',
      title: '代码评审要求',
      keywords: ['代码', '评审', 'MR', 'approve', '覆盖率', '合并'],
      body:
        'MR 至少需要 1 位模块 owner approve，核心支付链路需要 2 位。\n' +
        'CI 必须通过单测、静态扫描和契约测试；覆盖率不得低于 70%。\n' +
        '禁止在发布窗口内合并高风险变更，紧急变更需走 hotfix 审批。',
    },
  ];

  const globexDocs = [
    {
      id: 'g-release',
      title: 'K8s 发布与灰度',
      keywords: ['发布', '灰度', 'K8s', '部署', '回滚', '金丝雀'],
      body:
        'Globex 云原生平台采用 Argo Rollouts 金丝雀发布：10% → 50% → 100%，每档观察 15 分钟。\n' +
        '发布单需关联 GitLab pipeline 和变更窗口；生产发布窗口为工作日 19:00-22:00。\n' +
        '异常时执行 kubectl argo rollouts abort 并回滚到上一版本，回滚后同步故障群。',
    },
    {
      id: 'g-alert',
      title: '告警值班与升级',
      keywords: ['告警', '值班', '升级', 'SRE', 'P1', '故障'],
      body:
        'Globex 告警分 P1-P4。P1 告警 5 分钟内响应，P2 为 15 分钟，P3/P4 在工作时间内处理。\n' +
        '值班采用一周轮换制，周一 10:00 交接；交接内容包括未闭环告警、变更冻结项和风险说明。\n' +
        '升级路径：值班 SRE → 平台 owner → 值班主管；P1 需拉故障群并指定 Incident Commander。',
    },
    {
      id: 'g-resource',
      title: '集群资源申请',
      keywords: ['资源', '集群', 'CPU', '内存', '扩容', '申请'],
      body:
        '新增命名空间或扩容资源需提交“资源申请”工单，注明业务、QPS 预估、CPU/内存需求和持续时长。\n' +
        '平台组在 1 个工作日内评估；超过 16C32G 的申请需要架构组会签。\n' +
        '临时压测资源最长保留 7 天，到期自动回收。',
    },
  ];

  const acmeExtraDocs = [
    {
      id: 'd-data',
      title: '数据看板口径说明',
      keywords: ['看板', '口径', '指标', '统计', '报表'],
      body:
        '会话总量按创建时间归档，转人工率 = 有 handoffAt 的会话 / 会话总量，解决率只统计已关闭或已解决的会话。\n' +
        '响应时长从转人工时刻到首条人工回复；解决时长从转人工到结案。跨天会话归属创建日。\n' +
        '看板默认按 Asia/Shanghai 自然日聚合，不支持自定义时区。',
    },
    {
      id: 'd-perf',
      title: '接口性能优化指引',
      keywords: ['性能', 'P99', '慢接口', '优化', '压测'],
      body:
        '接口 P99 超过基线 20% 需要登记性能工单，附火焰图与慢查询样本。\n' +
        '优先排查连接池、下游超时与序列化开销；压测使用预发环境，禁止直连生产压测。\n' +
        '优化上线后观察 30 分钟核心指标，再逐步全量。',
    },
    {
      id: 'd-sec',
      title: '敏感信息与合规',
      keywords: ['敏感', '合规', '脱敏', '密钥', '证件'],
      body:
        '工单、截图与聊天中不得出现完整证件号、银行卡号和生产密钥。\n' +
        '需要排查生产数据时使用脱敏快照，最小化授权并记录访问日志。\n' +
        '疑似泄露事件立即联系安全值班并保留现场，不要自行删除日志。',
    },
  ];

  const globexExtraDocs = [
    {
      id: 'g-log',
      title: '日志采集规范',
      keywords: ['日志', '采集', '漏采', '字段', '检索'],
      body:
        '业务日志统一走采集 sidecar，标准字段包含 trace_id、tenant、level 与耗时。\n' +
        '禁止打印完整请求体；敏感字段需脱敏后再落盘。\n' +
        '发现漏采先检查 sidecar 健康与采样率，再确认索引模板是否更新。',
    },
    {
      id: 'g-oncall',
      title: '值班交接清单',
      keywords: ['交接', '值班', '清单', '未闭环', '冻结'],
      body:
        '交接内容包括未闭环告警、进行中的变更、冻结窗口与已知风险。\n' +
        'P1 事件必须当面或语音交接，并指定下一班 Incident Commander。\n' +
        '交班后在值班群同步交接摘要，未闭环项挂到跟踪工单。',
    },
  ];

  const nimbusDocs = [
    {
      id: 'n-release',
      title: '模型发布与回滚',
      keywords: ['模型', '发布', '上线', '回滚', '灰度', '推理'],
      body:
        'Nimbus 模型发布采用影子流量 → 5% → 20% → 100% 四档灰度，每档观察 30 分钟。\n' +
        '发布前需提交模型卡（训练数据、评估指标、已知偏差）并关联发布单。\n' +
        '核心指标（准确率、延迟、拒答率）任一劣化超过 3% 即回滚到上一稳定版本。',
    },
    {
      id: 'n-data',
      title: '数据表变更申请',
      keywords: ['表结构', '变更', 'DDL', '申请', '审批'],
      body:
        '表结构变更通过数据工单申请，注明表名、变更类型、影响的下游任务与回滚方案。\n' +
        '新增字段需评估存储增长；删除或改类型必须提供双写与兼容期。\n' +
        '生产 DDL 在变更窗口（工作日 21:00-23:00）执行，变更后核对下游任务。',
    },
    {
      id: 'n-query',
      title: '慢查询排查',
      keywords: ['慢查询', 'SQL', '性能', '索引', '扫描'],
      body:
        '慢查询先看执行计划：全表扫描、数据倾斜和谓词未下推是最常见原因。\n' +
        '超过 30 秒的查询需拆分或改为异步任务；禁止在高峰期直连大表做全量扫描。\n' +
        '优化后用同一份样本对比耗时与扫描行数，并记录到性能工单。',
    },
    {
      id: 'n-label',
      title: '标注数据回流',
      keywords: ['标注', '回流', '数据集', '质检', '样本'],
      body:
        '标注结果按批次回流，批次需包含数据集版本、标注规范和质检抽样比例。\n' +
        '回流前执行一致性校验：字段完整率不低于 99%，重复样本低于 1%。\n' +
        '回流后的数据集打标签并登记到模型训练台账，禁止直接覆盖线上数据集。',
    },
    {
      id: 'n-perm',
      title: '数据权限申请',
      keywords: ['权限', '授权', '申请表', '脱敏', '审批'],
      body:
        '数据权限按最小必要原则申请，写明库表范围、字段范围与使用期限。\n' +
        '涉及个人信息或敏感字段需业务负责人与安全同学双审批。\n' +
        '权限默认 30 天到期，续期需重新说明用途。',
    },
    {
      id: 'n-task',
      title: '调度任务失败处理',
      keywords: ['调度', '任务', '失败', '重跑', '依赖'],
      body:
        '任务失败先看依赖上游是否完成，再检查资源队列与超时配置。\n' +
        '普通任务可在调度台一键重跑；有状态任务需先清理临时分区。\n' +
        '连续失败两次以上升级到值班同学，并在故障群同步影响范围。',
    },
    {
      id: 'n-api',
      title: '开放接口接入',
      keywords: ['API', '接口', '接入', '密钥', '鉴权'],
      body:
        '开放接口采用 appKey + 签名鉴权，密钥只在服务端保存，禁止写入前端或仓库。\n' +
        '接入前在预发环境完成联调与限流验证，默认配额 20 QPS。\n' +
        '回调地址必须为 https，签名失败按重试策略退避，连续失败会触发告警。',
    },
  ];

  const acmeTickets = [
    { key: 'T-1042', title: '支付回调偶发超时', type: '缺陷', status: '处理中', owner: '林小满', priority: 'P1', updatedAt: iso(at(0, 10, 18)), desc: '商户 M8801 在 9:40-10:00 出现回调 read timeout，疑似线程池打满。' },
    { key: 'T-1039', title: '新增退款原因字段', type: '需求', status: '待评审', owner: '周可', priority: 'P2', updatedAt: iso(at(1, 16, 30)), desc: '商户门户退款页增加“退款原因”下拉字段。' },
    { key: 'T-1051', title: '预发环境申请 merchant-portal', type: '环境', status: '已通过', owner: '陈一鸣', priority: 'P3', updatedAt: iso(at(2, 14, 0)), desc: 'merchant-portal feature/refund-reason 分支预发环境。' },
    { key: 'T-1048', title: '支付网关 12-11 发布单', type: '发布', status: '待执行', owner: '林小满', priority: 'P2', updatedAt: iso(at(1, 11, 20)), desc: '支付网关 v2.18.3 常规发布，灰度 5/30/100。' },
    { key: 'T-1036', title: '对账文件缺失告警', type: '缺陷', status: '已解决', owner: '陈一鸣', priority: 'P2', updatedAt: iso(at(4, 9, 10)), desc: '清算对账文件延迟导致告警，已调整调度窗口。' },
  ];

  const globexTickets = [
    { key: 'G-2201', title: '订单服务 CPU 毛刺', type: '缺陷', status: '处理中', owner: '王芳', priority: 'P2', updatedAt: iso(at(0, 2, 25)), desc: '凌晨 2 点订单服务 CPU 周期性毛刺，疑似定时任务重叠。' },
    { key: 'G-2198', title: '增加多集群灰度开关', type: '需求', status: '排期中', owner: '李哲', priority: 'P2', updatedAt: iso(at(3, 15, 0)), desc: '发布单支持按集群维度灰度。' },
    { key: 'G-2205', title: '预发集群资源申请', type: '环境', status: '待审批', owner: '王芳', priority: 'P3', updatedAt: iso(at(1, 10, 0)), desc: '预发集群扩容 8C16G。' },
  ];

  const acmeReleases = [
    { id: 'R-1210-01', tenantId: 'acme', service: '支付网关', env: '生产', version: 'v2.18.3', status: '成功', owner: '陈一鸣', startedAt: iso(now - 4 * HOUR), finishedAt: iso(now - 3 * HOUR) },
    { id: 'R-1210-02', tenantId: 'acme', service: '商户门户', env: '预发', version: 'v1.7.0', status: '进行中', owner: '周可', startedAt: iso(now - 40 * 60 * 1000), finishedAt: null },
    { id: 'R-1209-03', tenantId: 'acme', service: '清算核心', env: '生产', version: 'v3.2.1', status: '成功', owner: '陈一鸣', startedAt: iso(at(1, 20, 10)), finishedAt: iso(at(1, 21, 0)) },
    { id: 'R-1208-02', tenantId: 'acme', service: '支付网关', env: '生产', version: 'v2.18.2', status: '已回滚', owner: '林小满', startedAt: iso(at(2, 20, 30)), finishedAt: iso(at(2, 21, 10)) },
  ];

  const globexReleases = [
    { id: 'G-1210-01', tenantId: 'globex', service: '订单服务', env: '生产', version: 'v5.4.2', status: '成功', owner: '李哲', startedAt: iso(now - 2 * HOUR), finishedAt: iso(now - 90 * 60 * 1000) },
    { id: 'G-1210-02', tenantId: 'globex', service: 'API 网关', env: '预发', version: 'v2.9.0', status: '进行中', owner: '王芳', startedAt: iso(now - 20 * 60 * 1000), finishedAt: null },
  ];

  const nimbusTickets = [
    { key: 'N-3301', title: '推荐模型延迟抖动', type: '缺陷', status: '处理中', owner: '顾言', priority: 'P1', updatedAt: iso(at(0, 11, 12)), desc: '推荐模型 P99 从 180ms 抖动到 420ms，疑似特征服务超时。' },
    { key: 'N-3298', title: '数据集回流字段缺失', type: '缺陷', status: '待评审', owner: '罗成', priority: 'P2', updatedAt: iso(at(1, 15, 40)), desc: '回流批次缺少 label_source 字段，导致质检抽样无法对齐。' },
    { key: 'N-3305', title: '新增开放接口配额申请', type: '需求', status: '排期中', owner: '秦朗', priority: 'P3', updatedAt: iso(at(2, 10, 20)), desc: '合作方接入需要临时提升到 50 QPS，为期两周。' },
    { key: 'N-3290', title: '调度任务窗口调整', type: '需求', status: '已解决', owner: '白露', priority: 'P2', updatedAt: iso(at(4, 9, 30)), desc: '日批任务提前到 02:00，避开上游数仓产出高峰。' },
  ];

  const nimbusReleases = [
    { id: 'N-1210-01', tenantId: 'nimbus', service: '推荐模型', env: '生产', version: 'v3.7.2', status: '成功', owner: '顾言', startedAt: iso(now - 5 * HOUR), finishedAt: iso(now - 4 * HOUR) },
    { id: 'N-1210-02', tenantId: 'nimbus', service: '特征服务', env: '预发', version: 'v1.4.0', status: '进行中', owner: '白露', startedAt: iso(now - 30 * 60 * 1000), finishedAt: null },
    { id: 'N-1209-03', tenantId: 'nimbus', service: '推荐模型', env: '生产', version: 'v3.7.1', status: '已回滚', owner: '顾言', startedAt: iso(at(1, 21, 0)), finishedAt: iso(at(1, 21, 40)) },
  ];

  const acmeAgents = [
    { id: 'a1', name: '林小满', team: '支付网关组', pin: '1001', online: true, avatarColor: '#2f6fed', role: 'tenantAdmin' },
    { id: 'a2', name: '陈一鸣', team: 'SRE', pin: '1002', online: true, avatarColor: '#4a86f7' },
    { id: 'a3', name: '周可', team: '前端组', pin: '1003', online: false, avatarColor: '#2e9e6b' },
    { id: 'a4', name: '沈括', team: 'SRE', pin: '1004', online: false, avatarColor: '#5f7fbf' },
    { id: 'a5', name: '韩雪', team: '商户支持组', pin: '1005', online: false, avatarColor: '#5b6b82' },
  ];
  const globexAgents = [
    { id: 'g1', name: '王芳', team: '平台组', pin: '2001', online: true, avatarColor: '#8b7fd6', role: 'tenantAdmin' },
    { id: 'g2', name: '李哲', team: 'SRE', pin: '2002', online: false, avatarColor: '#c04a43' },
    { id: 'g3', name: '郭宁', team: '网关组', pin: '2003', online: false, avatarColor: '#4a86f7' },
  ];
  const nimbusAgents = [
    { id: 'n1', name: '顾言', team: '数据平台组', pin: '3001', online: true, avatarColor: '#5f7fbf', role: 'tenantAdmin' },
    { id: 'n2', name: '白露', team: '调度组', pin: '3002', online: true, avatarColor: '#2e9e6b' },
    { id: 'n3', name: '罗成', team: '数据质量组', pin: '3003', online: false, avatarColor: '#c04a43' },
    { id: 'n4', name: '秦朗', team: '开放接口组', pin: '3004', online: false, avatarColor: '#5b6b82' },
  ];

  const acmeDuty = [
    { id: 'dr-a-1', tenantId: 'acme', weekday: 1, start: '09:00', end: '18:00', agentIds: ['a1', 'a3'] },
    { id: 'dr-a-2', tenantId: 'acme', weekday: 2, start: '09:00', end: '18:00', agentIds: ['a1', 'a3'] },
    { id: 'dr-a-3', tenantId: 'acme', weekday: 3, start: '09:00', end: '18:00', agentIds: ['a1', 'a3'] },
    { id: 'dr-a-4', tenantId: 'acme', weekday: 4, start: '09:00', end: '18:00', agentIds: ['a1', 'a3'] },
    { id: 'dr-a-5', tenantId: 'acme', weekday: 5, start: '09:00', end: '18:00', agentIds: ['a1', 'a3'] },
    { id: 'dr-a-6', tenantId: 'acme', weekday: 1, start: '18:00', end: '23:59', agentIds: ['a2'] },
    { id: 'dr-a-7', tenantId: 'acme', weekday: 2, start: '18:00', end: '23:59', agentIds: ['a2'] },
    { id: 'dr-a-8', tenantId: 'acme', weekday: 3, start: '18:00', end: '23:59', agentIds: ['a2'] },
    { id: 'dr-a-9', tenantId: 'acme', weekday: 4, start: '18:00', end: '23:59', agentIds: ['a2'] },
    { id: 'dr-a-10', tenantId: 'acme', weekday: 5, start: '18:00', end: '23:59', agentIds: ['a2'] },
    { id: 'dr-a-11', tenantId: 'acme', weekday: 6, start: '09:00', end: '23:59', agentIds: ['a2'] },
    { id: 'dr-a-12', tenantId: 'acme', weekday: 0, start: '09:00', end: '23:59', agentIds: ['a2'] },
  ];
  const globexDuty = [
    { id: 'dr-g-1', tenantId: 'globex', weekday: 1, start: '09:00', end: '18:00', agentIds: ['g1'] },
    { id: 'dr-g-2', tenantId: 'globex', weekday: 2, start: '09:00', end: '18:00', agentIds: ['g1'] },
    { id: 'dr-g-3', tenantId: 'globex', weekday: 3, start: '09:00', end: '18:00', agentIds: ['g1'] },
    { id: 'dr-g-4', tenantId: 'globex', weekday: 4, start: '09:00', end: '18:00', agentIds: ['g1'] },
    { id: 'dr-g-5', tenantId: 'globex', weekday: 5, start: '09:00', end: '18:00', agentIds: ['g1'] },
    { id: 'dr-g-6', tenantId: 'globex', weekday: 1, start: '18:00', end: '23:59', agentIds: ['g2'] },
    { id: 'dr-g-7', tenantId: 'globex', weekday: 2, start: '18:00', end: '23:59', agentIds: ['g2'] },
    { id: 'dr-g-8', tenantId: 'globex', weekday: 3, start: '18:00', end: '23:59', agentIds: ['g2'] },
    { id: 'dr-g-9', tenantId: 'globex', weekday: 4, start: '18:00', end: '23:59', agentIds: ['g2'] },
    { id: 'dr-g-10', tenantId: 'globex', weekday: 5, start: '18:00', end: '23:59', agentIds: ['g2'] },
    { id: 'dr-g-11', tenantId: 'globex', weekday: 6, start: '09:00', end: '23:59', agentIds: ['g2'] },
    { id: 'dr-g-12', tenantId: 'globex', weekday: 0, start: '09:00', end: '23:59', agentIds: ['g2'] },
  ];
  const nimbusDuty = [];
  for (let w = 1; w <= 5; w++) {
    nimbusDuty.push({ id: `dr-n-day-${w}`, tenantId: 'nimbus', weekday: w, start: '09:00', end: '18:00', agentIds: ['n1', 'n2'] });
    nimbusDuty.push({ id: `dr-n-night-${w}`, tenantId: 'nimbus', weekday: w, start: '18:00', end: '23:59', agentIds: ['n2'] });
  }
  nimbusDuty.push({ id: 'dr-n-sat', tenantId: 'nimbus', weekday: 6, start: '09:00', end: '23:59', agentIds: ['n2'] });
  nimbusDuty.push({ id: 'dr-n-sun', tenantId: 'nimbus', weekday: 0, start: '09:00', end: '23:59', agentIds: ['n2'] });

  const acmeOverrides = [
    { id: 'do-a-1', tenantId: 'acme', date: cnDateKey(now + 2 * DAY), start: '09:00', end: '18:00', agentIds: ['a2'], note: '周末专项保障' },
  ];

  const ticketCard = (t) => ({
    key: t.key, title: t.title, type: t.type, status: t.status, owner: t.owner, priority: t.priority, updatedAt: t.updatedAt,
  });

  const c1Base = at(1, 10, 5);
  const c1 = {
    id: 'c_demo_1',
    tenantId: 'acme',
    visitorToken: uid('vt_'),
    visitorName: '刘畅',
    status: 'CLOSED',
    assigneeId: 'a1',
    handoffAt: iso(c1Base + 6 * 60 * 1000),
    closedAt: iso(c1Base + 15 * 60 * 1000),
    createdAt: iso(c1Base),
    updatedAt: iso(c1Base + 15 * 60 * 1000),
    agentReadAt: iso(c1Base + 15 * 60 * 1000),
    visitorReadAt: iso(c1Base + 10 * 60 * 1000),
    priority: 'P2',
    tags: ['发布', '工单'],
    meta: { lastTicketKey: 'T-1042' },
    csat: { score: 5, comment: '响应很快，给了明确结论。', at: iso(c1Base + 20 * 60 * 1000) },
    messages: [
      M('bot', '你好，我是 Acme Pay 研发助手。可以问我发布流程、环境申请、工单进度和值班安排。', c1Base),
      M('visitor', '发布流程是什么？', c1Base + 60 * 1000),
      M('bot', '根据《发布流程与回滚》：Acme Pay 常规发布窗口为每周二、周四 20:00-23:00，发布前需提前 1 个工作日提交发布单。发布采用 5% → 30% → 100% 的灰度策略，核心接口错误率超过 0.5% 时暂停并回滚。', c1Base + 62 * 1000, {
        citations: [citation('d-release', '发布流程与回滚', 'Acme Pay 常规发布窗口为每周二、周四 20:00-23:00...')],
      }),
      M('visitor', 'T-1042 这个工单现在什么状态？', c1Base + 3 * 60 * 1000),
      M('bot', '工单 T-1042：支付回调偶发超时\n状态：处理中｜类型：缺陷｜负责人：林小满\n最近更新：2026-12-10 10:18', c1Base + 3 * 60 * 1000 + 2000, {
        tool: { type: 'ticket', items: [ticketCard(acmeTickets[0])] },
      }),
      M('visitor', '转人工', c1Base + 5 * 60 * 1000),
      M('system', '已为你转接给 林小满（支付网关组），请稍候。', c1Base + 6 * 60 * 1000),
      M('agent', '你好，我是林小满。T-1042 我已经催办，回调超时的排查结论预计今天 18:00 前同步到工单。', c1Base + 9 * 60 * 1000),
      M('system', '客服 林小满 已结束会话，感谢反馈。', c1Base + 15 * 60 * 1000),
    ],
  };

  const c2Base = at(0, 10, 20);
  const c2 = {
    id: 'c_demo_2',
    tenantId: 'acme',
    visitorToken: uid('vt_'),
    visitorName: '赵敏',
    status: 'ASSIGNED',
    assigneeId: 'a1',
    handoffAt: iso(c2Base + 2 * 60 * 1000),
    closedAt: null,
    createdAt: iso(c2Base),
    updatedAt: iso(c2Base + 15 * 60 * 1000),
    agentReadAt: iso(c2Base + 11 * 60 * 1000),
    visitorReadAt: iso(c2Base + 11 * 60 * 1000),
    priority: 'P1',
    tags: ['回调超时'],
    meta: {},
    csat: null,
    messages: [
      M('bot', '你好，我是 Acme Pay 研发助手。可以问我发布流程、环境申请、工单进度和值班安排。', c2Base),
      M('visitor', '支付回调偶发超时，日志里是 read timeout，怎么排查？', c2Base + 20 * 1000),
      M('bot', '这个问题我在当前知识库里没有找到可靠依据。你可以直接转人工，或补充一下所属系统/报错信息，我再查一次。', c2Base + 24 * 1000),
      M('visitor', '转人工', c2Base + 2 * 60 * 1000),
      M('system', '已为你转接给 林小满（支付网关组），请稍候。', c2Base + 2 * 60 * 1000 + 1500),
      M('agent', '我是林小满，先确认下：超时集中在哪个商户、哪个时段？可以先看下回调网关的 P99 和线程池指标。', c2Base + 10 * 60 * 1000),
      M('visitor', '主要是 9:40-10:00，商户 M8801。', c2Base + 15 * 60 * 1000),
    ],
  };

  const c3Base = at(0, 2, 10);
  const c3 = {
    id: 'c_demo_3',
    tenantId: 'globex',
    visitorToken: uid('vt_'),
    visitorName: '孙悦',
    status: 'QUEUED',
    assigneeId: null,
    handoffAt: iso(c3Base + 2 * 60 * 1000),
    closedAt: null,
    createdAt: iso(c3Base),
    updatedAt: iso(c3Base + 2 * 60 * 1000),
    agentReadAt: null,
    visitorReadAt: null,
    priority: 'P2',
    tags: ['告警', '夜间'],
    meta: { offhours: true },
    csat: null,
    messages: [
      M('bot', '你好，我是 Globex 研发助手。可以问我发布灰度、告警值班、资源申请和工单进度。', c3Base),
      M('visitor', '线上订单服务 CPU 告警怎么处理？', c3Base + 40 * 1000),
      M('bot', '根据《告警值班与升级》：Globex 告警分 P1-P4，P1 告警 5 分钟内响应，P2 为 15 分钟。升级路径为值班 SRE → 平台 owner → 值班主管；P1 需拉故障群并指定 Incident Commander。', c3Base + 45 * 1000, {
        citations: [citation('g-alert', '告警值班与升级', 'Globex 告警分 P1-P4...')],
      }),
      M('visitor', '转人工', c3Base + 2 * 60 * 1000),
      M('system', '当前非值班时间（下一次值班 今天 09:00），已记录你的问题，值班同事上线后会接手。', c3Base + 2 * 60 * 1000 + 1500),
    ],
  };

  const c4Base = at(3, 15, 0);
  const c4 = {
    id: 'c_demo_4',
    tenantId: 'acme',
    visitorToken: uid('vt_'),
    visitorName: '吴鹏',
    status: 'BOT',
    assigneeId: null,
    handoffAt: null,
    closedAt: null,
    createdAt: iso(c4Base),
    updatedAt: iso(c4Base + 2 * 60 * 1000),
    agentReadAt: null,
    visitorReadAt: null,
    priority: 'P3',
    tags: [],
    meta: { lastDocId: 'd-env' },
    csat: null,
    messages: [
      M('bot', '你好，我是 Acme Pay 研发助手。可以问我发布流程、环境申请、工单进度和值班安排。', c4Base),
      M('visitor', '预发环境怎么申请？', c4Base + 30 * 1000),
      M('bot', '根据《预发环境申请》：预发环境通过工单系统申请，工单类型选择“环境申请”，填写分支、依赖服务、所需中间件和预计使用时长。值班同学会在 2 小时内审批，使用时长默认 3 天，到期自动回收。', c4Base + 33 * 1000, {
        citations: [citation('d-env', '预发环境申请', '预发环境通过工单系统申请...')],
      }),
    ],
  };

  const c5Base = at(2, 11, 0);
  const c5 = {
    id: 'c_demo_5',
    tenantId: 'globex',
    visitorToken: uid('vt_'),
    visitorName: '陈涛',
    status: 'CLOSED',
    assigneeId: 'g1',
    handoffAt: iso(c5Base + 3 * 60 * 1000),
    closedAt: iso(c5Base + 12 * 60 * 1000),
    createdAt: iso(c5Base),
    updatedAt: iso(c5Base + 12 * 60 * 1000),
    agentReadAt: iso(c5Base + 12 * 60 * 1000),
    visitorReadAt: iso(c5Base + 8 * 60 * 1000),
    priority: 'P2',
    tags: ['值班'],
    meta: {},
    csat: { score: 4, comment: '升级路径讲清楚了。', at: iso(c5Base + 15 * 60 * 1000) },
    messages: [
      M('bot', '你好，我是 Globex 研发助手。可以问我发布灰度、告警值班、资源申请和工单进度。', c5Base),
      M('visitor', '告警值班怎么升级？', c5Base + 60 * 1000),
      M('bot', '根据《告警值班与升级》：升级路径为值班 SRE → 平台 owner → 值班主管；P1 需拉故障群并指定 Incident Commander。周一 10:00 交接。', c5Base + 65 * 1000, {
        citations: [citation('g-alert', '告警值班与升级', '升级路径：值班 SRE → 平台 owner → 值班主管...')],
      }),
      M('visitor', '转人工', c5Base + 3 * 60 * 1000),
      M('system', '已为你转接给 王芳（平台组），请稍候。', c5Base + 3 * 60 * 1000 + 1500),
      M('agent', '我是王芳。P1 先拉故障群并指定 IC，5 分钟内响应；交接时把未闭环告警和变更冻结项一起同步。', c5Base + 7 * 60 * 1000),
      M('system', '客服 王芳 已结束会话，感谢反馈。', c5Base + 12 * 60 * 1000),
    ],
  };

  const docsByTenant = { acme: [...acmeDocs, ...acmeExtraDocs], globex: [...globexDocs, ...globexExtraDocs], nimbus: nimbusDocs };
  const agentsByTenant = { acme: acmeAgents, globex: globexAgents, nimbus: nimbusAgents };
  const welcomeByTenant = {
    acme: '你好，我是 Acme Pay 研发助手。可以问我发布流程、环境申请、工单进度和值班安排。',
    globex: '你好，我是 Globex 研发助手。可以问我发布灰度、告警值班、资源申请和工单进度。',
    nimbus: '你好，我是 Nimbus 研发助手。可以问我模型发布、数据表变更、慢查询、标注回流和权限申请。',
  };

  const mkDemoConv = (s) => {
    const base = at(s.daysAgo, s.hour, s.minute);
    const tenantId = s.tenantId;
    const docs = docsByTenant[tenantId];
    const doc = docs.find((d) => d.id === s.cite);
    const agent = agentsByTenant[tenantId].find((a) => a.id === s.agentId) || null;
    const msgs = [M('bot', welcomeByTenant[tenantId], base)];
    if (s.question) msgs.push(M('visitor', s.question, base + 30 * 1000));
    if (s.answer) {
      const extra = doc ? { citations: [citation(doc.id, doc.title, doc.body.slice(0, 42) + '...')] } : (s.tool ? { tool: s.tool } : {});
      msgs.push(M('bot', s.answer, base + 55 * 1000, extra));
    }
    let handoffAt = null;
    let closeAt = null;
    let resolvedAt = null;
    let lastAt = base + 55 * 1000;
    if (s.handoff) {
      handoffAt = base + 2 * 60 * 1000;
      msgs.push(M('visitor', '转人工', handoffAt));
      if (agent) {
        msgs.push(M('system', `已为你转接给 ${agent.name}（${agent.team}），请稍候。`, handoffAt + 1500));
        const replyAt = handoffAt + (s.responseMins ?? 6) * 60 * 1000;
        msgs.push(M('agent', s.agentReply || '你好，我来跟进这个问题，稍后同步结论。', replyAt));
        lastAt = replyAt;
        if (s.visitorFollow) {
          msgs.push(M('visitor', s.visitorFollow, replyAt + 2 * 60 * 1000));
          lastAt = replyAt + 2 * 60 * 1000;
        }
        if (s.agentFollow) {
          msgs.push(M('agent', s.agentFollow, lastAt + 3 * 60 * 1000));
          lastAt = lastAt + 3 * 60 * 1000;
        }
        if (s.status === 'SUSPENDED') {
          msgs.push(M('system', '访客长时间未回复，会话已自动挂起。', lastAt + 30 * 60 * 1000));
          lastAt = lastAt + 30 * 60 * 1000;
        }
        if (s.status === 'CLOSED' || s.status === 'RESOLVED') {
          closeAt = handoffAt + (s.closeMins ?? 12) * 60 * 1000;
          if (closeAt <= lastAt) closeAt = lastAt + 5 * 60 * 1000;
          const text = s.invalid
            ? `客服 ${agent.name} 已将会话标记为无效并关闭。`
            : `客服 ${agent.name} 已结束会话，感谢反馈。`;
          msgs.push(M('system', text, closeAt));
          lastAt = closeAt;
          if (s.status === 'RESOLVED') resolvedAt = closeAt;
        }
      } else {
        msgs.push(M('system', '当前非值班时间（下一次值班 今天 09:00），已记录你的问题，值班同事上线后会接手。', handoffAt + 1500));
        lastAt = handoffAt + 1500;
      }
    }
    let ratings = null;
    if (s.rating && closeAt) {
      const mode = tenantId === 'globex' ? 7 : 5;
      const [service, product, document] = s.rating;
      ratings = {
        mode, service, product, document: document || '',
        resolved: s.resolved !== false,
        badTags: (service <= 2 ? { service: ['没有解决问题'] } : {}),
        comment: s.comment || '', at: iso(closeAt + 8 * 60 * 1000),
      };
    }
    return {
      id: s.id,
      tenantId,
      visitorToken: uid('vt_'),
      visitorName: s.visitorName,
      status: s.status,
      assigneeId: agent && s.status !== 'QUEUED' ? agent.id : null,
      participantIds: s.participants || [],
      handoffAt: handoffAt ? iso(handoffAt) : null,
      closedAt: closeAt && s.status === 'CLOSED' ? iso(closeAt) : null,
      resolvedAt: resolvedAt ? iso(resolvedAt) : null,
      closeReason: s.invalid ? 'invalid' : s.status === 'RESOLVED' ? 'resolved' : s.status === 'CLOSED' ? 'manual' : '',
      createdAt: iso(base),
      updatedAt: iso(lastAt),
      agentReadAt: agent ? iso(lastAt) : null,
      visitorReadAt: handoffAt ? iso(lastAt - 60 * 1000 > handoffAt ? lastAt - 60 * 1000 : lastAt) : iso(base + 2 * 60 * 1000),
      priority: s.priority || 'P3',
      tags: s.tags || [],
      meta: s.meta || {},
      csat: ratings ? { score: ratings.service, comment: ratings.comment, at: ratings.at } : null,
      ratings,
      messages: msgs,
    };
  };

  const acmeGens = [
    mkDemoConv({ id: 'c_g_a1', tenantId: 'acme', visitorName: '许文', daysAgo: 0, hour: 11, minute: 8, status: 'CLOSED', agentId: 'a2', priority: 'P2', tags: ['发布', '灰度'],
      question: '灰度发布到 30% 之后错误率涨了，要不要直接回滚？', cite: 'd-release',
      answer: '根据《发布流程与回滚》：核心接口错误率超过 0.5% 或 P99 超过基线 20% 时应暂停并回滚。回滚通过发布单上的“回滚”按钮执行，目标 5 分钟内完成，并在工单中记录原因。',
      handoff: true, agentReply: '我是陈一鸣。请先暂停灰度并触发回滚，然后把商户影响面贴到发布单，我这边同步值班 SRE。', closeMins: 18, rating: [4, 3], comment: '回滚指引清楚，产品侧希望再多一点提示。' }),
    mkDemoConv({ id: 'c_g_a2', tenantId: 'acme', visitorName: '沈家怡', daysAgo: 0, hour: 15, minute: 2, status: 'ASSIGNED', agentId: 'a1', priority: 'P1', tags: ['性能'],
      question: '支付网关 P99 从 120ms 涨到 260ms，怎么排查？', cite: 'd-perf',
      answer: '根据《接口性能优化指引》：P99 超过基线 20% 需登记性能工单并附火焰图与慢查询样本。优先排查连接池、下游超时与序列化开销；压测只能在预发环境进行。',
      handoff: true, responseMins: 4, agentReply: '我是林小满，先看下今天 14:30 之后的下游超时分布，麻烦把网关慢请求样本贴过来。', visitorFollow: '样本已上传到 T-1042，麻烦看下。', agentFollow: '收到，初步看是下游回调线程池排队，正在和商户侧核对。' }),
    mkDemoConv({ id: 'c_g_a3', tenantId: 'acme', visitorName: '叶青', daysAgo: 1, hour: 14, minute: 20, status: 'SUSPENDED', agentId: 'a3', priority: 'P2', tags: ['工单'],
      question: 'T-1039 的退款原因字段什么时候能排期？', tool: { type: 'ticket', items: [ticketCard(acmeTickets[1])] },
      answer: '工单 T-1039：新增退款原因字段\n状态：待评审｜类型：需求｜负责人：周可\n最近更新：2026-12-10 16:30',
      handoff: true, responseMins: 8, agentReply: '我是周可。需求还在评审，预计本周五给排期结论；确认口径后我会同步到工单。' }),
    mkDemoConv({ id: 'c_g_a4', tenantId: 'acme', visitorName: '范莉', daysAgo: 2, hour: 16, minute: 40, status: 'CLOSED', agentId: 'a1', priority: 'P1', tags: ['投诉'],
      question: '同一笔退款提了三次都没人处理，你们到底谁负责？', answer: '这个问题我暂时没有找到可引用的处理规范。你可以补充退款单号，或直接转人工由值班同学跟进。',
      handoff: true, responseMins: 25, agentReply: '我是林小满，先向你道歉，我来拉退款链路的值班同学一起核对，30 分钟内给结论。', closeMins: 70, invalid: true, rating: [1, 1], comment: '问题没解决，也没有回访。', resolved: false, meta: { complaint: true } }),
    mkDemoConv({ id: 'c_g_a5', tenantId: 'acme', visitorName: '唐睿', daysAgo: 4, hour: 10, minute: 15, status: 'CLOSED', agentId: 'a2', priority: 'P3', tags: ['代码评审'],
      question: '核心支付链路 MR 需要几个 approve？', cite: 'd-mr',
      answer: '根据《代码评审要求》：MR 至少需要 1 位模块 owner approve，核心支付链路需要 2 位；CI 必须通过单测、静态扫描和契约测试，覆盖率不得低于 70%。',
      handoff: true, agentReply: '我是陈一鸣，核心链路按 2 位 owner 来，另外请在 MR 里贴上契约测试结果。', closeMins: 10, rating: [5, 5], comment: '回答准确。' }),
    mkDemoConv({ id: 'c_g_a6', tenantId: 'acme', visitorName: '梁爽', daysAgo: 5, hour: 9, minute: 30, status: 'BOT', priority: 'P3', tags: [],
      question: '排查问题时能不能把生产密钥贴到工单里？', cite: 'd-sec',
      answer: '根据《敏感信息与合规》：工单和聊天中不得出现完整证件号、银行卡号和生产密钥；需要排查生产数据时使用脱敏快照并记录访问日志。', meta: { lastDocId: 'd-sec' } }),
    mkDemoConv({ id: 'c_g_a7', tenantId: 'acme', visitorName: '钱博', daysAgo: 1, hour: 17, minute: 5, status: 'PENDING', agentId: 'a1', priority: 'P2', tags: ['环境'],
      question: '预发环境申请已经批了，为什么还是连不上？', cite: 'd-env',
      answer: '根据《预发环境申请》：审批通过后环境自动创建，使用时长默认 3 天；预发与生产隔离，不允许连接生产数据库。',
      handoff: true, responseMins: 7, agentReply: '我是林小满，环境已在 16:48 创建，麻烦确认下分支名和依赖服务，我让平台同学看下网络策略。', visitorFollow: '分支是 feature/refund-reason，依赖清算快照。', agentFollow: '已让平台放通快照访问，稍后你再拉一次依赖试试。' }),
    mkDemoConv({ id: 'c_g_a8', tenantId: 'acme', visitorName: '贺云', daysAgo: 0, hour: 8, minute: 40, status: 'QUEUED', priority: 'P3', tags: ['看板'],
      question: '数据看板的转人工率是怎么算的？', cite: 'd-data',
      answer: '根据《数据看板口径说明》：转人工率 = 有转人工时间的会话 / 会话总量，按创建日归属；解决率只统计已关闭或已解决的会话。',
      handoff: true, meta: { offhours: true } }),
  ];

  const globexGens = [
    mkDemoConv({ id: 'c_g_g1', tenantId: 'globex', visitorName: '苏航', daysAgo: 0, hour: 2, minute: 5, status: 'CLOSED', agentId: 'g1', priority: 'P2', tags: ['日志'],
      question: '订单服务有几台机器日志漏采，从哪查？', cite: 'g-log',
      answer: '根据《日志采集规范》：业务日志统一走采集 sidecar，标准字段包含 trace_id、tenant、level 与耗时。发现漏采先检查 sidecar 健康与采样率，再确认索引模板是否更新。',
      handoff: true, responseMins: 6, agentReply: '我是王芳，先在采集控制台看下这几台 sidecar 的心跳，再把索引模板版本发我。', closeMins: 20, rating: [6, 5, 6], comment: '定位很快。' }),
    mkDemoConv({ id: 'c_g_g2', tenantId: 'globex', visitorName: '杜明', daysAgo: 0, hour: 13, minute: 10, status: 'ASSIGNED', agentId: 'g1', priority: 'P2', tags: ['资源'],
      question: '预发要套 32C64G 压测环境，需要什么审批？', cite: 'g-resource',
      answer: '根据《集群资源申请》：超过 16C32G 的申请需要架构组会签；平台组在 1 个工作日内评估，临时压测资源最长保留 7 天。',
      handoff: true, responseMins: 5, agentReply: '我是王芳，32C64G 需要架构组会签，先把 QPS 预估和使用周期填到资源工单里。' }),
    mkDemoConv({ id: 'c_g_g3', tenantId: 'globex', visitorName: '熊倩', daysAgo: 1, hour: 15, minute: 0, status: 'CLOSED', agentId: 'g2', priority: 'P2', tags: ['值班'],
      question: '今晚交班需要同步哪些内容？', cite: 'g-oncall',
      answer: '根据《值班交接清单》：交接内容包括未闭环告警、进行中的变更、冻结窗口与已知风险；P1 事件必须当面或语音交接。',
      handoff: true, responseMins: 3, agentReply: '我是李哲，今晚有一条进行中的变更和两个未闭环 P2 告警，交班时我拉语音一起过。', closeMins: 8, rating: [7, 7, 6], comment: '交接清单很实用。' }),
    mkDemoConv({ id: 'c_g_g4', tenantId: 'globex', visitorName: '路遥', daysAgo: 3, hour: 20, minute: 30, status: 'CLOSED', agentId: 'g1', priority: 'P1', tags: ['舆情'],
      question: '昨天 API 网关发布后对外大面积报错，谁批准的？', answer: '这个问题涉及变更审批，我先记录并转给值班同学处理。',
      handoff: true, responseMins: 12, agentReply: '我是王芳，已拉故障群复盘：金丝雀 10% 时错误率已超阈值但未终止，责任和整改会在复盘文档里给结论。', closeMins: 45, rating: [2, 1], comment: '对外公告太慢。', resolved: false, meta: { opinion: true } }),
    mkDemoConv({ id: 'c_g_g5', tenantId: 'globex', visitorName: '方原', daysAgo: 2, hour: 3, minute: 15, status: 'QUEUED', priority: 'P2', tags: ['告警', '夜间'],
      question: 'P2 告警夜里也要 15 分钟内处理吗？', cite: 'g-alert',
      answer: '根据《告警值班与升级》：P1 告警 5 分钟内响应，P2 为 15 分钟，P3/P4 在工作时间内处理。',
      handoff: true, meta: { offhours: true } }),
    mkDemoConv({ id: 'c_g_g6', tenantId: 'globex', visitorName: '严霜', daysAgo: 6, hour: 11, minute: 45, status: 'BOT', priority: 'P3', tags: [],
      question: '金丝雀发布回滚命令是什么？', cite: 'g-release',
      answer: '根据《K8s 发布与灰度》：异常时执行 kubectl argo rollouts abort 并回滚到上一版本，回滚后同步故障群。', meta: { lastDocId: 'g-release' } }),
    mkDemoConv({ id: 'c_g_g7', tenantId: 'globex', visitorName: '宋柯', daysAgo: 1, hour: 10, minute: 10, status: 'SUSPENDED', agentId: 'g1', priority: 'P1', tags: ['灰度'],
      question: '金丝雀流量到 50% 不动了，rollout 状态显示 paused。', cite: 'g-release',
      answer: '根据《K8s 发布与灰度》：金丝雀按 10% → 50% → 100% 推进，每档观察 15 分钟；异常时执行 abort 并回滚。',
      handoff: true, responseMins: 4, agentReply: '我是王芳，paused 可能是暂停策略在等审批，我查下 rollout 的 pause 条件和当前指标。' }),
  ];

  const nimbusGens = [
    mkDemoConv({ id: 'c_g_n1', tenantId: 'nimbus', visitorName: '程曦', daysAgo: 0, hour: 10, minute: 5, status: 'CLOSED', agentId: 'n1', priority: 'P2', tags: ['模型发布'],
      question: '推荐模型灰度四档是怎么推进的？', cite: 'n-release',
      answer: '根据《模型发布与回滚》：影子流量 → 5% → 20% → 100%，每档观察 30 分钟；核心指标任一劣化超过 3% 即回滚到上一稳定版本。',
      handoff: true, responseMins: 5, agentReply: '我是顾言，今天这版模型卡已挂在发布单上，灰度到 20% 时我会盯准确率和延迟。', closeMins: 15, rating: [5, 4], comment: '流程清楚。' }),
    mkDemoConv({ id: 'c_g_n2', tenantId: 'nimbus', visitorName: '任真', daysAgo: 0, hour: 14, minute: 25, status: 'CLOSED', agentId: 'n2', priority: 'P2', tags: ['调度'],
      question: '日批任务连续失败两次，可以自己重跑吗？', cite: 'n-task',
      answer: '根据《调度任务失败处理》：普通任务可在调度台一键重跑，有状态任务需先清理临时分区；连续失败两次以上升级到值班同学。',
      handoff: true, responseMins: 3, agentReply: '我是白露，这个任务有状态，先清临时分区再重跑，我远程看下依赖上游的产出时间。', closeMins: 12, rating: [4, 4, 5], comment: '处理很快。' }),
    mkDemoConv({ id: 'c_g_n3', tenantId: 'nimbus', visitorName: '施远', daysAgo: 0, hour: 16, minute: 35, status: 'ASSIGNED', agentId: 'n1', priority: 'P1', tags: ['慢查询'],
      question: '特征回填 SQL 跑了 40 分钟还没结束，怎么办？', cite: 'n-query',
      answer: '根据《慢查询排查》：超过 30 秒的查询需拆分或改为异步任务；先看执行计划中的全表扫描、数据倾斜和谓词未下推。',
      handoff: true, responseMins: 6, agentReply: '我是顾言，先把查询停掉改成按分区异步回填，麻烦把执行计划截图发我。', visitorFollow: '执行计划显示全表扫描，分区条件没下推。' }),
    mkDemoConv({ id: 'c_g_n4', tenantId: 'nimbus', visitorName: '温晴', daysAgo: 1, hour: 11, minute: 10, status: 'CLOSED', agentId: 'n3', priority: 'P2', tags: ['投诉', '标注'],
      question: '标注回流批次字段缺失，质检一直对不齐，你们负责吗？', answer: '这个问题涉及数据质量，我先记录并转给数据质量组处理。',
      handoff: true, responseMins: 18, agentReply: '我是罗成，已定位到 label_source 字段在回流映射里漏配，修复后这批会重跑并重新质检。', closeMins: 55, rating: [2, 2], comment: '沟通绕了一圈才找到人。', resolved: false, meta: { complaint: true } }),
    mkDemoConv({ id: 'c_g_n5', tenantId: 'nimbus', visitorName: '尤佳', daysAgo: 2, hour: 9, minute: 40, status: 'CLOSED', agentId: 'n4', priority: 'P3', tags: ['开放接口'],
      question: '开放接口的 appKey 应该放在哪里？', cite: 'n-api',
      answer: '根据《开放接口接入》：开放接口采用 appKey + 签名鉴权，密钥只在服务端保存，禁止写入前端或仓库；默认配额 20 QPS。',
      handoff: true, responseMins: 4, agentReply: '我是秦朗，密钥放服务端配置中心，回调必须是 https，联调先走预发环境。', closeMins: 10, rating: [5, 5, 5], comment: '接入文档和答复一致。' }),
    mkDemoConv({ id: 'c_g_n6', tenantId: 'nimbus', visitorName: '鲍磊', daysAgo: 0, hour: 3, minute: 5, status: 'QUEUED', priority: 'P3', tags: ['表变更'],
      question: '给大表新增字段需要走什么流程？', cite: 'n-data',
      answer: '根据《数据表变更申请》：表结构变更通过数据工单申请，注明表名、变更类型、影响的下游任务与回滚方案；生产 DDL 在变更窗口执行。',
      handoff: true, meta: { offhours: true } }),
    mkDemoConv({ id: 'c_g_n7', tenantId: 'nimbus', visitorName: '米雪', daysAgo: 4, hour: 15, minute: 25, status: 'CLOSED', agentId: 'n2', priority: 'P2', tags: ['舆情'],
      question: '数据权限申请被驳回了两次，理由也不说清楚。', answer: '我先记录这个反馈，转给值班同学跟进审批说明。',
      handoff: true, responseMins: 20, agentReply: '我是白露，已经让审批同学在申请表里补齐驳回原因：字段范围过大、期限未写。改完可以直接重新提交。', closeMins: 40, rating: [3, 3], comment: '答复偏慢。', meta: { opinion: true } }),
    mkDemoConv({ id: 'c_g_n8', tenantId: 'nimbus', visitorName: '关启', daysAgo: 1, hour: 17, minute: 15, status: 'SUSPENDED', agentId: 'n1', priority: 'P1', tags: ['模型发布'],
      question: '模型发布后推荐 CTR 掉了 4%，是不是要回滚？', cite: 'n-release',
      answer: '根据《模型发布与回滚》：核心指标任一劣化超过 3% 即回滚到上一稳定版本；发布前需提交模型卡并关联发布单。',
      handoff: true, responseMins: 5, agentReply: '我是顾言，先确认统计口径和曝光结构有没有变化，同时准备回滚到 v3.7.1，15 分钟内给你结论。' }),
    mkDemoConv({ id: 'c_g_n9', tenantId: 'nimbus', visitorName: '骆青', daysAgo: 7, hour: 10, minute: 45, status: 'CLOSED', agentId: 'n1', priority: 'P3', tags: ['慢查询'],
      question: '为什么夜间批任务比白天慢很多？', cite: 'n-query',
      answer: '根据《慢查询排查》：慢查询先看执行计划，常见原因是全表扫描、数据倾斜和谓词未下推；高峰期禁止直连大表全量扫描。',
      handoff: true, responseMins: 6, agentReply: '我是顾言，夜间资源队列和上游产出时间都会影响耗时，我拉一份同一天的调度耗时对比看看。', closeMins: 22, rating: [5, 4, 4], comment: '对比数据很有用。' }),
    mkDemoConv({ id: 'c_g_n10', tenantId: 'nimbus', visitorName: '费铮', daysAgo: 12, hour: 11, minute: 30, status: 'CLOSED', agentId: 'n2', priority: 'P1', tags: ['投诉'],
      question: '调度平台又挂了，昨天的报表全部延迟，必须给说法。', answer: '我先记录问题并转给值班同学优先处理。',
      handoff: true, responseMins: 30, agentReply: '我是白露，平台已恢复，延迟批次正在补跑；原因和整改会在复盘文档同步。', closeMins: 90, invalid: true, rating: [1, 1], comment: '没有负责人跟进。', resolved: false, meta: { complaint: true } }),
    mkDemoConv({ id: 'c_g_n11', tenantId: 'nimbus', visitorName: '路遥', daysAgo: 15, hour: 14, minute: 0, status: 'BOT', priority: 'P3', tags: [],
      question: '新数据源接入开放接口要准备什么？', cite: 'n-api',
      answer: '根据《开放接口接入》：接入前在预发环境完成联调与限流验证，默认配额 20 QPS；回调地址必须为 https，签名失败按重试策略退避。', meta: { lastDocId: 'n-api' } }),
  ];

  return {
    settings: { adminPin: '9000' },
    tenants: [
      {
        id: 'acme',
        name: 'Acme Pay 支付中台',
        brand: 'Acme Pay',
        tagline: '支付研发支持中心',
        color: '#2f6fed',
        settings: {
          welcome: '你好，我是 Acme Pay 研发助手。可以问我发布流程、环境申请、工单进度和值班安排。',
          suggested: ['发布流程是什么？', 'T-1042 这个工单什么状态？', '预发环境怎么申请？', '现在谁值班？'],
          autoHandoff: 2,
          dispatch: defaultDispatchConfig(),
          workbench: defaultWorkbenchConfig(),
          rating: defaultRatingConfig(),
          handoffForm: {
            enabled: false,
            schema: {
              title: '转人工前请补充信息',
              description: '请选择问题所属模块，我们会直接派给对应负责人。',
              dispatchField: 'module',
              fields: [
                { name: 'module', label: '问题所属模块', type: 'select', required: true, placeholder: '请选择模块', options: [
                  { label: '发布域', value: 'release', agentId: 'a1' },
                  { label: '测试域', value: 'test', agentId: 'a2' },
                ] },
                { name: 'url', label: '相关链接', type: 'url', required: false, placeholder: 'https://…' },
                { name: 'desc', label: '问题描述', type: 'textarea', required: false, placeholder: '现象、影响范围与期望结果' },
              ],
            },
          },
        },
        agents: acmeAgents,
        roleGroups: [
          { id: 'rg_release', name: '发布值班组', agentIds: ['a1', 'a2'], scheduleMode: 'weekday', editor: '林小满', updatedAt: '2026-12-01T09:00:00.000Z' },
          { id: 'rg_core', name: '核心支持组', agentIds: ['a3'], scheduleMode: 'fixed', editor: '陈一鸣', updatedAt: '2026-12-02T11:00:00.000Z' },
          { id: 'rg_sre', name: 'SRE 支持组', agentIds: ['a2', 'a4'], scheduleMode: 'weekday', editor: '沈括', updatedAt: '2026-12-03T10:00:00.000Z' },
          { id: 'rg_merchant', name: '商户响应组', agentIds: ['a1', 'a5'], scheduleMode: 'weekday', editor: '韩雪', updatedAt: '2026-12-04T14:30:00.000Z' },
        ],
        dutyRules: acmeDuty,
        dutyMonthly: [],
        dutyFixed: { agentIds: [] },
        overrides: acmeOverrides,
        docs: [...acmeDocs, ...acmeExtraDocs],
        tickets: acmeTickets,
        releases: acmeReleases,
      },
      {
        id: 'globex',
        name: 'Globex 云原生平台',
        brand: 'Globex',
        tagline: '云平台研发支持',
        color: '#6b5bc9',
        settings: {
          welcome: '你好，我是 Globex 研发助手。可以问我发布灰度、告警值班、资源申请和工单进度。',
          suggested: ['金丝雀发布怎么回滚？', 'G-2201 处理到哪了？', '现在谁值班？', '转人工'],
          autoHandoff: 2,
          dispatch: defaultDispatchConfig(),
          workbench: { ...defaultWorkbenchConfig(), requireConfirm: true },
          rating: {
            ...defaultRatingConfig(),
            mode: 7,
            documentEnabled: true,
            serviceBadTags: ['响应太慢', '没有解决', '沟通生硬'],
            productBadTags: ['控制台难用', '缺少能力', '性能不稳'],
            documentBadTags: ['内容过时', '步骤不清', '找不到'],
          },
          handoffForm: {
            enabled: false,
            schema: {
              title: '转人工前请补充信息',
              description: '请选择问题所属模块，我们会直接派给对应负责人。',
              dispatchField: 'module',
              fields: [
                { name: 'module', label: '问题所属模块', type: 'select', required: true, placeholder: '请选择模块', options: [
                  { label: '平台域', value: 'platform', agentId: 'g1' },
                  { label: '告警域', value: 'alert', agentId: 'g2' },
                ] },
                { name: 'url', label: '相关链接', type: 'url', required: false, placeholder: 'https://…' },
                { name: 'desc', label: '问题描述', type: 'textarea', required: false, placeholder: '现象、影响范围与期望结果' },
              ],
            },
          },
        },
        agents: globexAgents,
        roleGroups: [
          { id: 'rg_platform', name: '平台响应组', agentIds: ['g1', 'g2'], scheduleMode: 'weekday', editor: '王芳', updatedAt: '2026-12-01T09:00:00.000Z' },
          { id: 'rg_gateway', name: '网关值班组', agentIds: ['g1', 'g3'], scheduleMode: 'weekday', editor: '郭宁', updatedAt: '2026-12-05T09:30:00.000Z' },
        ],
        dutyRules: globexDuty,
        dutyMonthly: [],
        dutyFixed: { agentIds: [] },
        overrides: [],
        docs: [...globexDocs, ...globexExtraDocs],
        tickets: globexTickets,
        releases: globexReleases,
      },
      {
        id: 'nimbus',
        name: 'Nimbus 数据平台',
        brand: 'Nimbus',
        tagline: '数据与模型研发支持',
        color: '#2e9e6b',
        settings: {
          welcome: welcomeByTenant.nimbus,
          suggested: ['模型灰度怎么回滚？', 'N-3301 处理到哪了？', '慢查询怎么排查？', '现在谁值班？'],
          autoHandoff: 2,
          dispatch: defaultDispatchConfig(),
          workbench: defaultWorkbenchConfig(),
          rating: defaultRatingConfig(),
          handoffForm: {
            enabled: false,
            schema: {
              title: '转人工前请补充信息',
              description: '请选择问题所属模块，我们会直接派给对应负责人。',
              dispatchField: 'module',
              fields: [
                { name: 'module', label: '问题所属模块', type: 'select', required: true, placeholder: '请选择模块', options: [
                  { label: '模型域', value: 'model', agentId: 'n1' },
                  { label: '数据域', value: 'data', agentId: 'n3' },
                ] },
                { name: 'desc', label: '问题描述', type: 'textarea', required: false, placeholder: '现象、影响范围与期望结果' },
              ],
            },
          },
        },
        agents: nimbusAgents,
        roleGroups: [
          { id: 'rg_n_model', name: '模型响应组', agentIds: ['n1', 'n2'], scheduleMode: 'weekday', editor: '顾言', updatedAt: '2026-12-01T09:00:00.000Z' },
          { id: 'rg_n_data', name: '数据质量组', agentIds: ['n3', 'n4'], scheduleMode: 'fixed', editor: '罗成', updatedAt: '2026-12-02T15:00:00.000Z' },
        ],
        dutyRules: nimbusDuty,
        dutyMonthly: [],
        dutyFixed: { agentIds: [] },
        overrides: [],
        docs: nimbusDocs,
        tickets: nimbusTickets,
        releases: nimbusReleases,
      },
    ],
    conversations: [c1, c2, c3, c4, c5, ...acmeGens, ...globexGens, ...nimbusGens],
    incidents: seedIncidents(),
  };
}

function defaultHandoffSchema() {
  return {
    title: '转人工前请补充信息',
    description: '请选择问题所属模块，我们会直接派给对应负责人。',
    dispatchField: 'module',
    fields: [
      { name: 'module', label: '问题所属模块', type: 'select', required: true, placeholder: '请选择模块', options: [] },
      { name: 'url', label: '相关链接', type: 'url', required: false, placeholder: 'https://…' },
      { name: 'desc', label: '问题描述', type: 'textarea', required: false, placeholder: '现象、影响范围与期望结果' },
    ],
  };
}

function defaultHandoffForm() {
  return { enabled: false, schema: defaultHandoffSchema() };
}

function defaultDispatchConfig() {
  return {
    mode: 'balanced',
    smart: true,
    avoidComplaintDays: 0,
    avoidBadReviewDays: 0,
    badReviewMaxScore: 2,
    transferSmart: false,
  };
}

function defaultWorkbenchConfig() {
  return {
    requireConfirm: false,
    autoSuspendMinutes: 0,
    autoCloseMinutes: 0,
    reopenEnabled: true,
    invalidEnabled: true,
    manualSuspend: true,
    autoSuspend: false,
    autoSuspendTip: '访客超过设定时间未回复，会话已自动挂起。',
    aiSummary: false,
    aiSummaryDocId: '',
    autoClose: false,
    closeAfterSuspendMinutes: 1440,
    askResolved: true,
    pendingMinutes: 60,
    invalidConfirm: true,
    groupNameMode: 'user',
    sortBusiness: true,
    urgentEnabled: true,
    responseTimeoutMinutes: 30,
    resolveTimeoutMinutes: 240,
    closeReminder: true,
    keyUserReminder: true,
  };
}

function defaultUserTerminal() {
  return {
    basic: {
      channel: 'web',
      guide: '有问题随时问，我会先查知识库，需要人工时帮你转给值班同学。',
      bubbleType: 'round',
      themeColor: '#2f6fed',
      logoText: 'L',
      features: ['问题咨询', '帮助文档', '产品反馈'],
      rightDistance: 24,
      bottomDistance: 24,
      embedEnv: 'test',
    },
    mode: {
      serviceMode: 'search_first',
      searchProvider: 'own',
      kbScope: 'all',
      hotRecommend: true,
      agentSearchRelated: false,
      sessionSearch: true,
      searchRiskAck: false,
    },
    nonService: {
      remind: true,
      tip: '当前非服务时间，你仍可以留言；留言会在下个服务时间分配给值班同学。#值班人员#',
      autoReply: true,
      leaveMessage: true,
    },
    robot: {
      webEnabled: true,
      groupEnabled: false,
      nickname: '研发助手',
      avatarText: '助',
      threshold: 2,
      guide: '需要人工时我可以帮你转给值班同学。',
      fallback: '这个问题我暂时没有找到答案，可以转人工继续处理。',
      timeoutCloseMinutes: 0,
    },
    announcements: [
      {
        id: 'an_demo_1', title: '发布窗口调整通知', type: '服务公告',
        start: '2026-12-01', end: '2026-12-31', creator: '陈一鸣',
        createdAt: '2026-11-28T10:00:00.000Z', status: true,
      },
    ],
    conversation: {
      ownerInfo: true,
      visitorClose: true,
      urgent: true,
      multiTicket: false,
      subTicket: false,
      relatedTenant: '',
      reopen: true,
      transferVisible: true,
    },
    permanentButtons: [
      { id: 'pb_help', name: '查看帮助', desc: '填入一条知识库问题', clickType: 'message', target: '我想了解发布流程', enabled: true },
      { id: 'pb_human', name: '转人工', desc: '直接请求人工支持', clickType: 'handoff', target: '', enabled: true },
    ],
  };
}

function defaultNotification() {
  return {
    support: {
      dispatch: { enabled: true, people: '林小满、陈一鸣', webhooks: [] },
      response: { enabled: true, people: '', webhooks: [], thresholdMinutes: 30, intervalMinutes: 30, maxTimes: 3 },
      userResponseTip: { enabled: true, tip: '你的问题仍在排队，值班同学会尽快响应。' },
      resolve: { enabled: true, people: '', webhooks: [], thresholdMinutes: 240, intervalMinutes: 60, maxTimes: 3 },
      duty: { enabled: true, scope: 'today', weekdays: [1, 2, 3, 4, 5], time: '09:00', mentionNext: true },
      digest: { enabled: true, responseTimeout: true, transfer: true, docOnline: false },
    },
    user: {
      unread: { enabled: true, minutes: 10 },
      inviteReview: { enabled: true, minutes: 30, robotWebhook: 'https://mock-bot.invalid/review' },
    },
  };
}

function defaultKnowledgeOps() {
  return {
    hotSearches: [
      { word: '发布流程', count: 32, blocked: false },
      { word: '回滚', count: 21, blocked: false },
      { word: '值班', count: 18, blocked: false },
      { word: '工单进度', count: 12, blocked: false },
    ],
    searchMatches: [
      { id: 'sm_demo_1', keyword: '发版', docId: 'd-release', enabled: true },
      { id: 'sm_demo_2', keyword: 'oncall', docId: 'd-duty', enabled: true },
    ],
  };
}

function defaultSystemConfig() {
  return {
    openApi: {
      enabled: false,
      appKey: 'ld_demo_app_key',
      appSecret: 'ld_demo_secret',
      callbackUrl: 'https://mock-callback.invalid/ld/events',
      ipWhitelist: '127.0.0.1',
    },
    subscribe: {
      enabled: false,
      events: ['conversation.created', 'handoff.created'],
      endpoint: 'https://mock-subscribe.invalid/ld/events',
      secret: 'mock_sign_secret',
    },
  };
}

function defaultWorkbenchUi() {
  return {
    externalApp: {
      appName: '研发助手',
      domain: 'links.example.invalid',
      projectId: 'ldemo-room',
      productNeed: true,
      productDefect: true,
      assignee: '',
      tickets: true,
      gtm: false,
      group: false,
      skillGroup: '研发支持',
      nonServiceTip: '非人工服务时间请留言，下个服务时间会分配处理。',
      categories: [
        { id: '120001', name: '发布' },
        { id: '120002', name: '告警' },
      ],
      subscribedCategories: [{ id: '120001', name: '发布' }],
      feedback: { enabled: true, title: '产品反馈', desc: '遇到产品问题可以直接提交反馈。' },
    },
    labels: [
      { id: 'lb_urgent', name: '紧急', required: false, type: 'select', status: true, editor: '林小满', updatedAt: '2026-12-01T09:00:00.000Z', options: ['P1', 'P2', 'P3'] },
      { id: 'lb_source', name: '来源', required: true, type: 'select', status: true, editor: '陈一鸣', updatedAt: '2026-12-02T11:00:00.000Z', options: ['网页', '群聊', '电话'] },
    ],
    quickPhrases: [
      { id: 'qp_open', name: '开头语', phrases: [{ id: 'qp_1', text: '你好，我是研发助手，请描述一下遇到的问题。' }] },
      { id: 'qp_wait', name: '等待语', phrases: [{ id: 'qp_2', text: '正在为你查询，请稍等。' }] },
      { id: 'qp_end', name: '结束语', phrases: [{ id: 'qp_3', text: '本次问题已处理完成，感谢反馈。' }] },
    ],
  };
}

function deepMerge(base, extra) {
  if (extra === undefined) return base;
  if (Array.isArray(base)) return Array.isArray(extra) ? extra : base;
  if (!base || typeof base !== 'object') return extra;
  if (!extra || typeof extra !== 'object' || Array.isArray(extra)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(extra)) {
    out[k] = deepMerge(base[k], v);
  }
  return out;
}

function defaultRatingConfig() {
  return {
    mode: 5,
    serviceEnabled: true,
    productEnabled: true,
    documentEnabled: false,
    badThreshold: 2,
    serviceBadTags: ['回复太慢', '没有解决问题', '态度不佳'],
    productBadTags: ['不好用', '功能缺失', '性能差'],
    documentBadTags: ['内容过时', '不够具体', '找不到答案'],
  };
}

function ratingConfigOf(t) {
  const base = defaultRatingConfig();
  const cfg = (t && t.settings && t.settings.rating) || {};
  const merged = { ...base, ...cfg };
  merged.mode = Number(merged.mode) === 7 ? 7 : 5;
  merged.badThreshold = Math.min(merged.mode, Math.max(1, Number(merged.badThreshold) || 2));
  for (const k of ['serviceEnabled', 'productEnabled', 'documentEnabled']) merged[k] = !!merged[k];
  for (const k of ['serviceBadTags', 'productBadTags', 'documentBadTags']) {
    merged[k] = Array.isArray(merged[k]) ? merged[k].map(String).slice(0, 5) : [];
  }
  return merged;
}

function workbenchConfigOf(t) {
  const base = defaultWorkbenchConfig();
  const cfg = (t && t.settings && t.settings.workbench) || {};
  const merged = { ...base, ...cfg };
  for (const k of ['requireConfirm', 'reopenEnabled', 'invalidEnabled', 'manualSuspend', 'autoSuspend',
    'aiSummary', 'autoClose', 'askResolved', 'invalidConfirm', 'sortBusiness', 'urgentEnabled',
    'closeReminder', 'keyUserReminder']) merged[k] = !!merged[k];
  for (const k of ['autoSuspendMinutes', 'autoCloseMinutes', 'closeAfterSuspendMinutes', 'pendingMinutes',
    'responseTimeoutMinutes', 'resolveTimeoutMinutes']) {
    merged[k] = Math.min(1440, Math.max(0, Math.floor(Number(merged[k]) || 0)));
  }
  merged.groupNameMode = merged.groupNameMode === 'room' ? 'room' : 'user';
  for (const k of ['autoSuspendTip', 'aiSummaryDocId']) merged[k] = String(merged[k] || '').slice(0, 500);
  return merged;
}

function userTerminalOf(t) {
  const base = defaultUserTerminal();
  const cfg = (t && t.settings && t.settings.userTerminal) || {};
  const merged = deepMerge(base, cfg);
  merged.basic.themeColor = /^#[0-9a-f]{6}$/i.test(String(merged.basic.themeColor)) ? merged.basic.themeColor : base.basic.themeColor;
  merged.basic.logoText = String(merged.basic.logoText || 'L').slice(0, 2);
  merged.basic.guide = String(merged.basic.guide || '').slice(0, 300);
  merged.basic.features = Array.isArray(merged.basic.features) ? merged.basic.features.map(String).slice(0, 6) : base.basic.features;
  for (const k of ['rightDistance', 'bottomDistance']) merged.basic[k] = clampInt(merged.basic[k], 0, 200, base.basic[k]);
  merged.robot.nickname = String(merged.robot.nickname || '研发助手').slice(0, 20);
  merged.robot.avatarText = String(merged.robot.avatarText || '助').slice(0, 2);
  merged.robot.threshold = clampInt(merged.robot.threshold, 1, 10, 2);
  merged.robot.timeoutCloseMinutes = clampInt(merged.robot.timeoutCloseMinutes, 0, 1440, 0);
  merged.announcements = (Array.isArray(merged.announcements) ? merged.announcements : [])
    .filter((x) => x && x.title).map((x) => ({
      id: String(x.id || uid('an_')), title: String(x.title).slice(0, 80),
      type: String(x.type || '服务公告').slice(0, 20), start: String(x.start || '').slice(0, 10),
      end: String(x.end || '').slice(0, 10), creator: String(x.creator || '管理员').slice(0, 20),
      createdAt: String(x.createdAt || new Date().toISOString()), status: x.status !== false,
    })).slice(0, 30);
  merged.permanentButtons = (Array.isArray(merged.permanentButtons) ? merged.permanentButtons : [])
    .filter((x) => x && x.name).map((x) => ({
      id: String(x.id || uid('pb_')), name: String(x.name).slice(0, 20),
      desc: String(x.desc || '').slice(0, 80),
      clickType: x.clickType === 'handoff' ? 'handoff' : 'message',
      target: String(x.target || '').slice(0, 200), enabled: x.enabled !== false,
    })).slice(0, 10);
  return merged;
}

function notificationOf(t) {
  const base = defaultNotification();
  const cfg = (t && t.settings && t.settings.notification) || {};
  const merged = deepMerge(base, cfg);
  for (const key of ['dispatch', 'response', 'resolve']) {
    const c = merged.support[key];
    c.enabled = !!c.enabled;
    for (const k of key === 'dispatch' ? [] : ['thresholdMinutes', 'intervalMinutes']) {
      c[k] = clampInt(c[k], 1, 1440, base.support[key][k]);
    }
    if (key !== 'dispatch') c.maxTimes = clampInt(c.maxTimes, 1, 10, 3);
    c.webhooks = sanitizeWebhooks(c.webhooks);
  }
  merged.support.duty.weekdays = Array.isArray(merged.support.duty.weekdays)
    ? merged.support.duty.weekdays.map(Number).filter((n) => n >= 0 && n <= 6) : [1, 2, 3, 4, 5];
  merged.support.duty.scope = ['today', 'week', 'next'].includes(merged.support.duty.scope) ? merged.support.duty.scope : 'today';
  merged.support.duty.time = /^\d{2}:\d{2}$/.test(String(merged.support.duty.time)) ? merged.support.duty.time : '09:00';
  merged.user.unread.minutes = clampInt(merged.user.unread.minutes, 1, 1440, 10);
  merged.user.inviteReview.minutes = clampInt(merged.user.inviteReview.minutes, 1, 1440, 30);
  merged.user.inviteReview.robotWebhook = String(merged.user.inviteReview.robotWebhook || '').slice(0, 300);
  return merged;
}

function sanitizeWebhooks(list) {
  return (Array.isArray(list) ? list : []).filter((w) => w && w.name && w.url)
    .map((w) => ({ id: String(w.id || uid('wh_')), name: String(w.name).slice(0, 30), url: String(w.url).slice(0, 300) }))
    .slice(0, 5);
}

function knowledgeOpsOf(t) {
  const base = defaultKnowledgeOps();
  const cfg = (t && t.settings && t.settings.knowledgeOps) || {};
  const list = Array.isArray(cfg.hotSearches) ? cfg.hotSearches : base.hotSearches;
  const matches = Array.isArray(cfg.searchMatches) ? cfg.searchMatches : base.searchMatches;
  return {
    hotSearches: list.filter((x) => x && String(x.word || '').trim())
      .map((x) => ({ word: String(x.word).trim().slice(0, 30), count: clampInt(x.count, 0, 999999, 0), blocked: !!x.blocked }))
      .slice(0, 50),
    searchMatches: matches.filter((x) => x && String(x.keyword || '').trim() && String(x.docId || '').trim())
      .map((x) => ({ id: String(x.id || uid('sm_')), keyword: String(x.keyword).trim().slice(0, 30), docId: String(x.docId), enabled: x.enabled !== false }))
      .slice(0, 50),
  };
}

function systemConfigOf(t) {
  const base = defaultSystemConfig();
  const cfg = (t && t.settings && t.settings.system) || {};
  const merged = deepMerge(base, cfg);
  merged.openApi.enabled = !!merged.openApi.enabled;
  merged.subscribe.enabled = !!merged.subscribe.enabled;
  merged.subscribe.events = Array.isArray(merged.subscribe.events)
    ? merged.subscribe.events.map(String).filter((x) => x).slice(0, 20) : [];
  return merged;
}

function workbenchUiOf(t) {
  const base = defaultWorkbenchUi();
  const cfg = (t && t.settings && t.settings.workbenchUi) || {};
  const merged = deepMerge(base, cfg);
  merged.labels = (Array.isArray(merged.labels) ? merged.labels : []).filter((x) => x && x.name)
    .map((x) => ({
      id: String(x.id || uid('lb_')), name: String(x.name).slice(0, 20), required: !!x.required,
      type: String(x.type || 'text').slice(0, 10), status: x.status !== false,
      editor: String(x.editor || '管理员').slice(0, 20), updatedAt: String(x.updatedAt || new Date().toISOString()),
      options: Array.isArray(x.options) ? x.options.map(String).slice(0, 20) : [],
    })).slice(0, 30);
  merged.quickPhrases = (Array.isArray(merged.quickPhrases) ? merged.quickPhrases : []).filter((g) => g && g.name)
    .map((g) => ({
      id: String(g.id || uid('qp_')), name: String(g.name).slice(0, 20),
      phrases: (Array.isArray(g.phrases) ? g.phrases : []).filter((p) => p && p.text)
        .map((p) => ({ id: String(p.id || uid('q_')), text: String(p.text).slice(0, 300) })).slice(0, 50),
    })).slice(0, 20);
  merged.externalApp.categories = categoriesOf(merged.externalApp.categories);
  merged.externalApp.subscribedCategories = categoriesOf(merged.externalApp.subscribedCategories);
  return merged;
}

function categoriesOf(list) {
  return (Array.isArray(list) ? list : []).filter((x) => x && String(x.name || '').trim())
    .map((x) => ({ id: String(x.id || '').slice(0, 20), name: String(x.name).slice(0, 30) })).slice(0, 30);
}

function roleGroupsOf(t) {
  const list = Array.isArray(t && t.roleGroups) ? t.roleGroups : [];
  const agentIds = new Set((t.agents || []).map((a) => a.id));
  return list.filter((g) => g && g.name).map((g) => ({
    id: String(g.id || uid('rg_')), name: String(g.name).slice(0, 30),
    agentIds: Array.isArray(g.agentIds) ? g.agentIds.map(String).filter((id) => agentIds.has(id)).slice(0, 20) : [],
    scheduleMode: ['weekday', 'calendar', 'fixed', 'auto', 'custom', 'group', 'interface'].includes(g.scheduleMode) ? g.scheduleMode : 'weekday',
    editor: String(g.editor || '管理员').slice(0, 20),
    updatedAt: String(g.updatedAt || new Date().toISOString()),
  })).slice(0, 30);
}

function supporterStatusOf(a) {
  const s = a && a.supportStatus;
  if (['online', 'break', 'offline'].includes(s)) return s;
  return a && a.online ? 'online' : 'offline';
}

function activeAnnouncementOf(t) {
  const today = cnDateKey(Date.now());
  return userTerminalOf(t).announcements.find((a) => a.status
    && (!a.start || a.start <= today) && (!a.end || a.end >= today)) || null;
}

function seedIncidents() {
  const now = Date.now();
  const iso = (ms) => new Date(ms).toISOString();
  const at = (hoursAgo) => iso(now - hoursAgo * HOUR);
  return [
    {
      id: 'inc_a_1', tenantId: 'acme', title: '支付回调错误率短时升高', level: 'P1', env: '生产',
      status: '处理中', category: '监控告警', reporter: '监控机器人', responder: '林小满',
      description: '支付回调网关 5xx 错误率在 10 分钟内升至 1.2%，影响部分商户下单确认。',
      result: '已定位到回调线程池排队，正在扩容并观察错误率。', ticketKey: 'T-1042',
      createdAt: at(3), updatedAt: at(0.5), roomName: '', roomUrl: '', roomCreatedAt: null,
    },
    {
      id: 'inc_a_2', tenantId: 'acme', title: '清算对账文件延迟产出', level: 'P2', env: '生产',
      status: '观察中', category: '工单升级', reporter: '陈一鸣', responder: '陈一鸣',
      description: '夜间清算对账文件比约定时间晚 37 分钟，已补跑但需要观察下一轮调度。',
      result: '调整调度窗口后已补跑成功，持续观察一天。', ticketKey: 'T-1036',
      createdAt: at(20), updatedAt: at(5), roomName: '[Incident] 清算对账文件延迟产出',
      roomUrl: 'https://mock-room.invalid/incident/inc_a_2', roomCreatedAt: at(18),
    },
    {
      id: 'inc_a_3', tenantId: 'acme', title: '预发环境磁盘使用率告警', level: 'P3', env: '预发',
      status: '已恢复', category: '监控告警', reporter: '监控机器人', responder: '周可',
      description: '预发环境构建节点磁盘使用率达到 86%，自动清理后回落。',
      result: '清理缓存与旧镜像后恢复至 62%。', ticketKey: '',
      createdAt: at(42), updatedAt: at(30), roomName: '', roomUrl: '', roomCreatedAt: null,
    },
    {
      id: 'inc_a_4', tenantId: 'acme', title: '商户门户退款页样式异常', level: 'P3', env: '测试',
      status: '已关闭', category: '人工上报', reporter: '赵敏', responder: '林小满',
      description: '退款原因下拉框在窄屏下溢出，属于前端样式问题。',
      result: '已合并修复并回归通过，关闭事件。', ticketKey: 'T-1039',
      createdAt: at(60), updatedAt: at(48), roomName: '', roomUrl: '', roomCreatedAt: null,
    },
    {
      id: 'inc_g_1', tenantId: 'globex', title: '订单服务 CPU 周期性毛刺', level: 'P2', env: '生产',
      status: '处理中', category: '监控告警', reporter: '监控机器人', responder: '王芳',
      description: '凌晨订单服务 CPU 每 15 分钟出现一次毛刺，疑似定时任务重叠。',
      result: '正在核对任务调度时间窗。', ticketKey: 'G-2201',
      createdAt: at(8), updatedAt: at(1.5), roomName: '', roomUrl: '', roomCreatedAt: null,
    },
    {
      id: 'inc_g_2', tenantId: 'globex', title: '预发集群扩容审批滞后', level: 'P3', env: '预发',
      status: '观察中', category: '工单升级', reporter: '李哲', responder: '李哲',
      description: '预发集群扩容申请等待架构组会签，压测计划可能受影响。',
      result: '已升级给架构组，等待会签结果。', ticketKey: 'G-2205',
      createdAt: at(26), updatedAt: at(6), roomName: '', roomUrl: '', roomCreatedAt: null,
    },
  ];
}

function buildSchemaFromLegacy(f) {
  const domains = Array.isArray(f.domains) ? f.domains : [];
  const fields = [];
  if (domains.length) {
    fields.push({
      name: 'module',
      label: '问题所属模块',
      type: 'select',
      required: true,
      placeholder: '请选择模块',
      options: domains.map((d) => ({ label: String(d.label || ''), value: String(d.id || d.value || ''), agentId: d.agentId || '' })),
    });
  }
  fields.push(
    { name: 'url', label: '相关链接', type: 'url', required: false, placeholder: 'https://…' },
    { name: 'desc', label: '问题描述', type: 'textarea', required: false, placeholder: '现象、影响范围与期望结果' },
  );
  return {
    title: String(f.title || '转人工前请补充信息').slice(0, 80),
    description: String(f.help || '请补充相关信息，方便对应负责人快速接手。').slice(0, 300),
    dispatchField: domains.length ? 'module' : '',
    fields,
  };
}

function normalizeDb(d) {
  let changed = false;
  // 明文 PIN 迁移为 scrypt 凭证：老演示库升级一次即可，之后任何接口都拿不到明文
  if (d.settings && typeof d.settings.adminPin === 'string') {
    d.settings.adminPin = d.settings.adminPin ? makeCredential(d.settings.adminPin) : null;
    changed = true;
  }
  for (const t of d.tenants || []) {
    for (const a of t.agents || []) {
      if (typeof a.pin === 'string') {
        a.pin = a.pin ? makeCredential(a.pin) : null;
        changed = true;
      }
    }
  }
  for (const t of d.tenants || []) {
    if (!Array.isArray(t.dutyMonthly)) { t.dutyMonthly = []; changed = true; }
    if (!t.dutyFixed || !Array.isArray(t.dutyFixed.agentIds)) { t.dutyFixed = { agentIds: [] }; changed = true; }
    if (!t.settings) { t.settings = {}; changed = true; }
    const dc = { ...defaultDispatchConfig(), ...(t.settings.dispatch || {}) };
    if (JSON.stringify(dc) !== JSON.stringify(t.settings.dispatch || {})) {
      t.settings.dispatch = dc;
      changed = true;
    }
    const wb = workbenchConfigOf(t);
    if (JSON.stringify(wb) !== JSON.stringify(t.settings.workbench || {})) {
      t.settings.workbench = wb;
      changed = true;
    }
    const rc = ratingConfigOf(t);
    if (JSON.stringify(rc) !== JSON.stringify(t.settings.rating || {})) {
      t.settings.rating = rc;
      changed = true;
    }
    for (const [key, fn] of [
      ['userTerminal', userTerminalOf],
      ['notification', notificationOf],
      ['knowledgeOps', knowledgeOpsOf],
      ['system', systemConfigOf],
      ['workbenchUi', workbenchUiOf],
    ]) {
      const v = fn(t);
      if (JSON.stringify(v) !== JSON.stringify(t.settings[key] || {})) {
        t.settings[key] = v;
        changed = true;
      }
    }
    if (!Array.isArray(t.roleGroups)) {
      t.roleGroups = [{
        id: uid('rg_'), name: '默认值班组', agentIds: (t.agents || []).map((a) => a.id),
        scheduleMode: 'weekday', editor: '管理员', updatedAt: new Date().toISOString(),
      }];
      changed = true;
    }
    for (const a of t.agents || []) {
      if (!['online', 'break', 'offline'].includes(a.supportStatus)) {
        a.supportStatus = a.online ? 'online' : 'offline';
        changed = true;
      }
    }
    const f = t.settings.handoffForm;
    if (!f || typeof f !== 'object') {
      t.settings.handoffForm = defaultHandoffForm();
      changed = true;
    } else if (!f.schema || !Array.isArray(f.schema.fields)) {
      t.settings.handoffForm = { enabled: !!f.enabled, schema: buildSchemaFromLegacy(f) };
      changed = true;
    } else {
      const fields = f.schema.fields.filter((x) => !(x.type === 'select' && !(x.options || []).length));
      if (fields.length !== f.schema.fields.length) {
        f.schema.fields = fields;
        if (!fields.some((x) => x.name === f.schema.dispatchField)) f.schema.dispatchField = '';
        changed = true;
      }
    }
  }
  for (const c of d.conversations || []) {
    if (!Array.isArray(c.participantIds)) {
      c.participantIds = [];
      if (c.assigneeId) c.participantIds.push(c.assigneeId);
      const t = (d.tenants || []).find((x) => x.id === c.tenantId);
      const byName = new Map((t ? t.agents || [] : []).map((a) => [a.name, a.id]));
      for (const m of c.messages || []) {
        if (m.role === 'agent' && m.agentName && byName.has(m.agentName)) {
          const id = byName.get(m.agentName);
          if (!c.participantIds.includes(id)) c.participantIds.push(id);
        }
      }
      changed = true;
    }
    if (!Array.isArray(c.transferHistory)) { c.transferHistory = []; changed = true; }
  }
  if (!Array.isArray(d.incidents)) {
    d.incidents = seedIncidents();
    changed = true;
  }
  if (!Array.isArray(d.uploads)) {
    d.uploads = [];
    changed = true;
  }
  return changed;
}

function writeDbFile(data) {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2));
  fs.renameSync(tmp, DB_FILE);
}

function loadDb() {
  if (fs.existsSync(DB_FILE)) {
    try {
      const d = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      if (normalizeDb(d)) writeDbFile(d);
      return d;
    } catch (e) {
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backup = DB_FILE + '.corrupt-' + stamp;
      try {
        fs.copyFileSync(DB_FILE, backup);
        console.error(`db.json 解析失败（${e.message}），原文件已备份到 ${path.basename(backup)}，本次以演示数据启动`);
      } catch (be) {
        console.error('db.json is corrupt and backup failed:', e.message, be.message);
      }
    }
  }
  const db = seedDb();
  // 演示种子同样走一遍归一化：PIN 直接以哈希形式落库，库里不留明文
  normalizeDb(db);
  writeDbFile(db);
  return db;
}

const db = loadDb();

function save() {
  writeDbFile(db);
}

const getTenant = (id) => db.tenants.find((t) => t.id === id);
const getAgent = (tenantId, agentId) => {
  const t = getTenant(tenantId);
  return t ? (t.agents || []).find((a) => a.id === agentId) : null;
};
const getConv = (id) => db.conversations.find((c) => c.id === id);

function agentPublic(a) {
  if (!a) return null;
  return {
    id: a.id, name: a.name, team: a.team, online: !!a.online,
    supportStatus: supporterStatusOf(a),
    avatarColor: a.avatarColor || '#5f7fbf',
    role: a.role === 'tenantAdmin' ? 'tenantAdmin' : 'agent',
  };
}

// 平台管理员进工作台接待时用的合成身份：不入库、不可转派给它、不可改资料。
// getAgent() 仍然只认真实成员（后台的值班/派单校验靠这一点），只有工作台取
// 「当前操作人」时才走 staffOf()。
const PLATFORM_AGENT_ID = 'platform';
const platformStaff = (tenantId) => ({
  id: PLATFORM_AGENT_ID, name: '平台管理员', team: '平台巡视', role: 'member',
  online: false, supportStatus: 'offline', avatarColor: '#5b5bd6', tenantId, isPlatform: true,
});
const staffOf = (tenantId, agentId) => (agentId === PLATFORM_AGENT_ID ? platformStaff(tenantId) : getAgent(tenantId, agentId));
const assigneeOf = (c) => (c ? staffOf(c.tenantId, c.assigneeId) : null);

if (!Array.isArray(db.uploads)) {
  db.uploads = [];
  save();
}

// 老演示库没有角色字段：每个租户至少保证一名租户管理员，否则后台入口无法演示
{
  let promoted = false;
  for (const t of db.tenants || []) {
    const agents = t.agents || [];
    if (agents.length && !agents.some((a) => a.role === 'tenantAdmin')) {
      agents[0].role = 'tenantAdmin';
      promoted = true;
    }
  }
  if (promoted) save();
}

function pruneUploads() {
  const referenced = new Set();
  for (const c of db.conversations) {
    for (const m of c.messages) for (const a of m.attachments || []) referenced.add(a.id);
  }
  const keptRecords = db.uploads.filter((u) => referenced.has(u.id));
  const keptFiles = new Set(keptRecords.map((u) => `${u.id}.${u.ext}`));
  if (keptRecords.length !== db.uploads.length) {
    db.uploads = keptRecords;
    save();
  }
  for (const f of fs.readdirSync(UPLOAD_DIR)) {
    if (!keptFiles.has(f)) {
      try { fs.unlinkSync(path.join(UPLOAD_DIR, f)); } catch { /* ignore */ }
    }
  }
}
pruneUploads();

function attachPublic(u) {
  return { id: u.id, name: u.name, mime: u.mime, size: u.size, kind: u.kind, url: `/uploads/${u.id}.${u.ext}` };
}

function resolveAttachments(c, ids) {
  if (!Array.isArray(ids)) return [];
  const out = [];
  for (const id of ids.slice(0, MAX_FILES_PER_MSG)) {
    const u = db.uploads.find((x) => x.id === id && x.convId === c.id);
    if (u) out.push(attachPublic(u));
  }
  return out;
}

function sanitizeFileName(name) {
  const base = path.basename(String(name || ''));
  const clean = base.replace(/[\u0000-\u001f\u007f]/g, '').replace(/[\\/:*?"<>|]/g, '_').trim();
  return (clean || 'file').slice(0, 80);
}

function detectUpload(fileName, mime) {
  let ext = path.extname(fileName).toLowerCase().replace('.', '');
  if (!UPLOAD_EXT[ext]) ext = MIME_EXT[String(mime || '').toLowerCase()] || '';
  if (!UPLOAD_EXT[ext]) return null;
  return { ext, mime: UPLOAD_EXT[ext], kind: UPLOAD_EXT[ext].startsWith('image/') ? 'image' : 'file' };
}

function magicOk(buf, ext) {
  if (ext === 'png') return buf.length > 8 && buf.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  if (ext === 'jpg' || ext === 'jpeg') return buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8;
  if (ext === 'gif') return buf.slice(0, 6).toString('latin1') === 'GIF87a' || buf.slice(0, 6).toString('latin1') === 'GIF89a';
  if (ext === 'webp') return buf.slice(0, 4).toString('latin1') === 'RIFF' && buf.slice(8, 12).toString('latin1') === 'WEBP';
  if (ext === 'pdf') return buf.slice(0, 5).toString('latin1') === '%PDF-';
  if (ext === 'zip') return buf.slice(0, 2).toString('latin1') === 'PK';
  return true;
}

function rawBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let settled = false;
    const onData = (chunk) => {
      if (settled) return;
      size += chunk.length;
      if (size > limit) {
        settled = true;
        chunks.length = 0;
        req.removeListener('data', onData);
        req.resume();
        const e = new Error('payload too large');
        e.status = 413;
        reject(e);
        return;
      }
      chunks.push(chunk);
    };
    req.on('data', onData);
    req.on('end', () => { if (!settled) { settled = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!settled) { settled = true; reject(e); } });
  });
}

const FORM_TYPES = new Set(['text', 'textarea', 'url', 'number', 'select']);

function dispatchFieldOf(schema) {
  const fields = (schema && Array.isArray(schema.fields)) ? schema.fields : [];
  const named = schema && schema.dispatchField
    ? fields.find((f) => f.name === schema.dispatchField && f.type === 'select')
    : null;
  if (named) return named;
  const withAgents = fields.find((f) => f.type === 'select' && (f.options || []).some((o) => o.agentId));
  return withAgents || fields.find((f) => f.type === 'select') || null;
}

function domainsOf(schema) {
  const field = dispatchFieldOf(schema);
  if (!field) return [];
  return (field.options || [])
    .filter((o) => o.agentId)
    .map((o) => ({ id: o.value, label: o.label, agentId: o.agentId }));
}

function handoffFormOf(t) {
  const f = (t && t.settings && t.settings.handoffForm) || {};
  const schema = (f.schema && Array.isArray(f.schema.fields)) ? f.schema : buildSchemaFromLegacy(f);
  return {
    enabled: !!f.enabled,
    schema,
    title: String(schema.title || '转人工前请补充信息').slice(0, 80),
    help: String(schema.description || '').slice(0, 300),
    domains: domainsOf(schema),
  };
}

function publicHandoffForm(t) {
  const f = handoffFormOf(t);
  const field = dispatchFieldOf(f.schema);
  return {
    enabled: f.enabled,
    title: f.title,
    description: f.help,
    fields: f.enabled
      ? f.schema.fields.map((x) => ({
        name: x.name,
        label: x.label,
        type: x.type,
        required: !!x.required,
        placeholder: x.placeholder || '',
        options: x.type === 'select'
          ? (x.options || []).map((o) => {
            const a = o.agentId ? getAgent(t.id, o.agentId) : null;
            return { value: o.value, label: o.label, agentName: a ? a.name : '' };
          })
          : [],
      }))
      : [],
    options: f.enabled && field
      ? (field.options || []).map((o) => {
        const a = o.agentId ? getAgent(t.id, o.agentId) : null;
        return { id: o.value, label: o.label, agentName: a ? a.name : '' };
      })
      : [],
  };
}

function sanitizeHandoffSchema(raw, t) {
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.fields)) return null;
  const used = new Set();
  const fields = [];
  for (let i = 0; i < Math.min(12, raw.fields.length); i++) {
    const rf = raw.fields[i] || {};
    const label = String(rf.label || '').trim().slice(0, 40);
    if (!label) continue;
    let name = String(rf.name || `field_${i + 1}`).trim().slice(0, 32);
    if (!/^[a-zA-Z0-9_-]+$/.test(name)) name = `field_${i + 1}`;
    while (used.has(name)) name = `${name}_${i + 1}`;
    used.add(name);
    const type = FORM_TYPES.has(String(rf.type)) ? String(rf.type) : 'text';
    const opts = [];
    if (type === 'select') {
      const seenVals = new Set();
      for (const o of (Array.isArray(rf.options) ? rf.options : []).slice(0, 30)) {
        const olabel = String((o && o.label) || '').trim().slice(0, 40);
        if (!olabel) continue;
        let value = String((o && o.value) || olabel).trim().slice(0, 64);
        if (!value) value = olabel;
        if (seenVals.has(value)) continue;
        seenVals.add(value);
        const agentId = o && o.agentId && getAgent(t.id, o.agentId) ? o.agentId : '';
        opts.push({ label: olabel, value, agentId });
      }
      if (!opts.length) continue;
    }
    fields.push({
      name,
      label,
      type,
      required: !!rf.required,
      placeholder: String(rf.placeholder || '').slice(0, 100),
      options: opts,
    });
  }
  let dispatchField = String(raw.dispatchField || '');
  if (!fields.some((f) => f.name === dispatchField && f.type === 'select')) {
    const withAgents = fields.find((f) => f.type === 'select' && f.options.some((o) => o.agentId));
    dispatchField = withAgents ? withAgents.name : ((fields.find((f) => f.type === 'select') || {}).name || '');
  }
  return {
    title: String(raw.title || '转人工前请补充信息').slice(0, 80),
    description: String(raw.description || '').slice(0, 300),
    dispatchField,
    fields,
  };
}

function validateHandoffForm(t, data) {
  const f = handoffFormOf(t);
  const values = {};
  const labels = [];
  const errors = [];
  const src = (data && typeof data === 'object') ? data : {};
  for (const field of f.schema.fields) {
    const raw = src[field.name];
    let value = '';
    let display = '';
    if (field.type === 'select') {
      const hit = (field.options || []).find((o) => o.value === String(raw || '') || o.label === String(raw || ''));
      if (hit) {
        value = hit.value;
        display = hit.label;
      }
    } else {
      value = String(raw === undefined || raw === null ? '' : raw).trim().slice(0, 2000);
      display = value.length > 200 ? value.slice(0, 200) + '…' : value;
    }
    if (value) {
      values[field.name] = value;
      if (display) labels.push({ label: field.label, value: display });
    }
    if (field.required && !value) errors.push({ field: field.name, message: `请填写「${field.label}」` });
    if (field.type === 'number' && value && !Number.isFinite(Number(value))) {
      errors.push({ field: field.name, message: `「${field.label}」需要是数字` });
    }
    if (field.type === 'url' && value && !/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) {
      errors.push({ field: field.name, message: `「${field.label}」请填写完整链接（含 http:// 或 https://）` });
    }
  }
  const disp = dispatchFieldOf(f.schema);
  let dispatch = null;
  if (disp && values[disp.name]) {
    const opt = (disp.options || []).find((o) => o.value === values[disp.name]);
    if (opt) dispatch = { label: opt.label, value: opt.value, agentId: opt.agentId || '' };
  }
  return { values, labels, errors, dispatch, summary: labels.map((x) => `${x.label}：${x.value}`).join('；').slice(0, 800) };
}

function adminSettingsView(t) {
  const view = JSON.parse(JSON.stringify(t.settings));
  if (view.system && view.system.openApi && view.system.openApi.appSecret) view.system.openApi.appSecret = '••••••';
  if (view.system && view.system.subscribe && view.system.subscribe.secret) view.system.subscribe.secret = '••••••';
  const f = handoffFormOf(t);
  view.handoffForm = {
    enabled: f.enabled,
    schema: f.schema,
    title: f.title,
    help: f.help,
    domains: f.domains,
  };
  return view;
}

function consoleView(t) {
  const sys = systemConfigOf(t);
  return {
    tenant: { id: t.id, name: t.name, brand: t.brand },
    agents: (t.agents || []).map(agentPublic),
    roleGroups: roleGroupsOf(t),
    workbench: workbenchConfigOf(t),
    rating: ratingConfigOf(t),
    userTerminal: userTerminalOf(t),
    notification: notificationOf(t),
    knowledgeOps: knowledgeOpsOf(t),
    system: {
      openApi: { ...sys.openApi, appSecret: sys.openApi.appSecret ? '••••••' : '' },
      subscribe: { ...sys.subscribe, secret: sys.subscribe.secret ? '••••••' : '' },
    },
    workbenchUi: workbenchUiOf(t),
    handoffForm: adminSettingsView(t).handoffForm,
  };
}

function sanitizeConsoleSection(t, section, value) {
  if (section === 'workbench') {
    t.settings.workbench = workbenchConfigOf({ settings: { workbench: deepMerge(t.settings.workbench || {}, value || {}) } });
    return;
  }
  if (section === 'rating') {
    t.settings.rating = ratingConfigOf({ settings: { rating: deepMerge(t.settings.rating || {}, value || {}) } });
    if (t.settings.rating.mode === 7) t.settings.rating.badThreshold = Math.min(7, t.settings.rating.badThreshold);
    return;
  }
  if (section === 'userTerminal') {
    t.settings.userTerminal = userTerminalOf({ settings: { userTerminal: deepMerge(t.settings.userTerminal || {}, value || {}) } });
    return;
  }
  if (section === 'notification') {
    const merged = deepMerge(t.settings.notification || {}, value || {});
    t.settings.notification = notificationOf({ settings: { notification: merged } });
    return;
  }
  if (section === 'knowledgeOps') {
    t.settings.knowledgeOps = knowledgeOpsOf({ settings: { knowledgeOps: deepMerge(t.settings.knowledgeOps || {}, value || {}) } });
    return;
  }
  if (section === 'system') {
    const current = systemConfigOf(t);
    const merged = deepMerge(current, value || {});
    if (String(merged.openApi.appSecret || '') === '••••••') merged.openApi.appSecret = current.openApi.appSecret;
    if (String(merged.subscribe.secret || '') === '••••••') merged.subscribe.secret = current.subscribe.secret;
    t.settings.system = systemConfigOf({ settings: { system: merged } });
    return;
  }
  if (section === 'workbenchUi') {
    t.settings.workbenchUi = workbenchUiOf({ settings: { workbenchUi: deepMerge(t.settings.workbenchUi || {}, value || {}) } });
    return;
  }
  if (section === 'roleGroups') {
    const groups = roleGroupsOf({ agents: t.agents, roleGroups: value });
    const names = new Set();
    for (const g of groups) {
      if (names.has(g.name)) throw new Error(`分组名重复：${g.name}`);
      names.add(g.name);
      if (!g.agentIds.length) throw new Error(`分组「${g.name}」至少需要一名值班人员`);
    }
    t.roleGroups = groups;
    return;
  }
  throw new Error('未知配置分区');
}

const DISPATCH_MODES = new Set(['balanced', 'roundRobin', 'fixedOrder']);
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validWindow(start, end) {
  return TIME_RE.test(String(start || '')) && TIME_RE.test(String(end || ''));
}

function validDate(value) {
  const s = String(value || '');
  if (!DATE_RE.test(s)) return false;
  const [y, m, d] = s.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

function clampInt(value, min, max, fallback) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function dispatchConfigOf(t) {
  const d = (t && t.settings && t.settings.dispatch) || {};
  return {
    mode: DISPATCH_MODES.has(d.mode) ? d.mode : 'balanced',
    smart: d.smart !== false,
    avoidComplaintDays: clampInt(d.avoidComplaintDays, 0, 365, 0),
    avoidBadReviewDays: clampInt(d.avoidBadReviewDays, 0, 365, 0),
    badReviewMaxScore: clampInt(d.badReviewMaxScore, 1, 5, 2),
    transferSmart: !!d.transferSmart,
  };
}

function profileOf(a) {
  const p = (a && a.profile) || {};
  const nickname = String(p.nickname || (a ? a.name : '')).trim().slice(0, 20) || (a ? a.name : '');
  const phone = String(p.phone || '').trim().slice(0, 24);
  return {
    nickname,
    phone,
    avatarColor: /^#[0-9a-f]{6}$/i.test(String(p.avatarColor || '')) ? p.avatarColor : ((a && a.avatarColor) || '#5f7fbf'),
    sound: p.sound !== false,
    flash: p.flash !== false,
    browserNotify: !!p.browserNotify,
    updatedAt: p.updatedAt || null,
  };
}

function incidentPublic(x, t) {
  return {
    id: x.id,
    tenantId: x.tenantId,
    tenantName: t ? t.name : x.tenantId,
    title: x.title,
    level: x.level,
    env: x.env,
    status: x.status,
    category: x.category,
    reporter: x.reporter,
    responder: x.responder,
    description: x.description,
    result: x.result,
    ticketKey: x.ticketKey || '',
    roomName: x.roomName || '',
    roomUrl: x.roomUrl || '',
    roomCreatedAt: x.roomCreatedAt || null,
    createdAt: x.createdAt,
    updatedAt: x.updatedAt,
  };
}

function normalizeIncidentBody(b, tenant, cur) {
  const curObj = cur || {};
  const title = String(b.title !== undefined ? b.title : (curObj.title || '')).trim().slice(0, 80);
  const level = ['P1', 'P2', 'P3', 'P4'].includes(String(b.level !== undefined ? b.level : (curObj.level || '')))
    ? String(b.level !== undefined ? b.level : curObj.level)
    : 'P3';
  const env = ['生产', '预发', '测试'].includes(String(b.env !== undefined ? b.env : (curObj.env || '')))
    ? String(b.env !== undefined ? b.env : curObj.env)
    : '生产';
  const status = ['处理中', '观察中', '已恢复', '已关闭'].includes(String(b.status !== undefined ? b.status : (curObj.status || '')))
    ? String(b.status !== undefined ? b.status : curObj.status)
    : '处理中';
  const category = ['监控告警', '人工上报', '工单升级', '其他'].includes(String(b.category !== undefined ? b.category : (curObj.category || '')))
    ? String(b.category !== undefined ? b.category : curObj.category)
    : '人工上报';
  const description = String(b.description !== undefined ? b.description : (curObj.description || '')).trim().slice(0, 2000);
  const result = String(b.result !== undefined ? b.result : (curObj.result || '')).trim().slice(0, 1000);
  const responder = String(b.responder !== undefined ? b.responder : (curObj.responder || '')).trim().slice(0, 30);
  const ticketKey = String(b.ticketKey !== undefined ? b.ticketKey : (curObj.ticketKey || '')).trim().slice(0, 30);
  return { title, level, env, status, category, description, result, responder, ticketKey };
}

function matchDomain(t, text) {
  const f = handoffFormOf(t);
  if (!f.enabled) return null;
  const s = String(text || '');
  let hit = null;
  for (const d of f.domains) {
    if (!d.label || !s.includes(d.label)) continue;
    if (!hit || d.label.length > hit.label.length) hit = d;
  }
  return hit;
}

function publicTenant(t) {
  const ut = userTerminalOf(t);
  return {
    id: t.id,
    name: t.name,
    brand: t.brand,
    tagline: t.tagline,
    color: t.color,
    welcome: t.settings.welcome,
    suggested: t.settings.suggested,
    handoffForm: publicHandoffForm(t),
    agents: (t.agents || []).map(agentPublic),
    userTerminal: {
      basic: {
        guide: ut.basic.guide,
        themeColor: ut.basic.themeColor,
        logoText: ut.basic.logoText,
        features: ut.basic.features,
        channel: ut.basic.channel,
      },
      robot: { nickname: ut.robot.nickname, avatarText: ut.robot.avatarText },
      conversation: { visitorClose: ut.conversation.visitorClose, reopen: ut.conversation.reopen },
      mode: { hotRecommend: ut.mode.hotRecommend, serviceMode: ut.mode.serviceMode },
      permanentButtons: ut.permanentButtons.filter((b) => b.enabled).map((b) => ({
        id: b.id, name: b.name, desc: b.desc, clickType: b.clickType, target: b.target,
      })),
    },
    announcement: activeAnnouncementOf(t),
    rating: ratingConfigOf(t),
  };
}

function flagsOf(c) {
  const tags = (c.tags || []).map(String);
  const has = (needle) => tags.some((x) => x.includes(needle));
  const out = [];
  if (has('投诉')) out.push({ key: 'complaint', label: '投诉', rank: 0 });
  if (has('舆情')) out.push({ key: 'opinion', label: '舆情', rank: 1 });
  if (has('重点用户')) out.push({ key: 'vip', label: '重点用户', rank: 2 });
  if (has('紧急')) out.push({ key: 'urgent', label: '紧急', rank: 3 });
  if (has('响应超时')) out.push({ key: 'response_timeout', label: '响应超时', rank: 4 });
  if (has('解决超时')) out.push({ key: 'resolve_timeout', label: '解决超时', rank: 5 });
  return out;
}

function businessRank(c) {
  const flags = flagsOf(c);
  return flags.length ? Math.min(...flags.map((f) => f.rank)) : 99;
}

function ratingsOf(c) {
  if (c.ratings) return c.ratings;
  if (c.csat) return { mode: 5, service: c.csat.score, comment: c.csat.comment || '', at: c.csat.at, legacy: true };
  return null;
}

function convForVisitor(c) {
  const t = getTenant(c.tenantId);
  return {
    id: c.id,
    tenantId: c.tenantId,
    visitorName: c.visitorName,
    status: c.status,
    assignee: agentPublic(assigneeOf(c)),
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    handoffAt: c.handoffAt,
    closedAt: c.closedAt,
    closeReason: c.closeReason || '',
    priority: c.priority || 'P3',
    tags: c.tags || [],
    flags: flagsOf(c),
    businessRank: businessRank(c),
    csat: c.csat,
    ratings: ratingsOf(c),
    ratingConfig: ratingConfigOf(t),
    workbench: workbenchConfigOf(t),
    agentReadAt: c.agentReadAt || null,
    visitorReadAt: c.visitorReadAt || null,
    meta: {
      offhours: !!(c.meta && c.meta.offhours),
      module: (c.meta && c.meta.module) || null,
    },
    messages: c.messages,
  };
}

function convForStaff(c) {
  const v = convForVisitor(c);
  v.meta = { ...v.meta, fields: (c.meta && c.meta.fields) || [] };
  return v;
}

function convSummary(c) {
  const t = getTenant(c.tenantId);
  const last = c.messages[c.messages.length - 1];
  const lastVisitor = [...c.messages].reverse().find((m) => m.role === 'visitor');
  const unread = c.agentReadAt ? (lastVisitor ? new Date(lastVisitor.at) > new Date(c.agentReadAt) : false) : !!lastVisitor;
  return {
    id: c.id,
    tenantId: c.tenantId,
    tenantName: t ? t.name : c.tenantId,
    visitorName: c.visitorName,
    status: c.status,
    assignee: agentPublic(assigneeOf(c)),
    priority: c.priority || 'P3',
    tags: c.tags || [],
    flags: flagsOf(c),
    businessRank: businessRank(c),
    closeReason: c.closeReason || '',
    createdAt: c.createdAt,
    updatedAt: c.updatedAt,
    handoffAt: c.handoffAt,
    closedAt: c.closedAt,
    csat: c.csat,
    ratings: ratingsOf(c),
    messageCount: c.messages.length,
    lastMessage: last ? { id: last.id, role: last.role, text: String(last.text || '').slice(0, 120), at: last.at } : null,
    unread,
  };
}

function appendMessage(c, msg) {
  c.messages.push(msg);
  c.updatedAt = msg.at;
  save();
}

function addParticipant(c, agentId) {
  if (!agentId) return;
  if (!Array.isArray(c.participantIds)) c.participantIds = [];
  if (!c.participantIds.includes(agentId)) c.participantIds.push(agentId);
  if (!Array.isArray(c.transferHistory)) c.transferHistory = [];
}

// ---------- duty ----------
function dutyInfo(tenantId, atMs = Date.now()) {
  const t = getTenant(tenantId);
  if (!t) return { covered: false, window: '', agents: [], next: '', dateKey: '' };
  const p = cnParts(atMs);
  const mins = p.minutes;
  const inWin = (r) => mins >= hmToMin(r.start) && mins < hmToMin(r.end);

  let covered = false;
  let window = '';
  let ids = [];
  let source = '';

  const ov = (t.overrides || []).find((o) => o.date === p.dateKey && inWin(o));
  if (ov) {
    covered = true;
    window = `${ov.start}-${ov.end}`;
    ids = ov.agentIds || [];
    source = 'override';
  } else {
    const rule = (t.dutyRules || []).find((r) => r.weekday === p.weekday && inWin(r));
    if (rule) {
      covered = true;
      window = `${rule.start}-${rule.end}`;
      ids = rule.agentIds || [];
      source = 'rule';
    } else {
      const monthly = (t.dutyMonthly || []).find((m) => Number(m.month) === p.month);
      if (monthly) {
        covered = true;
        window = `${p.month} 月全月`;
        ids = monthly.agentIds || [];
        source = 'monthly';
      } else {
        const fixedIds = (t.dutyFixed && t.dutyFixed.agentIds) || [];
        if (fixedIds.length) {
          covered = true;
          window = '固定值班';
          ids = fixedIds;
          source = 'fixed';
        }
      }
    }
  }

  const agents = ids.map((id) => getAgent(t.id, id)).filter(Boolean).map(agentPublic);

  let next = '';
  if (!covered) {
    for (let off = 0; off <= 7 && !next; off++) {
      const day = (p.weekday + off) % 7;
      const rules = (t.dutyRules || [])
        .filter((r) => r.weekday === day)
        .sort((a, b) => hmToMin(a.start) - hmToMin(b.start));
      for (const r of rules) {
        if (off === 0 && hmToMin(r.start) <= mins) continue;
        const label = off === 0 ? '今天' : off === 1 ? '明天' : WEEKDAYS[day];
        next = `${label} ${r.start}`;
        break;
      }
    }
  }

  return { covered, window, agents, next, dateKey: p.dateKey, source };
}

function chooseAgent(tenantId, candidateIds) {
  const t = getTenant(tenantId);
  if (!t) return null;
  const cfg = dispatchConfigOf(t);
  const convs = db.conversations.filter((c) => c.tenantId === tenantId);
  const openCount = (agentId) => convs.filter(
    (c) => c.assigneeId === agentId && ['ASSIGNED', 'SUSPENDED', 'PENDING'].includes(c.status),
  ).length;
  const lastAssigned = (agentId) => {
    let max = 0;
    for (const c of convs) {
      if (c.assigneeId !== agentId) continue;
      const ms = Date.parse(c.handoffAt || c.updatedAt || c.createdAt) || 0;
      if (ms > max) max = ms;
    }
    return max;
  };
  const order = (a) => (t.agents || []).indexOf(a);

  let online = (t.agents || []).filter((a) => candidateIds.includes(a.id) && a.online && supporterStatusOf(a) !== 'break');
  if (!online.length) return null;

  if (cfg.smart && (cfg.avoidComplaintDays || cfg.avoidBadReviewDays)) {
    const nowMs = Date.now();
    const shouldAvoid = (agent) => {
      if (cfg.avoidComplaintDays) {
        const cut = nowMs - cfg.avoidComplaintDays * DAY;
        const hit = convs.some((c) => c.assigneeId === agent.id && c.handoffAt
          && (Date.parse(c.handoffAt) || 0) >= cut
          && (c.tags || []).some((tag) => String(tag).includes('投诉')));
        if (hit) return true;
      }
      if (cfg.avoidBadReviewDays) {
        const cut = nowMs - cfg.avoidBadReviewDays * DAY;
        return convs.some((c) => c.assigneeId === agent.id && c.csat
          && Number(c.csat.score) <= cfg.badReviewMaxScore
          && (Date.parse(c.csat.at || c.closedAt || c.updatedAt) || 0) >= cut);
      }
      return false;
    };
    const kept = online.filter((a) => !shouldAvoid(a));
    if (kept.length) online = kept;
  }

  if (cfg.mode === 'roundRobin') {
    online.sort((a, b) => (lastAssigned(a.id) - lastAssigned(b.id)) || (order(a) - order(b)));
  } else if (cfg.mode === 'fixedOrder') {
    online.sort((a, b) => order(a) - order(b));
  } else {
    online.sort((a, b) => (openCount(a.id) - openCount(b.id)) || (lastAssigned(a.id) - lastAssigned(b.id)));
  }
  return online[0];
}

function readState(c) {
  return { agentReadAt: c.agentReadAt || null, visitorReadAt: c.visitorReadAt || null };
}

function emitRead(c) {
  sseEmit(c.id, 'read', readState(c));
}

function notifyState(c) {
  sseEmit(c.id, 'state', {
    status: c.status,
    assignee: agentPublic(assigneeOf(c)),
    handoffAt: c.handoffAt,
    closedAt: c.closedAt,
    resolvedAt: c.resolvedAt || null,
    closeReason: c.closeReason || '',
    csat: c.csat,
    ratings: ratingsOf(c),
    ...readState(c),
    meta: { offhours: !!(c.meta && c.meta.offhours) },
  });
}

function routeHandoff(c, reason, opt = {}) {
  if (c.status === 'ASSIGNED' || c.status === 'QUEUED' || c.status === 'CLOSED' || c.status === 'RESOLVED' || c.status === 'SUSPENDED' || c.status === 'PENDING') return;
  if (botRunning.has(c.id)) botCancel.add(c.id);
  const now = nowIso();
  c.handoffAt = now;
  const tenant = getTenant(c.tenantId);
  const form = tenant ? handoffFormOf(tenant) : { enabled: false, domains: [] };
  let domain = null;
  if (opt.form && opt.form.dispatch) {
    domain = { label: opt.form.dispatch.label, agentId: opt.form.dispatch.agentId || '' };
  } else if (form.enabled && form.domains.length) {
    if (opt.domainId) {
      domain = form.domains.find((d) => d.id === opt.domainId) || null;
    } else {
      const lastVisitor = [...c.messages].reverse().find((m) => m.role === 'visitor');
      domain = matchDomain(tenant, lastVisitor ? lastVisitor.text : '');
    }
  }
  const direct = domain && domain.agentId ? getAgent(c.tenantId, domain.agentId) : null;
  c.meta = c.meta || {};
  if (opt.form) {
    c.meta.handoffForm = { summary: opt.form.summary, answers: opt.form.labels };
  }
  if (opt.form && opt.form.summary) {
    appendMessage(c, {
      id: uid('m_'),
      role: 'system',
      text: `访客提交转人工表单：${opt.form.summary}`,
      at: now,
    });
    sseEmit(c.id, 'message', c.messages[c.messages.length - 1]);
  }
  if (direct) {
    c.status = 'ASSIGNED';
    c.assigneeId = direct.id;
    addParticipant(c, direct.id);
    c.meta.offhours = false;
    c.meta.module = domain.label;
    appendMessage(c, {
      id: uid('m_'),
      role: 'system',
      text: `已按模块「${domain.label}」转接给 ${direct.name}（${direct.team}），请稍候。`,
      at: now,
    });
    sseEmit(c.id, 'message', c.messages[c.messages.length - 1]);
    notifyState(c);
    return;
  }
  c.status = 'QUEUED';
  c.assigneeId = null;
  c.meta.module = domain ? domain.label : null;
  const duty = dutyInfo(c.tenantId);
  const chosen = duty.covered ? chooseAgent(c.tenantId, (duty.agents || []).map((a) => a.id)) : null;

  if (chosen) {
    c.status = 'ASSIGNED';
    c.assigneeId = chosen.id;
    addParticipant(c, chosen.id);
    c.meta = c.meta || {};
    c.meta.offhours = false;
    appendMessage(c, {
      id: uid('m_'),
      role: 'system',
      text: `已为你转接给 ${chosen.name}（${chosen.team}），请稍候。`,
      at: now,
    });
  } else {
    c.meta = c.meta || {};
    if (duty.covered) {
      c.meta.offhours = false;
      appendMessage(c, {
        id: uid('m_'),
        role: 'system',
        text: `当前值班同学暂时离线，已进入人工队列（值班时段 ${duty.window}），上线后会第一时间接手。`,
        at: now,
      });
    } else {
      c.meta.offhours = true;
      const nxt = duty.next ? `（下一次值班 ${duty.next}）` : '';
      appendMessage(c, {
        id: uid('m_'),
        role: 'system',
        text: `当前非值班时间${nxt}，已记录你的问题，值班同事上线后会接手。`,
        at: now,
      });
    }
  }
  const last = c.messages[c.messages.length - 1];
  sseEmit(c.id, 'message', last);
  notifyState(c);
}

// ---------- retrieval & bot ----------
const STOP = new Set([
  '的', '了', '是', '在', '和', '与', '及', '或', '有', '没有', '怎么', '如何', '什么', '为什么', '吗', '呢', '啊',
  '我', '你', '他', '我们', '你们', '一下', '这个', '那个', '可以', '需要', '请问', '帮我', '现在', '今天',
  '一个', '还是', '就是', '然后', '以及', '对于', '关于', '请问', '想要', '能够', '是否',
]);

function tokenize(text) {
  const out = new Set();
  const lower = String(text || '').toLowerCase();
  for (const w of lower.match(/[a-z0-9_-]{2,}/g) || []) out.add(w);
  const cn = lower.replace(/[^\u4e00-\u9fa5]/g, ' ');
  for (const run of cn.split(/\s+/)) {
    if (!run) continue;
    if (run.length <= 6 && !STOP.has(run)) out.add(run);
    for (let i = 0; i < run.length - 1; i++) {
      const bg = run.slice(i, i + 2);
      if (!STOP.has(bg)) out.add(bg);
    }
    for (let i = 0; i < run.length - 2; i++) {
      const tg = run.slice(i, i + 3);
      if (!STOP.has(tg)) out.add(tg);
    }
  }
  return out;
}

function docScore(doc, qTerms, idf, boostId) {
  const titleTerms = tokenize(`${doc.title} ${(doc.keywords || []).join(' ')}`);
  const bodyTerms = tokenize(doc.body);
  let score = 0;
  for (const term of qTerms) {
    let w = idf(term);
    if (titleTerms.has(term)) w *= 2.2;
    else if (bodyTerms.has(term)) w *= 1;
    else continue;
    score += w;
  }
  if ((doc.keywords || []).some((k) => {
    const ks = String(k).toLowerCase();
    return ks.length >= 2 && [...qTerms].some((t) => t.length >= 2 && ks.includes(t));
  })) score += 0.5;
  if (boostId && doc.id === boostId) score += 2;
  return score;
}

function retrieve(tenant, query, boostId) {
  const docs = tenant.docs || [];
  if (!docs.length) return { best: null, ranked: [] };
  const qTerms = tokenize(query);
  const df = new Map();
  const docTerms = docs.map((d) => tokenize(`${d.title} ${(d.keywords || []).join(' ')} ${d.body}`));
  for (const set of docTerms) for (const t of set) df.set(t, (df.get(t) || 0) + 1);
  const N = docs.length;
  const idf = (term) => Math.log(1 + N / (1 + (df.get(term) || 0)));
  const ranked = docs
    .map((d, i) => ({ doc: d, score: docScore(d, qTerms, idf, boostId) }))
    .sort((a, b) => b.score - a.score);
  return { best: ranked[0] && ranked[0].score >= 2 ? ranked[0] : null, ranked };
}

function splitSentences(body) {
  return String(body || '')
    .split(/(?<=[。！？!?\n])/)
    .map((s) => s.trim())
    .filter((s) => s.length > 4);
}

function answerFromDoc(doc, query) {
  const q = tokenize(query);
  const sents = splitSentences(doc.body);
  const scored = sents.map((s, i) => {
    const terms = tokenize(s);
    let hit = 0;
    for (const t of q) if (terms.has(t)) hit += 1;
    return { s, i, hit };
  }).sort((a, b) => b.hit - a.hit || a.i - b.i);
  const pick = scored.filter((x) => x.hit > 0).slice(0, 2).map((x) => x.s);
  const text = pick.length ? pick.join('') : sents.slice(0, 2).join('');
  return text;
}

function ticketSearch(tenant, text) {
  const tickets = tenant.tickets || [];
  const keys = [...String(text).matchAll(/\b(?:T|G|N)-\d{3,}\b|#\d{3,}/gi)].map((m) => m[0].replace('#', '').toUpperCase());
  if (keys.length) {
    const hit = tickets.filter((t) => keys.some((k) => t.key.toUpperCase() === k || t.key.toUpperCase().includes(k)));
    if (hit.length) return hit;
  }
  const q = tokenize(text);
  const scored = tickets.map((t) => {
    const terms = tokenize(`${t.key} ${t.title} ${t.type} ${t.status} ${t.owner} ${t.desc || ''}`);
    let hit = 0;
    for (const x of q) if (terms.has(x)) hit++;
    return { t, hit };
  }).filter((x) => x.hit > 0).sort((a, b) => b.hit - a.hit);
  return scored.slice(0, 3).map((x) => x.t);
}

function releaseSearch(tenant, text) {
  const releases = tenant.releases || [];
  const q = tokenize(text);
  const scored = releases.map((r) => {
    const terms = tokenize(`${r.service} ${r.env} ${r.version} ${r.status} ${r.owner}`);
    let hit = 0;
    for (const x of q) if (terms.has(x)) hit++;
    return { r, hit };
  }).sort((a, b) => b.hit - a.hit || new Date(b.r.startedAt) - new Date(a.r.startedAt));
  const good = scored.filter((x) => x.hit > 0).map((x) => x.r);
  return (good.length ? good : releases).slice(0, 4);
}

function releaseItem(r) {
  return { id: r.id, service: r.service, env: r.env, version: r.version, status: r.status, owner: r.owner, startedAt: r.startedAt, finishedAt: r.finishedAt };
}

function ticketItem(t) {
  return { key: t.key, title: t.title, type: t.type, status: t.status, owner: t.owner, priority: t.priority, updatedAt: t.updatedAt };
}

function docSearch(tenant, text) {
  const docs = tenant.docs || [];
  const q = tokenize(text);
  const scored = docs.map((d) => {
    const terms = tokenize(`${d.title} ${d.body || ''}`);
    let hit = 0;
    for (const x of q) if (terms.has(x)) hit++;
    return { d, hit };
  }).sort((a, b) => b.hit - a.hit);
  return scored.filter((x) => x.hit > 0).map((x) => x.d).slice(0, 3);
}

function docItem(d) {
  return { id: d.id, title: d.title, excerpt: String(d.body || '').slice(0, 80) };
}

function generateBotResult(c, text) {
  const t = getTenant(c.tenantId);
  const q = String(text || '').trim();
  const meta = c.meta || (c.meta = {});

  let effective = q;
  const follow = meta.lastTicketKey && q.length <= 16
    && !/值班|发布|上线|部署|灰度|回滚|流水线/.test(q)
    && /这个|它|该|刚才|上面|现在|怎么样|状态|然后/.test(q) && !/T-|G-|N-|#/.test(q);
  if (follow) effective = `${meta.lastTicketKey} ${q}`;

  const hasTicketKey = /\b(?:T|G|N)-\d{3,}\b|#\d{3,}/i.test(effective);
  const ticketIntent = hasTicketKey || /(查|看|状态|进度|列表|有哪些|我的|处理).{0,8}(工单|缺陷|需求)|工单.{0,6}(状态|进度|列表|到哪)/.test(effective);
  const releaseIntent = /(查|看|状态|计划|最近|哪些|怎么样|进度|列表|有没有).{0,10}(发布|上线|部署|流水线|发版|灰度|回滚)|(发布|上线|部署|发版|灰度|回滚).{0,8}(状态|计划|进度|列表|到哪)/.test(effective);
  const dutyIntent = /(谁值班|现在谁|当前值班|值班的是|谁在值班|有人在吗|人工在线|谁在线)/.test(effective);

  if (ticketIntent) {
    const found = ticketSearch(t, effective);
    meta.lowConf = 0;
    if (found.length) {
      meta.lastTicketKey = found[0].key;
      const one = found[0];
      const textReply = hasTicketKey || found.length === 1
        ? `工单 ${one.key}：${one.title}\n状态：${one.status}｜类型：${one.type}｜负责人：${one.owner}\n最近更新：${fmtTime(one.updatedAt)}`
        : `我找到 ${found.length} 条相关工单，详情见下方卡片。`;
      return {
        text: textReply,
        tool: { type: 'ticket', items: found.map(ticketItem) },
      };
    }
    return {
      text: '没有查到匹配的工单。你可以提供工单号（如 T-1042），或描述所属系统和现象，我再查一次。',
    };
  }

  if (releaseIntent) {
    const found = releaseSearch(t, effective);
    meta.lowConf = 0;
    if (found.length) {
      const names = found.map((r) => `${r.service} ${r.version}（${r.env}，${r.status}）`).join('；');
      return {
        text: `最近的相关发布如下：${names}。详情见下方卡片。`,
        tool: { type: 'release', items: found.map(releaseItem) },
      };
    }
  }

  if (dutyIntent) {
    const duty = dutyInfo(c.tenantId);
    meta.lowConf = 0;
    if (duty.agents && duty.agents.length) {
      const names = duty.agents.map((a) => `${a.name}（${a.team}${a.online ? '，在线' : '，离线'}）`).join('、');
      return {
        text: `当前值班：${names}，值班时段 ${duty.window}。`,
        tool: { type: 'duty', items: duty.agents.map((a) => ({ name: a.name, team: a.team, online: a.online, window: duty.window })) },
      };
    }
    return {
      text: duty.covered
        ? `当前值班时段为 ${duty.window}，但值班同学暂时不在线。你可以转人工，上线后会接手。`
        : `当前是非值班时间${duty.next ? `，下一次值班 ${duty.next}` : ''}。你可以留言，值班同事上线后会接手。`,
    };
  }

  const boost = meta.lastDocId;
  const result = retrieve(t, effective, boost);
  if (result.best) {
    const doc = result.best.doc;
    meta.lastDocId = doc.id;
    meta.lowConf = 0;
    const answer = answerFromDoc(doc, effective);
    const citations = result.ranked
      .filter((x) => x.score >= Math.max(2, result.best.score * 0.55))
      .slice(0, 2)
      .map((x) => ({ docId: x.doc.id, title: x.doc.title, excerpt: String(x.doc.body).slice(0, 160) }));
    return {
      text: `根据《${doc.title}》：${answer}`,
      citations,
    };
  }

  meta.lowConf = (meta.lowConf || 0) + 1;
  const limit = (t.settings && t.settings.autoHandoff) || 2;
  if (meta.lowConf >= limit) {
    meta.lowConf = 0;
    return {
      text: '我连续几次都没能在知识库找到可靠依据。为了不耽误你，我先为你转接人工，稍后会由值班同事接手。',
      autoHandoff: true,
      handoffReason: '多次未命中知识库',
    };
  }
  return {
    text: '这个问题我在当前知识库里没有找到可靠依据。你可以直接转人工，或补充一下所属系统/报错信息，我再查一次。',
  };
}

const streams = new Map();
const botRunning = new Set();
const botPending = new Set();
const botCancel = new Set();

function sseEmit(convId, event, data) {
  const set = streams.get(convId);
  if (!set) return;
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of set) {
    try { res.write(payload); } catch { /* ignore */ }
  }
}

async function runBot(c) {
  if (c.status !== 'BOT') return;
  if (botRunning.has(c.id)) { botPending.add(c.id); return; }
  botRunning.add(c.id);
  try {
    while (c.status === 'BOT') {
      const hasPending = botPending.delete(c.id);
      let last = c.messages[c.messages.length - 1];
      if (hasPending) last = [...c.messages].reverse().find((m) => m.role === 'visitor');
      if (!last || last.role !== 'visitor') break;
      const text = String(last.text || '').trim();
      const n = (last.attachments || []).length;
      let result;
      if (n && !text) {
        result = { text: '收到附件。我目前只能阅读文字内容，需要人工看附件的话可以点“转人工”，或补一句文字说明。' };
      } else {
        result = generateBotResult(c, last.text || '');
        if (n && result.text) result = { ...result, text: `已收到 ${n} 个附件。${result.text}` };
      }
      await streamBotReply(c, result);
      if (result.autoHandoff) {
        routeHandoff(c, result.handoffReason || '多次未命中知识库');
        break;
      }
    }
  } finally {
    botPending.delete(c.id);
    botRunning.delete(c.id);
    botCancel.delete(c.id);
  }
}

async function streamBotReply(c, result) {
  const mid = uid('m_');
  const cancelled = () => botCancel.has(c.id);
  sseEmit(c.id, 'bot_start', { id: mid, at: nowIso() });
  await sleep(220);
  if (cancelled()) {
    botCancel.delete(c.id);
    sseEmit(c.id, 'bot_end', { message: null, cancelled: true });
    return;
  }
  const full = result.text;
  let i = 0;
  while (i < full.length) {
    if (cancelled()) {
      botCancel.delete(c.id);
      sseEmit(c.id, 'bot_end', { message: null, cancelled: true });
      return;
    }
    const step = full.length > 120 ? 4 : 2;
    const delta = full.slice(i, i + step);
    sseEmit(c.id, 'bot_delta', { id: mid, delta });
    i += step;
    await sleep(28);
  }
  const msg = {
    id: mid,
    role: 'bot',
    text: full,
    at: nowIso(),
    ...(result.citations ? { citations: result.citations } : {}),
    ...(result.tool ? { tool: result.tool } : {}),
  };
  appendMessage(c, msg);
  sseEmit(c.id, 'bot_end', { message: msg });
}

// ============================================================================
// 鉴权适配层（AUTH ADAPTER）
// ----------------------------------------------------------------------------
// 演示环境用「租户 + 工号 + PIN」登录：PIN 只以 scrypt 凭证（{salt, hash}）保存，
// 明文不落库、不进任何接口响应，后台列表只显示掩码。真实场景请改用手机号+验证码、
// 企业 IM 扫码、内网 SSO（OIDC/CAS/LDAP）等自有身份体系，改动集中在四处：
//   1) checkCredential()      —— 替换成校验验证码/ticket/OIDC id_token；
//   2) issueSession()+COOKIE_* —— 替换成短时 access token + 服务端会话表（可主动吊销），
//      走 HTTPS 时补 `Secure`，或用 `__Host-` 前缀锁定端口；
//   3) credentialVersion()    —— 替换成身份中心的凭据版本号/在职标记，写进 Cookie 的 `pv`
//      字段即可让改密、离职、禁用后的旧会话立刻失效；
//   4) roleSessionValid()/canViewConv() —— 替换成查询自有角色与数据权限。
// 业务接口一律通过 requireRole() / canViewConv() 判权限，不要在其他地方直接读 Cookie，
// 这样替换鉴权后端时不需要逐个接口改。
// 注意：Cookie 签名合法 ≠ 会话有效。任何直接用 sessionOf() 的地方都必须再过一遍
// roleSessionValid()（D58 就是漏了这一步，导致改密后旧 Cookie 仍能读会话与附件）。
// ============================================================================
function makeCredential(secret) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(String(secret), salt, 64, SCRYPT_OPTS).toString('hex');
  return { salt, hash };
}

function checkCredential(secret, cred) {
  if (!secret || !cred || !cred.salt || !cred.hash) return false;
  const cand = crypto.scryptSync(String(secret), cred.salt, 64, SCRYPT_OPTS);
  const stored = Buffer.from(cred.hash, 'hex');
  return cand.length === stored.length && crypto.timingSafeEqual(cand, stored);
}

function credentialVersion(cred) {
  if (!cred || !cred.hash) return '';
  return crypto.createHash('sha256').update(`${cred.salt}:${cred.hash}`).digest('hex').slice(0, 12);
}

// ---------- sessions ----------
function loginKeys(req, scopeKey) {
  const ip = (req.socket && req.socket.remoteAddress) || 'unknown';
  return {
    ipKey: `ip:${ip}`,
    acctKey: `acct:${ip}|${scopeKey}`,
  };
}

function loginBlocked(key) {
  const rec = LOGIN_FAILS.get(key);
  if (!rec) return false;
  if (Date.now() > rec.resetAt) { LOGIN_FAILS.delete(key); return false; }
  return rec.count >= rec.max;
}

function noteLoginFail(key, max) {
  const now = Date.now();
  let rec = LOGIN_FAILS.get(key);
  if (!rec || now > rec.resetAt) {
    rec = { count: 0, resetAt: now + LOGIN_WINDOW, max };
    LOGIN_FAILS.set(key, rec);
  }
  rec.count += 1;
  if (LOGIN_FAILS.size > 5000) {
    for (const [k, r] of LOGIN_FAILS) if (now > r.resetAt) LOGIN_FAILS.delete(k);
  }
}

function sign(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}

function verify(token) {
  if (typeof token !== 'string' || !token.includes('.')) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const expect = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
    if (!data.exp || data.exp < Date.now()) return null;
    return data;
  } catch {
    return null;
  }
}

function getCookies(req) {
  const raw = req.headers.cookie || '';
  const out = {};
  for (const part of raw.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    let val = part.slice(idx + 1).trim();
    try { val = decodeURIComponent(val); } catch { /* keep raw value */ }
    out[key] = val;
  }
  return out;
}

function sessionOf(req, role) {
  if (!COOKIE_ROLE[role]) return null;
  const c = getCookies(req);
  for (const name of [COOKIE_ROLE[role], COOKIE]) {
    const s = verify(c[name]);
    if (s && s.role === role) return s;
  }
  return null;
}

function session(req) {
  const c = getCookies(req);
  for (const name of [COOKIE_ROLE.admin, COOKIE_ROLE.agent, COOKIE]) {
    const s = verify(c[name]);
    if (s) return s;
  }
  return null;
}

// 登录态签发点：换成自有身份体系时改这里（Cookie 名、有效期、Secure/SameSite、是否用服务端会话表）
function issueSession(res, payload) {
  const exp = Date.now() + SESSION_DAYS * DAY;
  const token = sign({ ...payload, exp });
  const name = COOKIE_ROLE[payload.role] || COOKIE;
  res.setHeader('Set-Cookie', `${name}=${encodeURIComponent(token)}; HttpOnly; Path=/; Max-Age=${SESSION_DAYS * 24 * 3600}; SameSite=Lax`);
}

const setLogin = issueSession;

// 滑动续期：剩余不足一半时重发 Cookie，持续使用就不会掉线
function renewSession(res, s) {
  if (s.exp - Date.now() > SESSION_DAYS * DAY / 2) return;
  const { exp, ...payload } = s;
  setLogin(res, payload);
}

function json(res, code, obj, extraHeaders = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...extraHeaders });
  res.end(body);
}

async function body(req) {
  if (req.__jsonBody) return req.__jsonBody;
  let buf;
  try {
    buf = await rawBody(req, 2 * 1024 * 1024);
  } catch (e) {
    const err = new Error('请求体过大');
    err.status = 413;
    throw err;
  }
  if (!buf.length) { req.__jsonBody = {}; return req.__jsonBody; }
  try {
    const parsed = JSON.parse(buf.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      const err = new Error('请求体必须是 JSON 对象');
      err.status = 400;
      throw err;
    }
    req.__jsonBody = parsed;
    return parsed;
  } catch (e) {
    if (e && e.status === 400) throw e;
    const err = new Error('JSON 格式错误');
    err.status = 400;
    throw err;
  }
}

// 会话有效性回查：签名之外还要确认账号仍在、角色仍对、凭据版本未变（改 PIN/降级/删除即吊销）
function roleSessionValid(s) {
  if (!s) return false;
  if (s.role === 'admin') {
    if (!s.tenantId) return !!s.pv && credentialVersion(db.settings.adminPin) === s.pv;
    const a = getAgent(s.tenantId, s.agentId);
    return !!(a && a.role === 'tenantAdmin' && s.pv && credentialVersion(a.pin) === s.pv);
  }
  if (s.role === 'agent') {
    if (s.viaPlatform) {
      // 平台巡视会话绑租户，凭据版本跟平台管理员 PIN 走：改 PIN 即吊销
      return !!getTenant(s.tenantId) && !!s.pv && credentialVersion(db.settings.adminPin) === s.pv;
    }
    const a = getAgent(s.tenantId, s.agentId);
    return !!(a && s.pv && credentialVersion(a.pin) === s.pv);
  }
  return false;
}

function requireRole(req, res, role) {
  const s = sessionOf(req, role);
  if (!s || !roleSessionValid(s)) {
    json(res, 401, { error: 'unauthorized' });
    return null;
  }
  renewSession(res, s);
  return s;
}

function staffCanViewConv(req, c) {
  const adm = sessionOf(req, 'admin');
  if (adm && roleSessionValid(adm) && (!adm.tenantId || adm.tenantId === c.tenantId)) return true;
  const a = sessionOf(req, 'agent');
  return !!(a && roleSessionValid(a) && a.tenantId === c.tenantId);
}

function canViewConv(req, c, token) {
  if (staffCanViewConv(req, c)) return true;
  return !!token && token === c.visitorToken;
}

// 附件读取权限与会话读取权限同源：访客 token / 本租户客服 / 本租户或平台管理员
function canReadUpload(req, url, rec) {
  const c = getConv(rec.convId);
  if (!c) return false;
  return canViewConv(req, c, url.searchParams.get('token'));
}

// ---------- api ----------
async function handleApi(req, res, url) {
  const p = url.pathname;
  const method = req.method || 'GET';

  // 状态变更请求只接受同源来源（SameSite=Lax 之外的第二道 CSRF 防线）
  if (method !== 'GET' && method !== 'HEAD' && req.headers.origin) {
    let sameOrigin = false;
    try { sameOrigin = new URL(req.headers.origin).host === req.headers.host; } catch { /* 非法 Origin 直接拒绝 */ }
    if (!sameOrigin) return json(res, 403, { error: '跨站请求被拒绝' });
  }

  // 租户管理员（scope=tenant）只能操作本租户：GET 强制租户参数，写请求强制 body.tenantId
  if (p.startsWith('/api/admin/')) {
    const scoped = sessionOf(req, 'admin');
    if (scoped && scoped.tenantId) {
      const own = scoped.tenantId;
      if (method === 'GET') {
        const wanted = url.searchParams.get('tenant');
        if (wanted && wanted !== 'all' && wanted !== own) return json(res, 403, { error: '无权访问其他租户' });
        url.searchParams.set('tenant', own);
      } else {
        let b = null;
        try { b = await body(req); } catch { b = null; }
        if (b && typeof b === 'object') {
          if (b.tenantId !== undefined && b.tenantId !== own) return json(res, 403, { error: '无权访问其他租户' });
          b.tenantId = own;
        }
      }
    }
  }

  // login
  if (p === '/api/login' && method === 'POST') {
    const b = await body(req);
    const tooMany = (keys) => loginBlocked(keys.ipKey) || loginBlocked(keys.acctKey);
    const fail = async (keys, code = 401, error = 'PIN 不正确') => {
      noteLoginFail(keys.ipKey, LOGIN_MAX_PER_IP);
      noteLoginFail(keys.acctKey, LOGIN_MAX_PER_ACCOUNT);
      await sleep(200);
      return json(res, code, { error });
    };
    if (b.role === 'admin') {
      const keys = loginKeys(req, 'platform');
      if (tooMany(keys)) return json(res, 429, { error: '尝试次数过多，请稍后再试' }, { 'Retry-After': '600' });
      // 凭证校验点：接入自有身份体系时替换 checkCredential()
      if (!checkCredential(String(b.pin || ''), db.settings.adminPin)) return fail(keys);
      setLogin(res, { role: 'admin', scope: 'platform', pv: credentialVersion(db.settings.adminPin) });
      return json(res, 200, { role: 'admin', scope: 'platform' });
    }
    if (b.role === 'tenantAdmin') {
      const keys = loginKeys(req, `${b.tenantId || ''}|${b.agentId || ''}`);
      if (tooMany(keys)) return json(res, 429, { error: '尝试次数过多，请稍后再试' }, { 'Retry-After': '600' });
      const t = getTenant(b.tenantId);
      if (!t) return json(res, 404, { error: '租户不存在' });
      const a = (t.agents || []).find((x) => x.id === b.agentId);
      if (!a || !checkCredential(String(b.pin || ''), a.pin)) return fail(keys, 401, '工号或 PIN 不正确');
      if (a.role !== 'tenantAdmin') return json(res, 403, { error: '该账号没有租户管理员权限' });
      setLogin(res, { role: 'admin', scope: 'tenant', tenantId: t.id, agentId: a.id, pv: credentialVersion(a.pin) });
      return json(res, 200, { role: 'admin', scope: 'tenant', tenantId: t.id, agentId: a.id, name: a.name });
    }
    if (b.role === 'agent') {
      const keys = loginKeys(req, `${b.tenantId || ''}|${b.agentId || ''}`);
      if (tooMany(keys)) return json(res, 429, { error: '尝试次数过多，请稍后再试' }, { 'Retry-After': '600' });
      const t = getTenant(b.tenantId);
      if (!t) return json(res, 404, { error: '租户不存在' });
      const a = (t.agents || []).find((x) => x.id === b.agentId);
      if (!a || !checkCredential(String(b.pin || ''), a.pin)) return fail(keys, 401, '工号或 PIN 不正确');
      setLogin(res, { role: 'agent', tenantId: t.id, agentId: a.id, pv: credentialVersion(a.pin) });
      return json(res, 200, { role: 'agent', tenantId: t.id, agentId: a.id, name: a.name });
    }
    return json(res, 400, { error: 'role 必须是 agent、tenantAdmin 或 admin' });
  }

  if (p === '/api/logout' && method === 'POST') {
    let role = '';
    try { role = String((await body(req)).role || ''); } catch { role = ''; }
    // 只退当前控制台；旧版单 Cookie 一并清掉
    const names = COOKIE_ROLE[role] ? [COOKIE_ROLE[role], COOKIE] : [COOKIE_ROLE.admin, COOKIE_ROLE.agent, COOKIE];
    res.setHeader('Set-Cookie', names.map((n) => `${n}=; HttpOnly; Path=/; Max-Age=0; SameSite=Lax`));
    return json(res, 200, { ok: true });
  }

  if (p === '/api/me' && method === 'GET') {
    const want = url.searchParams.get('role');
    const s = want ? sessionOf(req, want) : session(req);
    if (!s || !roleSessionValid(s)) return json(res, 200, { user: null });
    if (s.role === 'agent') {
      const a = staffOf(s.tenantId, s.agentId);
      return json(res, 200, { user: { ...s, name: a ? a.name : '', team: a ? a.team : '', online: a ? !!a.online : false } });
    }
    return json(res, 200, { user: s });
  }

  // public
  if (p === '/api/public/tenants' && method === 'GET') {
    return json(res, 200, { tenants: db.tenants.map(publicTenant) });
  }

  if (p === '/api/public/doc' && method === 'GET') {
    const tenantId = url.searchParams.get('tenant');
    const docId = url.searchParams.get('id');
    const t = getTenant(tenantId);
    const d = t && (t.docs || []).find((x) => x.id === docId);
    if (!d) return json(res, 404, { error: 'not found' });
    return json(res, 200, { doc: { id: d.id, title: d.title, body: d.body } });
  }

  if (p === '/api/public/tickets' && method === 'GET') {
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    const q = String(url.searchParams.get('q') || '').trim().toLowerCase().slice(0, 60);
    const list = (t.tickets || []).filter((x) => !q
      || [x.key, x.title, x.type, x.status, x.owner].some((v) => String(v || '').toLowerCase().includes(q)));
    return json(res, 200, {
      tickets: list.slice(0, 30).map((x) => ({
        key: x.key, title: x.title, type: x.type, status: x.status,
        owner: x.owner, priority: x.priority, updatedAt: x.updatedAt,
      })),
    });
  }

  // visitor create conversation
  if (p === '/api/conversations' && method === 'POST') {
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const now = nowIso();
    const c = {
      id: uid('c_'),
      tenantId: t.id,
      visitorToken: uid('vt_'),
      visitorName: String(b.name || '访客').slice(0, 40),
      status: 'BOT',
      assigneeId: null,
      handoffAt: null,
      closedAt: null,
      createdAt: now,
      updatedAt: now,
      agentReadAt: null,
      visitorReadAt: null,
      priority: 'P3',
      tags: [],
      meta: {},
      csat: null,
      participantIds: [],
      transferHistory: [],
      messages: [],
    };
    c.messages.push({ id: uid('m_'), role: 'bot', text: t.settings.welcome, at: now });
    db.conversations.push(c);
    save();
    return json(res, 200, { conversation: convForVisitor(c), token: c.visitorToken });
  }

  // conversation view + SSE
  const convMatch = p.match(/^\/api\/conversations\/([^/]+)$/);
  if (convMatch && method === 'GET') {
    const c = getConv(convMatch[1]);
    if (!c) return json(res, 404, { error: 'not found' });
    const token = url.searchParams.get('token');
    if (!canViewConv(req, c, token)) return json(res, 401, { error: 'unauthorized' });
    const staff = staffCanViewConv(req, c);
    return json(res, 200, { conversation: staff ? convForStaff(c) : convForVisitor(c), summary: convSummary(c) });
  }

  const streamMatch = p.match(/^\/api\/conversations\/([^/]+)\/stream$/);
  if (streamMatch && method === 'GET') {
    const c = getConv(streamMatch[1]);
    if (!c) return json(res, 404, { error: 'not found' });
    const token = url.searchParams.get('token');
    if (!canViewConv(req, c, token)) return json(res, 401, { error: 'unauthorized' });
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(': connected\n\n');
    if (!streams.has(c.id)) streams.set(c.id, new Set());
    streams.get(c.id).add(res);
    const ping = setInterval(() => {
      try { res.write(': ping\n\n'); } catch { /* ignore */ }
    }, 20000);
    req.on('close', () => {
      clearInterval(ping);
      const set = streams.get(c.id);
      if (set) {
        set.delete(res);
        if (!set.size) streams.delete(c.id);
      }
    });
    return;
  }

  // upload attachment (visitor token or agent cookie of the same tenant)
  const upMatch = p.match(/^\/api\/conversations\/([^/]+)\/uploads$/);
  if (upMatch && method === 'POST') {
    const c = getConv(upMatch[1]);
    if (!c) return json(res, 404, { error: 'not found' });
    const s = sessionOf(req, 'agent');
    const token = url.searchParams.get('token') || '';
    const agentOk = roleSessionValid(s) && s.tenantId === c.tenantId;
    if (!agentOk && token !== c.visitorToken) return json(res, 401, { error: 'unauthorized' });
    if (!agentOk && ['CLOSED', 'RESOLVED'].includes(c.status)) return json(res, 409, { error: '会话已结束，请开始新会话' });
    const fileName = sanitizeFileName(url.searchParams.get('name') || 'file');
    const type = detectUpload(fileName, req.headers['content-type']);
    if (!type) return json(res, 400, { error: '不支持的文件类型' });
    let buf;
    try {
      buf = await rawBody(req, MAX_UPLOAD);
    } catch (e) {
      if (e && e.status === 413) return json(res, 413, { error: `单个文件不能超过 ${MAX_UPLOAD / 1024 / 1024}MB` }, { Connection: 'close' });
      return json(res, 400, { error: '上传中断' });
    }
    if (!buf.length) return json(res, 400, { error: '空文件' });
    if (!magicOk(buf, type.ext)) return json(res, 400, { error: '文件内容与类型不符' });
    const convUploads = db.uploads.filter((u) => u.convId === c.id);
    if (convUploads.length >= 30) return json(res, 429, { error: '该会话附件数量已达上限' });
    const usedBytes = convUploads.reduce((n, u) => n + (Number(u.size) || 0), 0);
    if (usedBytes + buf.length > 60 * 1024 * 1024) return json(res, 413, { error: '该会话附件总量已达上限' });
    const id = uid('');
    const rel = `${id}.${type.ext}`;
    fs.writeFileSync(path.join(UPLOAD_DIR, rel), buf);
    const rec = {
      id, convId: c.id, tenantId: c.tenantId, name: fileName, mime: type.mime,
      size: buf.length, kind: type.kind, ext: type.ext, at: nowIso(),
    };
    db.uploads.push(rec);
    save();
    return json(res, 200, { attachment: attachPublic(rec) });
  }

  // visitor message
  const msgMatch = p.match(/^\/api\/conversations\/([^/]+)\/messages$/);
  if (msgMatch && method === 'POST') {
    const c = getConv(msgMatch[1]);
    if (!c) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    if (b.token !== c.visitorToken) return json(res, 401, { error: 'unauthorized' });
    if (['CLOSED', 'RESOLVED'].includes(c.status)) return json(res, 409, { error: '会话已结束，请开始新会话' });
    const t = getTenant(c.tenantId);
    const text = String(b.text || '').trim().slice(0, 4000);
    const attachments = resolveAttachments(c, b.attachments);
    if (!text && !attachments.length) return json(res, 400, { error: '消息为空' });
    const msg = { id: uid('m_'), role: 'visitor', text, at: nowIso() };
    if (attachments.length) msg.attachments = attachments;
    appendMessage(c, msg);
    sseEmit(c.id, 'message', msg);

    if (c.status === 'BOT') {
      const explicit = /转人工|人工客服|真人|找人工|接人工/.test(text);
      const angry = /投诉|太差|答非所问|什么破|垃圾/.test(text);
      if (explicit) {
        const form = handoffFormOf(t);
        if (form.enabled && form.schema.fields.length) {
          return json(res, 200, { ok: true, message: msg, needHandoffForm: true, handoffForm: publicHandoffForm(t) });
        }
        routeHandoff(c, '用户主动转人工');
      } else if (angry) {
        routeHandoff(c, '用户不满');
      } else {
        runBot(c).catch((e) => console.error('bot error', e));
      }
    }
    return json(res, 200, { ok: true, message: msg });
  }

  // visitor read receipt
  const convReadMatch = p.match(/^\/api\/conversations\/([^/]+)\/read$/);
  if (convReadMatch && method === 'POST') {
    const c = getConv(convReadMatch[1]);
    if (!c) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    if (b.token !== c.visitorToken) return json(res, 401, { error: 'unauthorized' });
    const lastAgent = [...c.messages].reverse().find((m) => m.role === 'agent');
    if (!c.visitorReadAt || (lastAgent && new Date(lastAgent.at) > new Date(c.visitorReadAt))) {
      c.visitorReadAt = nowIso();
      save();
      emitRead(c);
    }
    return json(res, 200, { ok: true, readAt: c.visitorReadAt || null });
  }

  // visitor handoff
  const handoffMatch = p.match(/^\/api\/conversations\/([^/]+)\/handoff$/);
  if (handoffMatch && method === 'POST') {
    const c = getConv(handoffMatch[1]);
    if (!c) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    if (b.token !== c.visitorToken) return json(res, 401, { error: 'unauthorized' });
    if (['CLOSED', 'RESOLVED'].includes(c.status)) return json(res, 409, { error: '会话已结束' });
    const changed = c.status === 'BOT';
    if (changed) {
      const t = getTenant(c.tenantId);
      const form = handoffFormOf(t);
      if (form.enabled && form.schema.fields.length) {
        const disp = dispatchFieldOf(form.schema);
        let data = (b.formData && typeof b.formData === 'object') ? b.formData : null;
        if (!data && b.domainId && disp) data = { [disp.name]: b.domainId };
        if (!data) return json(res, 428, { error: '请先填写转人工表单', needForm: true, handoffForm: publicHandoffForm(t) });
        const v = validateHandoffForm(t, data);
        if (v.errors.length) {
          return json(res, 422, { error: v.errors[0].message || '表单填写不完整', fields: v.errors, needForm: true, handoffForm: publicHandoffForm(t) });
        }
        routeHandoff(c, '用户点击转人工', { form: v });
      } else {
        routeHandoff(c, '用户点击转人工');
      }
    }
    return json(res, 200, { ok: true, changed, conversation: convForVisitor(c) });
  }

  const vCloseMatch = p.match(/^\/api\/conversations\/([^/]+)\/close$/);
  if (vCloseMatch && method === 'POST') {
    const c = getConv(vCloseMatch[1]);
    if (!c) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    if (b.token !== c.visitorToken) return json(res, 401, { error: 'unauthorized' });
    if (c.status === 'CLOSED') return json(res, 200, { ok: true, alreadyClosed: true, conversation: convForVisitor(c) });
    if (botRunning.has(c.id)) botCancel.add(c.id);
    finishSuspend(c);
    c.status = 'CLOSED';
    c.closeReason = 'visitor';
    c.closedAt = nowIso();
    const sys = { id: uid('m_'), role: 'system', text: '访客结束了会话。', at: nowIso() };
    appendMessage(c, sys);
    sseEmit(c.id, 'message', sys);
    notifyState(c);
    return json(res, 200, { ok: true, conversation: convForVisitor(c) });
  }

  // 评价：服务 / 产品 / 文档三项独立，兼容旧的单 score 提交
  const csatMatch = p.match(/^\/api\/conversations\/([^/]+)\/csat$/);
  if (csatMatch && method === 'POST') {
    const c = getConv(csatMatch[1]);
    if (!c) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    if (b.token !== c.visitorToken) return json(res, 401, { error: 'unauthorized' });
    if (!['CLOSED', 'RESOLVED'].includes(c.status)) return json(res, 400, { error: '会话尚未结束' });
    if (c.ratings) return json(res, 409, { error: '已提交过评价，不能重复修改' });
    if (c.csat) return json(res, 409, { error: '已提交过评价，不能重复修改' });
    const cfg = ratingConfigOf(getTenant(c.tenantId));
    const input = (b.ratings && typeof b.ratings === 'object') ? b.ratings : { service: b.score };
    const result = {};
    for (const key of ['service', 'product', 'document']) {
      if (input[key] === undefined || input[key] === null || input[key] === '') continue;
      const n = Number(input[key]);
      if (!Number.isInteger(n) || n < 1 || n > cfg.mode) {
        return json(res, 422, { error: `${key} 评分需为 1-${cfg.mode} 的整数` });
      }
      result[key] = n;
    }
    if (!Object.keys(result).length) return json(res, 422, { error: '请至少提交一项评分' });
    const submitted = Object.keys(result);
    if (cfg.serviceEnabled && !result.service) return json(res, 422, { error: '请提交服务评价' });
    if (cfg.productEnabled && !result.product) return json(res, 422, { error: '请提交产品易用度评价' });
    if (cfg.documentEnabled && !result.document) return json(res, 422, { error: '请提交文档评价' });
    const badTags = {};
    for (const key of submitted) {
      const list = Array.isArray(input.badTags && input.badTags[key])
        ? input.badTags[key].map(String).slice(0, 5) : [];
      if (result[key] <= cfg.badThreshold && list.length) badTags[key] = list;
    }
    const at = nowIso();
    const ratings = {
      mode: cfg.mode,
      ...result,
      resolved: b.resolved !== undefined ? !!b.resolved : true,
      badTags,
      comment: String(b.comment || '').slice(0, 300),
      at,
    };
    c.ratings = ratings;
    const legacy = result.service || result.product || result.document;
    c.csat = { score: legacy, comment: ratings.comment, at };
    save();
    notifyState(c);
    return json(res, 200, { ok: true, ratings });
  }

  // agent
  if (p === '/api/agent/enter' && method === 'POST') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    if (s.tenantId) return json(res, 403, { error: '仅平台管理员可跨租户巡视工作台' });
    const b = await body(req);
    const t = getTenant(String(b.tenantId || ''));
    if (!t) return json(res, 400, { error: '请选择有效租户' });
    // 按租户签发一份巡视客服会话：工作台接口全部照旧走 agent 判权，租户隔离不变
    setLogin(res, { role: 'agent', tenantId: t.id, agentId: PLATFORM_AGENT_ID, viaPlatform: true, pv: credentialVersion(db.settings.adminPin) });
    return json(res, 200, { ok: true, tenantId: t.id, tenantName: t.name });
  }

  if (p === '/api/agent/enter-admin' && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const a = getAgent(s.tenantId, s.agentId);
    if (!a || a.role !== 'tenantAdmin') return json(res, 403, { error: '仅租户管理员可进入后台' });
    setLogin(res, { role: 'admin', scope: 'tenant', tenantId: s.tenantId, agentId: a.id, pv: credentialVersion(a.pin) });
    return json(res, 200, { ok: true, tenantId: s.tenantId });
  }

  if (p === '/api/agent/me' && method === 'GET') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const a = staffOf(s.tenantId, s.agentId);
    const t = getTenant(s.tenantId);
    if (!a) return json(res, 404, { error: 'agent not found' });
    return json(res, 200, {
      agent: agentPublic(a),
      profile: profileOf(a),
      tenant: publicTenant(t),
      duty: dutyInfo(s.tenantId),
      workbench: workbenchConfigOf(t),
      labels: workbenchUiOf(t).labels,
      rating: ratingConfigOf(t),
      agents: (t.agents || []).map(agentPublic),
      // 巡视身份需要租户切换框；真实客服看不到（本租户即全部范围）
      viaPlatform: !!s.viaPlatform,
      tenants: s.viaPlatform ? db.tenants.map((x) => ({ id: x.id, name: x.name })) : [],
    });
  }

  if (p === '/api/agent/profile' && method === 'GET') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const a = staffOf(s.tenantId, s.agentId);
    if (!a) return json(res, 404, { error: 'agent not found' });
    return json(res, 200, { profile: profileOf(a), agent: agentPublic(a), tenant: publicTenant(getTenant(s.tenantId)), viaPlatform: !!s.viaPlatform });
  }

  if (p === '/api/agent/profile' && method === 'PUT') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    if (s.viaPlatform) return json(res, 403, { error: '巡视身份没有个人设置' });
    const b = await body(req);
    const a = getAgent(s.tenantId, s.agentId);
    if (!a) return json(res, 404, { error: 'agent not found' });
    const base = profileOf(a);
    const nickname = String(b.nickname !== undefined ? b.nickname : base.nickname).trim().slice(0, 20);
    if (nickname.length < 2) return json(res, 400, { error: '昵称至少 2 个字符' });
    const phone = String(b.phone !== undefined ? b.phone : base.phone).trim().slice(0, 24);
    if (phone && !/^[0-9+\-\s]{6,24}$/.test(phone)) return json(res, 400, { error: '手机号格式不正确' });
    const color = String(b.avatarColor !== undefined ? b.avatarColor : base.avatarColor);
    if (!/^#[0-9a-f]{6}$/i.test(color)) return json(res, 400, { error: '头像颜色格式不正确' });
    const profile = {
      nickname,
      phone,
      avatarColor: color,
      sound: b.sound !== undefined ? !!b.sound : base.sound,
      flash: b.flash !== undefined ? !!b.flash : base.flash,
      browserNotify: b.browserNotify !== undefined ? !!b.browserNotify : base.browserNotify,
      updatedAt: nowIso(),
    };
    a.profile = profile;
    a.avatarColor = color;
    save();
    return json(res, 200, { ok: true, profile: profileOf(a), agent: agentPublic(a) });
  }

  if (p === '/api/agent/status' && method === 'PUT') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    if (s.viaPlatform) return json(res, 403, { error: '巡视身份不参与排班在线状态' });
    const b = await body(req);
    const a = getAgent(s.tenantId, s.agentId);
    if (!a) return json(res, 404, { error: 'agent not found' });
    a.online = !!b.online;
    a.supportStatus = a.online ? 'online' : 'offline';
    save();
    return json(res, 200, { ok: true, agent: agentPublic(a) });
  }

  if (p === '/api/agent/conversations' && method === 'GET') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const filter = url.searchParams.get('status') || 'open';
    const scope = url.searchParams.get('assignment') || 'all';
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const sort = url.searchParams.get('sort') || 'default';
    const from = url.searchParams.get('from') || '';
    const to = url.searchParams.get('to') || '';
    const tag = (url.searchParams.get('tag') || '').trim().toLowerCase();
    if (from && to && from > to) return json(res, 400, { error: '开始日期不能晚于结束日期' });
    let list = db.conversations.filter((c) => c.tenantId === s.tenantId);
    if (filter === 'open') list = list.filter((c) => !['CLOSED', 'RESOLVED'].includes(c.status));
    else if (filter === 'queued') list = list.filter((c) => c.status === 'QUEUED');
    else if (filter === 'assigned') list = list.filter((c) => c.status === 'ASSIGNED');
    else if (filter === 'suspended') list = list.filter((c) => c.status === 'SUSPENDED');
    else if (filter === 'pending') list = list.filter((c) => c.status === 'PENDING');
    else if (filter === 'resolved') list = list.filter((c) => c.status === 'RESOLVED');
    else if (filter === 'closed') list = list.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status));
    if (scope === 'mine') list = list.filter((c) => c.assigneeId === s.agentId);
    else if (scope === 'involved') list = list.filter((c) => (c.participantIds || []).includes(s.agentId) && c.assigneeId !== s.agentId);
    if (from) list = list.filter((c) => cnDateKey(Date.parse(c.createdAt) || 0) >= from);
    if (to) list = list.filter((c) => cnDateKey(Date.parse(c.createdAt) || 0) <= to);
    if (tag) list = list.filter((c) => (c.tags || []).some((x) => String(x).toLowerCase().includes(tag)));
    const order = { QUEUED: 0, ASSIGNED: 1, PENDING: 2, SUSPENDED: 3, RESOLVED: 4, CLOSED: 5, BOT: 6 };
    const prio = { P0: 0, P1: 1, P2: 2, P3: 3 };
    let out = list.map(convSummary);
    if (q) {
      out = out.filter((c) => [c.visitorName, c.tenantName, (c.tags || []).join(' '), c.lastMessage ? c.lastMessage.text : '']
        .some((v) => String(v || '').toLowerCase().includes(q)));
    }
    out.sort((a, b) => {
      if (sort === 'recent') return new Date(b.updatedAt) - new Date(a.updatedAt);
      if (sort === 'priority') {
        return ((prio[a.priority] ?? 9) - (prio[b.priority] ?? 9)) || (new Date(b.updatedAt) - new Date(a.updatedAt));
      }
      if (sort === 'business') {
        return ((a.businessRank ?? 99) - (b.businessRank ?? 99))
          || ((prio[a.priority] ?? 9) - (prio[b.priority] ?? 9))
          || (new Date(b.updatedAt) - new Date(a.updatedAt));
      }
      return (order[a.status] - order[b.status]) || (new Date(b.updatedAt) - new Date(a.updatedAt));
    });
    return json(res, 200, { conversations: out });
  }

  const aConvMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)$/);
  if (aConvMatch && method === 'GET') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aConvMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    return json(res, 200, {
      conversation: convForStaff(c),
      summary: convSummary(c),
      tools: { tickets: (getTenant(c.tenantId).tickets || []).slice(0, 8), releases: (getTenant(c.tenantId).releases || []).slice(0, 8) },
    });
  }

  const aReadMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)\/read$/);
  if (aReadMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aReadMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    const lastVisitor = [...c.messages].reverse().find((m) => m.role === 'visitor');
    if (!c.agentReadAt || (lastVisitor && new Date(lastVisitor.at) > new Date(c.agentReadAt))) {
      c.agentReadAt = nowIso();
      save();
      emitRead(c);
    }
    return json(res, 200, { ok: true, readAt: c.agentReadAt || null });
  }

  const aReplyMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)\/reply$/);
  if (aReplyMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aReplyMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    const text = String(b.text || '').trim().slice(0, 4000);
    const attachments = resolveAttachments(c, b.attachments);
    if (!text && !attachments.length) return json(res, 400, { error: '消息为空' });
    const a = staffOf(c.tenantId, s.agentId);
    if (!a) return json(res, 404, { error: 'agent not found' });
    if (['SUSPENDED', 'PENDING'].includes(c.status)) {
      return json(res, 409, { error: c.status === 'SUSPENDED' ? '会话已挂起，请先恢复处理' : '会话待访客确认，暂不能回复' });
    }
    addParticipant(c, a.id);
    if (c.status === 'CLOSED' || c.status === 'RESOLVED') {
      c.status = 'ASSIGNED';
      c.assigneeId = a.id;
      c.closedAt = null;
      c.resolvedAt = null;
      c.closeReason = '';
      const sys = { id: uid('m_'), role: 'system', text: `会话已由 ${a.name} 重新打开。`, at: nowIso() };
      appendMessage(c, sys);
      sseEmit(c.id, 'message', sys);
    }
    if (c.status === 'ASSIGNED' && c.assigneeId && c.assigneeId !== a.id) {
      c.assigneeId = a.id;
      const take = { id: uid('m_'), role: 'system', text: `${a.name} 已接管会话。`, at: nowIso() };
      appendMessage(c, take);
      sseEmit(c.id, 'message', take);
      notifyState(c);
    }
    if (c.status === 'QUEUED' || c.status === 'BOT') {
      if (c.status === 'BOT' && botRunning.has(c.id)) botCancel.add(c.id);
      if (!c.handoffAt) c.handoffAt = nowIso();
      c.status = 'ASSIGNED';
      c.assigneeId = a.id;
      const sys = { id: uid('m_'), role: 'system', text: `${a.name} 已接入会话。`, at: nowIso() };
      appendMessage(c, sys);
      sseEmit(c.id, 'message', sys);
      notifyState(c);
    }
    const msg = { id: uid('m_'), role: 'agent', text, at: nowIso(), agentName: a.name };
    if (attachments.length) msg.attachments = attachments;
    appendMessage(c, msg);
    sseEmit(c.id, 'message', msg);
    return json(res, 200, { ok: true, message: msg });
  }

  const aClaimMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)\/claim$/);
  if (aClaimMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aClaimMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    const a = staffOf(c.tenantId, s.agentId);
    if (!a) return json(res, 404, { error: 'agent not found' });
    if (c.status === 'ASSIGNED' && c.assigneeId === a.id) return json(res, 200, { ok: true });
    if (c.status === 'ASSIGNED' && c.assigneeId) return json(res, 409, { error: '会话已被其他客服接入' });
    if (['SUSPENDED', 'PENDING'].includes(c.status)) {
      return json(res, 409, { error: c.status === 'SUSPENDED' ? '会话已挂起，请先恢复处理' : '会话待访客确认，不能接入' });
    }
    if (['CLOSED', 'RESOLVED'].includes(c.status)) {
      return json(res, 409, { error: '会话已结束，请在会话详情中重新开启' });
    }
    addParticipant(c, a.id);
    if (c.status === 'BOT' && botRunning.has(c.id)) botCancel.add(c.id);
    if (!c.handoffAt) c.handoffAt = nowIso();
    c.status = 'ASSIGNED';
    c.assigneeId = a.id;
    c.closedAt = null;
    const sys = { id: uid('m_'), role: 'system', text: `${a.name} 已接入会话。`, at: nowIso() };
    appendMessage(c, sys);
    sseEmit(c.id, 'message', sys);
    notifyState(c);
    return json(res, 200, { ok: true });
  }

  const aTransferMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)\/transfer$/);
  if (aTransferMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aTransferMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    const target = getAgent(c.tenantId, b.agentId);
    if (!target) return json(res, 404, { error: '目标客服不存在' });
    if (['CLOSED', 'RESOLVED', 'SUSPENDED', 'PENDING'].includes(c.status)) {
      return json(res, 409, { error: '当前状态不能转交，请先恢复或重新开启会话' });
    }
    if (c.status === 'BOT' && botRunning.has(c.id)) botCancel.add(c.id);
    if (!c.handoffAt) c.handoffAt = nowIso();
    const fromId = c.assigneeId || s.agentId;
    addParticipant(c, s.agentId);
    addParticipant(c, target.id);
    c.transferHistory = (c.transferHistory || []).concat([{ from: fromId, to: target.id, by: s.agentId, at: nowIso() }]).slice(-30);
    c.assigneeId = target.id;
    c.status = 'ASSIGNED';
    c.closedAt = null;
    c.resolvedAt = null;
    c.closeReason = '';
    const sys = { id: uid('m_'), role: 'system', text: `会话已由 ${staffOf(c.tenantId, s.agentId)?.name || '客服'} 转交给 ${target.name}（${target.team}）。`, at: nowIso() };
    appendMessage(c, sys);
    sseEmit(c.id, 'message', sys);
    notifyState(c);
    return json(res, 200, { ok: true });
  }

  const aSupportMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)\/support$/);
  if (aSupportMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aSupportMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    const ids = Array.isArray(b.agentIds) ? b.agentIds.map(String) : [];
    const targets = ids.map((id) => getAgent(c.tenantId, id)).filter(Boolean);
    if (!targets.length) return json(res, 422, { error: '请选择至少一名支援客服' });
    for (const a of targets) addParticipant(c, a.id);
    addParticipant(c, s.agentId);
    const names = targets.map((a) => a.name).join('、');
    const sys = { id: uid('m_'), role: 'system', text: `已呼叫支援：${names}。`, at: nowIso() };
    appendMessage(c, sys);
    sseEmit(c.id, 'message', sys);
    notifyState(c);
    return json(res, 200, { ok: true, supporters: targets.map(agentPublic) });
  }

  const aStateMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)\/state$/);
  if (aStateMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aStateMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    const action = String(b.action || '');
    const a = staffOf(c.tenantId, s.agentId);
    if (!a) return json(res, 404, { error: 'agent not found' });
    const wb = workbenchConfigOf(getTenant(c.tenantId));
    const message = (text) => {
      const sys = { id: uid('m_'), role: 'system', text, at: nowIso() };
      appendMessage(c, sys);
      sseEmit(c.id, 'message', sys);
    };
    const assign = () => {
      if (!c.assigneeId) c.assigneeId = a.id;
      addParticipant(c, a.id);
    };
    if (action === 'suspend') {
      if (c.status !== 'ASSIGNED') return json(res, 409, { error: '只有进行中的会话可以挂起' });
      assign();
      c.status = 'SUSPENDED';
      c.suspendStartedAt = c.suspendStartedAt || nowIso();
      message(`客服 ${a.name} 已将会话挂起。`);
    } else if (action === 'resume') {
      if (c.status !== 'SUSPENDED') return json(res, 409, { error: '只有已挂起的会话可以恢复' });
      assign();
      finishSuspend(c);
      c.status = 'ASSIGNED';
      message(`客服 ${a.name} 已恢复处理。`);
    } else if (action === 'resolve') {
      if (!['ASSIGNED', 'SUSPENDED', 'PENDING'].includes(c.status)) return json(res, 409, { error: '当前状态不能标记解决' });
      assign();
      if (c.status === 'PENDING') {
        message(`客服 ${a.name} 再次提醒访客确认问题是否解决。`);
      } else {
        finishSuspend(c);
        c.closeReason = 'resolved';
        if (wb.requireConfirm) {
          c.status = 'PENDING';
          message(`客服 ${a.name} 已提交解决，等待访客确认。`);
        } else {
          c.status = 'RESOLVED';
          c.closedAt = nowIso();
          c.resolvedAt = c.closedAt;
          message(`客服 ${a.name} 已标记问题解决。`);
        }
      }
    } else if (action === 'confirm') {
      if (c.status !== 'PENDING') return json(res, 409, { error: '只有待确认的会话可以确认' });
      c.status = 'RESOLVED';
      c.closedAt = nowIso();
      c.resolvedAt = c.closedAt;
      message('访客已确认问题解决。');
    } else if (action === 'invalid') {
      if (!wb.invalidEnabled) return json(res, 422, { error: '当前租户未启用无效按钮' });
      if (!['ASSIGNED', 'SUSPENDED', 'PENDING'].includes(c.status)) return json(res, 409, { error: '当前状态不能标记无效' });
      assign();
      finishSuspend(c);
      c.status = 'CLOSED';
      c.closeReason = 'invalid';
      c.closedAt = nowIso();
      message(`客服 ${a.name} 已将会话标记为无效并关闭。`);
    } else if (action === 'reopen') {
      if (!wb.reopenEnabled) return json(res, 422, { error: '当前租户未启用重新开启' });
      if (!['RESOLVED', 'CLOSED', 'PENDING'].includes(c.status)) return json(res, 409, { error: '只有已解决、已关闭或待确认的会话可以重新开启' });
      c.status = 'ASSIGNED';
      c.assigneeId = a.id;
      c.closedAt = null;
      c.resolvedAt = null;
      c.closeReason = '';
      addParticipant(c, a.id);
      message(`客服 ${a.name} 已重新开启会话。`);
    } else {
      return json(res, 400, { error: '未知操作' });
    }
    save();
    notifyState(c);
    return json(res, 200, { ok: true, status: c.status, closeReason: c.closeReason || '', resolvedAt: c.resolvedAt || null, closedAt: c.closedAt || null });
  }

  const aCloseMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)\/close$/);
  if (aCloseMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aCloseMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    const a = staffOf(c.tenantId, s.agentId);
    if (!a) return json(res, 404, { error: 'agent not found' });
    if (c.status === 'CLOSED') return json(res, 200, { ok: true, alreadyClosed: true });
    addParticipant(c, a.id);
    if (botRunning.has(c.id)) botCancel.add(c.id);
    finishSuspend(c);
    c.status = 'CLOSED';
    c.closeReason = 'manual';
    c.closedAt = nowIso();
    if (b.note) c.tags = [...new Set([...(c.tags || []), '结案备注:' + String(b.note).slice(0, 60)])];
    const sys = { id: uid('m_'), role: 'system', text: `客服 ${a.name} 已结束会话，感谢反馈。`, at: nowIso() };
    appendMessage(c, sys);
    sseEmit(c.id, 'message', sys);
    notifyState(c);
    return json(res, 200, { ok: true });
  }

  const aTagsMatch = p.match(/^\/api\/agent\/conversations\/([^/]+)\/tags$/);
  if (aTagsMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const c = getConv(aTagsMatch[1]);
    if (!c || c.tenantId !== s.tenantId) return json(res, 404, { error: 'not found' });
    const b = await body(req);
    c.tags = Array.isArray(b.tags) ? b.tags.map(String).slice(0, 10) : [];
    if (b.priority && ['P0', 'P1', 'P2', 'P3'].includes(b.priority)) c.priority = b.priority;
    const t = getTenant(s.tenantId);
    if (b.fields && typeof b.fields === 'object') {
      const cfg = workbenchUiOf(t).labels.filter((l) => l.status);
      const picked = [];
      for (const f of cfg) {
        const raw = typeof b.fields[f.id] === 'string' ? b.fields[f.id].trim().slice(0, 100) : '';
        if (!raw) {
          if (f.required) return json(res, 400, { error: `请填写${f.name}` });
          continue;
        }
        if (f.type === 'select' && f.options.length && !f.options.includes(raw)) {
          return json(res, 400, { error: `${f.name}的取值不在选项内` });
        }
        picked.push({ id: f.id, name: f.name, value: raw });
      }
      c.meta = c.meta || {};
      c.meta.fields = picked;
    }
    save();
    return json(res, 200, { ok: true, tags: c.tags, priority: c.priority, fields: (c.meta && c.meta.fields) || [] });
  }

  if (p === '/api/agent/incidents' && method === 'GET') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const status = url.searchParams.get('status') || 'all';
    const level = url.searchParams.get('level') || 'all';
    const from = url.searchParams.get('from') || '';
    const to = url.searchParams.get('to') || '';
    if (from && to && from > to) return json(res, 400, { error: '开始日期不能晚于结束日期' });
    const q = (url.searchParams.get('q') || '').trim().toLowerCase();
    const tenant = getTenant(s.tenantId);
    let list = (db.incidents || []).filter((x) => x.tenantId === s.tenantId);
    if (['处理中', '观察中', '已恢复', '已关闭'].includes(status)) list = list.filter((x) => x.status === status);
    if (['P1', 'P2', 'P3', 'P4'].includes(level)) list = list.filter((x) => x.level === level);
    if (from) list = list.filter((x) => cnDateKey(Date.parse(x.createdAt) || 0) >= from);
    if (to) list = list.filter((x) => cnDateKey(Date.parse(x.createdAt) || 0) <= to);
    if (q) {
      list = list.filter((x) => [x.title, x.description, x.responder, x.ticketKey, x.category]
        .some((v) => String(v || '').toLowerCase().includes(q)));
    }
    list = list.slice().sort((a, b) => (Date.parse(b.updatedAt) || 0) - (Date.parse(a.updatedAt) || 0));
    const counts = { total: 0, 处理中: 0, 观察中: 0, 已恢复: 0, 已关闭: 0 };
    for (const x of (db.incidents || []).filter((i) => i.tenantId === s.tenantId)) {
      counts.total++;
      if (counts[x.status] !== undefined) counts[x.status]++;
    }
    return json(res, 200, { incidents: list.map((x) => incidentPublic(x, tenant)), counts, filtered: list.length });
  }

  if (p === '/api/agent/incidents' && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const b = await body(req);
    const v = normalizeIncidentBody(b, getTenant(s.tenantId));
    if (!v.title) return json(res, 422, { error: '请填写事件标题' });
    if (!v.description) return json(res, 422, { error: '请填写问题描述' });
    const a = staffOf(s.tenantId, s.agentId);
    const now = nowIso();
    const incident = {
      id: uid('inc_'),
      tenantId: s.tenantId,
      ...v,
      reporter: b.reporter ? String(b.reporter).slice(0, 30) : (a ? a.name : '客服'),
      createdAt: now,
      updatedAt: now,
      roomName: '',
      roomUrl: '',
      roomCreatedAt: null,
    };
    db.incidents.push(incident);
    save();
    return json(res, 200, { ok: true, incident: incidentPublic(incident, getTenant(s.tenantId)) });
  }

  const incMatch = p.match(/^\/api\/agent\/incidents\/([^/]+)$/);
  if (incMatch && method === 'GET') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const x = (db.incidents || []).find((i) => i.id === incMatch[1] && i.tenantId === s.tenantId);
    if (!x) return json(res, 404, { error: '事件不存在' });
    return json(res, 200, { incident: incidentPublic(x, getTenant(s.tenantId)) });
  }
  if (incMatch && method === 'PUT') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const x = (db.incidents || []).find((i) => i.id === incMatch[1] && i.tenantId === s.tenantId);
    if (!x) return json(res, 404, { error: '事件不存在' });
    const b = await body(req);
    const v = normalizeIncidentBody(b, getTenant(s.tenantId), x);
    if (!v.title) return json(res, 422, { error: '请填写事件标题' });
    if (!v.description) return json(res, 422, { error: '请填写问题描述' });
    Object.assign(x, v, { updatedAt: nowIso() });
    save();
    return json(res, 200, { ok: true, incident: incidentPublic(x, getTenant(s.tenantId)) });
  }

  const incGroupMatch = p.match(/^\/api\/agent\/incidents\/([^/]+)\/group$/);
  if (incGroupMatch && method === 'POST') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const x = (db.incidents || []).find((i) => i.id === incGroupMatch[1] && i.tenantId === s.tenantId);
    if (!x) return json(res, 404, { error: '事件不存在' });
    const tenant = getTenant(s.tenantId);
    const roomName = `[Incident] ${x.title}`.slice(0, 80);
    x.roomName = roomName;
    x.roomUrl = `https://mock-room.invalid/incident/${x.id}`;
    x.roomCreatedAt = nowIso();
    x.updatedAt = nowIso();
    save();
    return json(res, 200, {
      ok: true,
      mock: true,
      room: { name: roomName, url: x.roomUrl, tenant: tenant ? tenant.name : s.tenantId, createdAt: x.roomCreatedAt },
      incident: incidentPublic(x, tenant),
    });
  }

  if (p === '/api/agent/lookup' && method === 'GET') {
    const s = requireRole(req, res, 'agent');
    if (!s) return;
    const q = url.searchParams.get('q') || '';
    const t = getTenant(s.tenantId);
    const tickets = ticketSearch(t, q).map(ticketItem);
    const releases = releaseSearch(t, q).map(releaseItem);
    const docs = docSearch(t, q).map(docItem);
    return json(res, 200, { tickets, releases, docs });
  }

  // admin
  if (p === '/api/admin/tenants' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const list = db.tenants.filter((t) => !s.tenantId || t.id === s.tenantId);
    return json(res, 200, {
      scope: s.tenantId ? 'tenant' : 'platform',
      tenantId: s.tenantId || null,
      tenants: list.map((t) => ({
        id: t.id,
        name: t.name,
        brand: t.brand,
        agents: (t.agents || []).length,
        docs: (t.docs || []).length,
        conversations: db.conversations.filter((c) => c.tenantId === t.id).length,
      })),
    });
  }

  if (p === '/api/admin/overview' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const tenantId = url.searchParams.get('tenant') || 'all';
    const convs = db.conversations.filter((c) => (tenantId === 'all' || c.tenantId === tenantId));
    const todayKey = cnDateKey(Date.now());
    const today = convs.filter((c) => cnDateKey(new Date(c.createdAt).getTime()) === todayKey);
    const closed = convs.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status));
    const handed = convs.filter((c) => c.handoffAt);
    const open = convs.filter((c) => !['CLOSED', 'RESOLVED'].includes(c.status));
    const csat5Of = (c) => {
      const r = ratingsOf(c);
      const raw = r && Number(r.service);
      if (!Number.isFinite(raw)) return NaN;
      const mode = Number(r.mode) || ratingConfigOf(getTenant(c.tenantId)).mode || 5;
      return (raw / mode) * 5;
    };
    const csats = convs.map(csat5Of).filter((n) => Number.isFinite(n));
    const avgCsat = csats.length ? (csats.reduce((a, b) => a + b, 0) / csats.length) : 0;

    const firstResp = [];
    for (const c of convs) {
      const firstVisitor = c.messages.find((m) => m.role === 'visitor');
      const firstReply = c.messages.find((m) => (m.role === 'bot' || m.role === 'agent') && (!firstVisitor || new Date(m.at) >= new Date(firstVisitor.at)));
      if (firstVisitor && firstReply) {
        const sec = (new Date(firstReply.at) - new Date(firstVisitor.at)) / 1000;
        if (sec >= 0 && sec < 3600) firstResp.push(sec);
      }
    }
    const avgFirstSec = firstResp.length ? Math.round(firstResp.reduce((a, b) => a + b, 0) / firstResp.length) : 0;

    const series = [];
    for (let i = 6; i >= 0; i--) {
      const key = cnDateKey(Date.now() - i * DAY);
      const dayConvs = convs.filter((c) => cnDateKey(new Date(c.createdAt).getTime()) === key);
      series.push({
        key,
        label: key.slice(5),
        count: dayConvs.length,
        handoff: dayConvs.filter((c) => c.handoffAt).length,
      });
    }

    const agentList = db.tenants
      .filter((t) => (tenantId === 'all' || t.id === tenantId))
      .flatMap((t) => (t.agents || []).map((a) => {
        const own = convs.filter((c) => c.tenantId === t.id && c.assigneeId === a.id);
        return {
          tenantId: t.id,
          tenantName: t.name,
          agent: agentPublic(a),
          open: own.filter((c) => ['ASSIGNED', 'SUSPENDED', 'PENDING'].includes(c.status)).length,
          closed: own.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status)).length,
        };
      }));

    const recent = convs
      .slice()
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
      .slice(0, 10)
      .map(convSummary);

    return json(res, 200, {
      tenantId,
      metrics: {
        total: convs.length,
        today: today.length,
        open: open.length,
        closed: closed.length,
        handoff: handed.length,
        handoffRate: convs.length ? Math.round((handed.length / convs.length) * 100) : 0,
        resolutionRate: convs.length ? Math.round((closed.length / convs.length) * 100) : 0,
        avgFirstResponseSec: avgFirstSec,
        avgCsat: Math.round(avgCsat * 10) / 10,
        csatCount: csats.length,
      },
      series,
      agents: agentList,
      recent,
    });
  }

  if (p === '/api/admin/conversations' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const tenantId = url.searchParams.get('tenant') || 'all';
    const list = db.conversations
      .filter((c) => tenantId === 'all' || c.tenantId === tenantId)
      .slice()
      .sort((a, b) => new Date(b.updatedAt) - new Date(a.updatedAt))
      .map(convSummary);
    return json(res, 200, { conversations: list });
  }

  if (p === '/api/admin/duty' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const tenantId = url.searchParams.get('tenant');
    const t = getTenant(tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, {
      rules: (t.dutyRules || []).slice().sort((a, b) => a.weekday - b.weekday || hmToMin(a.start) - hmToMin(b.start)),
      monthly: (t.dutyMonthly || []).slice().sort((a, b) => a.month - b.month),
      fixed: t.dutyFixed || { agentIds: [] },
      handoffForm: handoffFormOf(t),
      overrides: (t.overrides || []).slice().sort((a, b) => a.date.localeCompare(b.date)),
      agents: (t.agents || []).map(agentPublic),
      current: dutyInfo(t.id),
    });
  }

  if (p === '/api/admin/duty/rule' && method === 'POST') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const weekday = Number(b.weekday);
    if (!(weekday >= 0 && weekday <= 6) || !validWindow(b.start, b.end)) return json(res, 400, { error: '参数不完整或时间格式不正确' });
    if (String(b.start) >= String(b.end)) return json(res, 400, { error: '开始时间需早于结束时间' });
    const rule = {
      id: uid('dr_'),
      tenantId: t.id,
      weekday,
      start: String(b.start).slice(0, 5),
      end: String(b.end).slice(0, 5),
      agentIds: Array.isArray(b.agentIds) ? b.agentIds.filter((id) => getAgent(t.id, id)) : [],
    };
    t.dutyRules.push(rule);
    save();
    return json(res, 200, { ok: true, rule });
  }

  const drDelMatch = p.match(/^\/api\/admin\/duty\/rule\/([^/]+)$/);
  if (drDelMatch && method === 'DELETE') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req).catch(() => ({}));
    const t = getTenant(b.tenantId || url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    const before = t.dutyRules.length;
    t.dutyRules = t.dutyRules.filter((r) => r.id !== drDelMatch[1]);
    if (t.dutyRules.length === before) return json(res, 404, { error: '规则不存在' });
    save();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/admin/duty/override' && method === 'POST') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    if (!b.date || !validWindow(b.start, b.end)) return json(res, 400, { error: '参数不完整或时间格式不正确' });
    if (!validDate(b.date) || String(b.start) >= String(b.end)) return json(res, 400, { error: '日期或时间范围不正确' });
    const ov = {
      id: uid('do_'),
      tenantId: t.id,
      date: String(b.date).slice(0, 10),
      start: String(b.start).slice(0, 5),
      end: String(b.end).slice(0, 5),
      agentIds: Array.isArray(b.agentIds) ? b.agentIds.filter((id) => getAgent(t.id, id)) : [],
      note: String(b.note || '').slice(0, 100),
    };
    t.overrides.push(ov);
    save();
    return json(res, 200, { ok: true, override: ov });
  }

  const ovDelMatch = p.match(/^\/api\/admin\/duty\/override\/([^/]+)$/);
  if (ovDelMatch && method === 'DELETE') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req).catch(() => ({}));
    const t = getTenant(b.tenantId || url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    const before = t.overrides.length;
    t.overrides = t.overrides.filter((o) => o.id !== ovDelMatch[1]);
    if (t.overrides.length === before) return json(res, 404, { error: 'override 不存在' });
    save();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/admin/duty/monthly' && method === 'POST') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const month = Number(b.month);
    if (!(month >= 1 && month <= 12)) return json(res, 400, { error: '月份不正确' });
    const agentIds = Array.isArray(b.agentIds) ? b.agentIds.filter((id) => getAgent(t.id, id)) : [];
    let entry = (t.dutyMonthly || []).find((m) => m.month === month);
    if (!entry) {
      entry = { id: uid('dm_'), tenantId: t.id, month, agentIds };
      t.dutyMonthly.push(entry);
    } else {
      entry.agentIds = agentIds;
    }
    save();
    return json(res, 200, { ok: true, monthly: entry });
  }

  const dmDelMatch = p.match(/^\/api\/admin\/duty\/monthly\/([^/]+)$/);
  if (dmDelMatch && method === 'DELETE') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req).catch(() => ({}));
    const t = getTenant(b.tenantId || url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    const before = t.dutyMonthly.length;
    t.dutyMonthly = t.dutyMonthly.filter((m) => m.id !== dmDelMatch[1]);
    if (t.dutyMonthly.length === before) return json(res, 404, { error: '按月配置不存在' });
    save();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/admin/duty/fixed' && method === 'PUT') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const agentIds = Array.isArray(b.agentIds) ? b.agentIds.filter((id) => getAgent(t.id, id)) : [];
    t.dutyFixed = { agentIds };
    save();
    return json(res, 200, { ok: true, fixed: t.dutyFixed });
  }

  if (p === '/api/admin/duty/module' && method === 'POST') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const label = String(b.label || '').trim().slice(0, 30);
    const agentId = String(b.agentId || '');
    if (!label || !getAgent(t.id, agentId)) return json(res, 400, { error: '模块名和负责人必填' });
    const form = handoffFormOf(t);
    if (form.domains.some((d) => d.label === label)) return json(res, 409, { error: '模块名已存在' });
    const schema = JSON.parse(JSON.stringify(form.schema));
    let field = dispatchFieldOf(schema);
    if (!field) {
      field = { name: 'module', label: '问题所属模块', type: 'select', required: true, placeholder: '请选择模块', options: [] };
      schema.fields.unshift(field);
    }
    schema.dispatchField = field.name;
    const value = uid('opt_');
    field.options = field.options || [];
    field.options.push({ label, value, agentId });
    t.settings.handoffForm = { enabled: form.enabled, schema };
    const domain = { id: value, label, agentId };
    save();
    return json(res, 200, { ok: true, domain });
  }

  const dmModuleDelMatch = p.match(/^\/api\/admin\/duty\/module\/([^/]+)$/);
  if (dmModuleDelMatch && method === 'DELETE') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req).catch(() => ({}));
    const t = getTenant(b.tenantId || url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    const form = handoffFormOf(t);
    const schema = JSON.parse(JSON.stringify(form.schema));
    const field = dispatchFieldOf(schema);
    const before = field ? (field.options || []).length : 0;
    if (field) field.options = (field.options || []).filter((o) => o.value !== dmModuleDelMatch[1]);
    if (!field || field.options.length === before) return json(res, 404, { error: '模块不存在' });
    t.settings.handoffForm = { enabled: form.enabled, schema };
    save();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/admin/agents' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    // 凭证只回掩码位：hasPin 表示已设置，明文/哈希都不出接口
    return json(res, 200, { agents: (t.agents || []).map((a) => ({ ...agentPublic(a), hasPin: !!a.pin })) });
  }

  if (p === '/api/admin/agents' && method === 'POST') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const name = String(b.name || '').trim().slice(0, 30);
    const pin = String(b.pin || '').trim();
    if (!name) return json(res, 400, { error: '姓名必填' });
    if (!PIN_RULE.test(pin)) return json(res, 400, { error: 'PIN 需为 4–12 位非空白字符' });
    const a = {
      id: uid('ag_'),
      name,
      team: String(b.team || '研发支持').slice(0, 30),
      pin: makeCredential(pin),
      online: false,
      role: b.role === 'tenantAdmin' ? 'tenantAdmin' : 'agent',
      avatarColor: ['#2f6fed', '#4a86f7', '#2e9e6b', '#8b7fd6', '#c04a43', '#5b6b82'][(t.agents.length) % 6],
    };
    t.agents.push(a);
    save();
    return json(res, 200, { ok: true, agent: agentPublic(a) });
  }

  const agMatch = p.match(/^\/api\/admin\/agents\/([^/]+)$/);
  if (agMatch && method === 'PUT') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const a = getAgent(t.id, agMatch[1]);
    if (!a) return json(res, 404, { error: '客服不存在' });
    let pinChanged = false;
    if (b.pin !== undefined) {
      const pin = String(b.pin).trim();
      if (!PIN_RULE.test(pin)) return json(res, 400, { error: 'PIN 需为 4–12 位非空白字符' });
      pinChanged = !checkCredential(pin, a.pin);
    }
    if (b.name !== undefined) a.name = String(b.name).slice(0, 30);
    if (b.team !== undefined) a.team = String(b.team).slice(0, 30);
    if (pinChanged) {
      // 换凭证即换 pv：该账号已签发的客服/后台会话下一次请求就失效
      a.pin = makeCredential(String(b.pin).trim());
    }
    if (b.online !== undefined) {
      a.online = !!b.online;
      a.supportStatus = a.online ? 'online' : 'offline';
    }
    if (['online', 'break', 'offline'].includes(b.supportStatus)) {
      a.supportStatus = b.supportStatus;
      a.online = b.supportStatus === 'online';
    }
    if (b.role !== undefined) {
      const nextRole = b.role === 'tenantAdmin' ? 'tenantAdmin' : 'agent';
      const adminCount = (t.agents || []).filter((x) => x.role === 'tenantAdmin').length;
      if (a.role === 'tenantAdmin' && nextRole !== 'tenantAdmin' && adminCount <= 1) {
        return json(res, 400, { error: '每个租户至少保留一名租户管理员' });
      }
      a.role = nextRole;
    }
    save();
    return json(res, 200, { ok: true, agent: agentPublic(a), pinChanged });
  }

  if (agMatch && method === 'DELETE') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req).catch(() => ({}));
    const t = getTenant(b.tenantId || url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    const ag = getAgent(t.id, agMatch[1]);
    if (!ag) return json(res, 404, { error: '客服不存在' });
    if (ag.role === 'tenantAdmin' && (t.agents || []).filter((x) => x.role === 'tenantAdmin').length <= 1) {
      return json(res, 400, { error: '每个租户至少保留一名租户管理员' });
    }
    const busy = db.conversations.some((c) => c.assigneeId === ag.id && ['ASSIGNED', 'SUSPENDED', 'PENDING'].includes(c.status));
    if (busy) return json(res, 400, { error: '该客服还有进行中或待处理的会话，不能删除' });
    t.agents = t.agents.filter((x) => x.id !== ag.id);
    for (const r of t.dutyRules) r.agentIds = (r.agentIds || []).filter((id) => id !== ag.id);
    for (const o of t.overrides) o.agentIds = (o.agentIds || []).filter((id) => id !== ag.id);
    for (const m of t.dutyMonthly || []) m.agentIds = (m.agentIds || []).filter((id) => id !== ag.id);
    if (t.dutyFixed) t.dutyFixed.agentIds = (t.dutyFixed.agentIds || []).filter((id) => id !== ag.id);
    if (Array.isArray(t.roleGroups)) {
      t.roleGroups = t.roleGroups
        .map((g) => ({ ...g, agentIds: (g.agentIds || []).filter((id) => id !== ag.id) }))
        .filter((g) => g.agentIds.length);
    }
    const form = handoffFormOf(t);
    const schema = JSON.parse(JSON.stringify(form.schema));
    for (const field of schema.fields) {
      for (const o of field.options || []) if (o.agentId === ag.id) o.agentId = '';
    }
    t.settings.handoffForm = { enabled: form.enabled, schema };
    save();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/admin/docs' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, { docs: t.docs || [] });
  }

  if (p === '/api/admin/docs' && method === 'POST') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const title = String(b.title || '').trim().slice(0, 60);
    const bodyText = String(b.body || '').trim().slice(0, 5000);
    if (!title || !bodyText) return json(res, 400, { error: '标题和正文必填' });
    const doc = {
      id: uid('d_'),
      title,
      keywords: String(b.keywords || '').split(/[,，\s]+/).filter(Boolean).slice(0, 12),
      body: bodyText,
    };
    t.docs.push(doc);
    save();
    return json(res, 200, { ok: true, doc });
  }

  const docMatch = p.match(/^\/api\/admin\/docs\/([^/]+)$/);
  if (docMatch && method === 'PUT') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const d = (t.docs || []).find((x) => x.id === docMatch[1]);
    if (!d) return json(res, 404, { error: '文档不存在' });
    if (b.title !== undefined) d.title = String(b.title).slice(0, 60);
    if (b.body !== undefined) d.body = String(b.body).slice(0, 5000);
    if (b.keywords !== undefined) d.keywords = String(b.keywords).split(/[,，\s]+/).filter(Boolean).slice(0, 12);
    save();
    return json(res, 200, { ok: true, doc: d });
  }

  if (docMatch && method === 'DELETE') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req).catch(() => ({}));
    const t = getTenant(b.tenantId || url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    const before = t.docs.length;
    t.docs = t.docs.filter((x) => x.id !== docMatch[1]);
    if (t.docs.length === before) return json(res, 404, { error: '文档不存在' });
    save();
    return json(res, 200, { ok: true });
  }

  if (p === '/api/admin/tickets' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, { tickets: t.tickets || [] });
  }

  if (p === '/api/admin/releases' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, { releases: t.releases || [] });
  }

  if (p === '/api/admin/dispatch' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, { dispatch: dispatchConfigOf(t), agents: (t.agents || []).map(agentPublic) });
  }

  if (p === '/api/admin/dispatch' && method === 'PUT') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const cur = dispatchConfigOf(t);
    t.settings.dispatch = {
      mode: DISPATCH_MODES.has(b.mode) ? b.mode : cur.mode,
      smart: b.smart !== undefined ? !!b.smart : cur.smart,
      avoidComplaintDays: clampInt(b.avoidComplaintDays !== undefined ? b.avoidComplaintDays : cur.avoidComplaintDays, 0, 365, cur.avoidComplaintDays),
      avoidBadReviewDays: clampInt(b.avoidBadReviewDays !== undefined ? b.avoidBadReviewDays : cur.avoidBadReviewDays, 0, 365, cur.avoidBadReviewDays),
      badReviewMaxScore: clampInt(b.badReviewMaxScore !== undefined ? b.badReviewMaxScore : cur.badReviewMaxScore, 1, 5, cur.badReviewMaxScore),
      transferSmart: b.transferSmart !== undefined ? !!b.transferSmart : cur.transferSmart,
    };
    save();
    return json(res, 200, { ok: true, dispatch: dispatchConfigOf(t) });
  }

function datahubOf(tenantId, days) {
  const t = tenantId === 'all' ? null : getTenant(tenantId);
  const all = db.conversations.filter((c) => tenantId === 'all' || c.tenantId === tenantId);
  const endKey = cnDateKey(Date.now());
  const startKey = cnDateKey(Date.now() - (days - 1) * DAY);
  const dateOf = (c) => cnDateKey(Date.parse(c.createdAt) || 0);
  const inRange = all.filter((c) => dateOf(c) >= startKey && dateOf(c) <= endKey);
  const deptList = ['支付研发部', '平台研发部', '基础架构部', '数据平台部', '质量保障部', '业务运营部'];
  const hash = (str) => [...String(str)].reduce((a, ch) => (a * 31 + ch.charCodeAt(0)) % 997, 7);
  const deptOf = (c) => deptList[hash(c.visitorName || c.id) % deptList.length];
  const channelOf = (c) => (hash(c.id) % 5 === 0 ? '群聊' : '网页');
  const tenantName = (id) => (getTenant(id) || {}).name || id;
  const firstReply = (c) => {
    if (!c.handoffAt) return null;
    const cut = Date.parse(c.handoffAt);
    const m = (c.messages || []).find((x) => x.role === 'agent' && Date.parse(x.at) >= cut);
    return m ? (Date.parse(m.at) - cut) / 1000 : null;
  };
  const resolveSec = (c) => {
    if (!c.handoffAt) return null;
    const end = c.closedAt || c.resolvedAt || (['CLOSED', 'RESOLVED'].includes(c.status) ? c.updatedAt : null);
    return end ? (Date.parse(end) - Date.parse(c.handoffAt)) / 1000 : null;
  };
  const suspendSecOf = (c) => {
    let total = Number(c.suspendSec) || 0;
    if (c.suspendStartedAt) total += Math.max(0, (Date.now() - Date.parse(c.suspendStartedAt)) / 1000);
    return Math.round(total);
  };
  const ratings = (c) => ratingsOf(c);
  const serviceScore = (c) => {
    const r = ratings(c);
    const cfg = ratingConfigOf(getTenant(c.tenantId));
    return r && Number.isFinite(Number(r.service)) ? Math.round((Number(r.service) / cfg.mode) * 100) : null;
  };
  const isComplaint = (c) => (c.tags || []).some((x) => String(x).includes('投诉'));
  const isOpinion = (c) => (c.tags || []).some((x) => String(x).includes('舆情'));
  const isBadReview = (c) => {
    const r = ratings(c);
    if (!r) return false;
    const cfg = ratingConfigOf(getTenant(c.tenantId));
    return [r.service, r.product, r.document].some((v) => Number.isFinite(Number(v)) && Number(v) <= cfg.badThreshold);
  };

  const respSecs = inRange.map(firstReply).filter((n) => Number.isFinite(n) && n >= 0);
  const resolveSecs = inRange.map(resolveSec).filter((n) => Number.isFinite(n) && n >= 0);
  const avg = (arr) => arr.length ? Math.round(arr.reduce((a, b) => a + b, 0) / arr.length) : 0;
  const rates = (arr, max) => arr.length ? Math.round((arr.filter((n) => n <= max).length / arr.length) * 100) : 0;
  const scored = inRange.map(serviceScore).filter((n) => n !== null);
  const closed = inRange.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status));
  const pageOf = (v, max) => Math.min(max, Math.max(1, Math.floor(Number(v) || 1)));

  const series = [];
  for (let i = days - 1; i >= 0; i--) {
    const key = cnDateKey(Date.now() - i * DAY);
    const day = inRange.filter((c) => dateOf(c) === key);
    const dayResp = day.map(firstReply).filter((n) => Number.isFinite(n) && n >= 0);
    series.push({
      key, label: key.slice(5), total: day.length,
      human: day.filter((c) => c.handoffAt).length,
      bot: day.filter((c) => !c.handoffAt).length,
      resolved: day.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status)).length,
      avgResp: dayResp.length ? Math.round(dayResp.reduce((a, b) => a + b, 0) / dayResp.length) : 0,
    });
  }

  const details = inRange.map((c) => {
    const agent = assigneeOf(c);
    const supporters = (c.participantIds || []).map((id) => staffOf(c.tenantId, id)?.name || id);
    const r = ratings(c);
    const firstMsg = (c.messages || []).find((m) => m.role === 'visitor');
    const agentRounds = (c.messages || []).filter((m) => m.role === 'agent').length;
    const botRounds = (c.messages || []).filter((m) => m.role === 'bot').length;
    const first = firstReply(c);
    return {
      id: c.id, tenantName: tenantName(c.tenantId), tenantId: c.tenantId,
      createdAt: c.createdAt, updatedAt: c.updatedAt, handoffAt: c.handoffAt, closedAt: c.closedAt || c.resolvedAt || null,
      owner: agent ? agent.name : '', supporters,
      description: String(firstMsg ? firstMsg.text : (c.messages || [])[0]?.text || '').slice(0, 120),
      rating: r ? (r.service || r.product || r.document || '') : '', score: serviceScore(c),
      status: c.status, channel: channelOf(c), department: deptOf(c),
      tags: c.tags || [], rounds: (c.messages || []).filter((m) => m.role === 'visitor' || m.role === 'agent').length,
      humanRounds: agentRounds, botRounds,
      responseSec: first === null ? null : Math.round(first), resolveSec: resolveSec(c) === null ? null : Math.round(resolveSec(c)),
      suspendSec: suspendSecOf(c), sourceTenant: c.tenantId === tenantId ? '本租户' : tenantName(c.tenantId),
      model: 'DeepSeek-V4.1-Flash', productScore: r && r.product ? r.product : '', resolved: c.ratings ? !!c.ratings.resolved : c.status === 'RESOLVED',
      valid: c.closeReason !== 'invalid', complaint: isComplaint(c), opinion: isOpinion(c),
      knowledgeCard: (c.messages || []).some((m) => (m.citations || []).length > 0), category: (c.tags || [])[0] || '研发咨询',
      level3: (c.tags || [])[1] || '常规', form: (c.meta && (c.meta.handoffForm || c.meta.form)) ? '已填表' : '未填表',
      firstDayResponse: first === null ? false : cnDateKey(Date.parse(c.handoffAt)) === cnDateKey(Date.parse(c.handoffAt) + first * 1000),
      firstDayClose: c.handoffAt && c.closedAt ? cnDateKey(Date.parse(c.handoffAt)) === cnDateKey(Date.parse(c.closedAt)) : false,
      secondLine: agentRounds > 6, lastTransfer: c.transferHistory && c.transferHistory.length ? c.transferHistory[c.transferHistory.length - 1].at : '',
    };
  });

  const complaints = inRange.filter(isComplaint).map((c) => ({
    id: c.id, at: c.handoffAt || c.createdAt, type: '服务投诉', note: (c.tags || []).join(' / '),
    level: c.priority || 'P2', receiver: staffOf(c.tenantId, c.assigneeId)?.name || '',
    escalateAt: c.updatedAt,
  }));
  const opinions = inRange.filter(isOpinion).map((c) => ({
    id: c.id, type: '舆情', at: c.createdAt, claimer: staffOf(c.tenantId, c.assigneeId)?.name || '',
    status: c.status, valid: c.closeReason !== 'invalid',
  }));
  const badReviews = inRange.filter(isBadReview).map((c) => ({
    id: c.id, at: c.updatedAt, service: ratings(c)?.service, product: ratings(c)?.product,
    document: ratings(c)?.document, comment: ratings(c)?.comment || '', owner: staffOf(c.tenantId, c.assigneeId)?.name || '',
  }));

  const searchRows = [];
  for (const c of inRange) {
    const msgs = c.messages || [];
    for (let i = 0; i < msgs.length; i++) {
      const m = msgs[i];
      if (m.role !== 'bot' || !(m.citations || []).length) continue;
      const q = [...msgs.slice(0, i)].reverse().find((x) => x.role === 'visitor');
      const cit = m.citations[0];
      searchRows.push({
        date: cnDateKey(Date.parse(m.at) || 0), query: String(q ? q.text : '').slice(0, 60),
        returned: String(cit.title || '').slice(0, 60), clicked: true,
        clickTitle: String(cit.title || '').slice(0, 60), clickType: '知识',
        itemId: cit.docId || '', category: '知识库', user: c.visitorName || '访客',
        channel: channelOf(c), convId: c.id, tenantName: tenantName(c.tenantId), department: deptOf(c),
      });
      if (searchRows.length >= 120) break;
    }
    if (searchRows.length >= 120) break;
  }

  const cardMap = new Map();
  for (const c of inRange) {
    for (const m of c.messages || []) {
      for (const cit of m.citations || []) {
        if (!cit || !cit.docId) continue;
        const doc = ((getTenant(c.tenantId) || {}).docs || []).find((d) => d.id === cit.docId);
        const key = c.tenantId + ':' + cit.docId;
        const cur = cardMap.get(key) || { title: cit.title || (doc && doc.title) || cit.docId, category: '研发知识', link: `/api/public/doc?tenant=${encodeURIComponent(c.tenantId)}&id=${encodeURIComponent(cit.docId)}`, uses: 0, createdAt: doc && doc.createdAt || c.createdAt };
        cur.uses += 1;
        cardMap.set(key, cur);
      }
    }
  }
  const knowledgeCards = [...cardMap.values()].sort((a, b) => b.uses - a.uses).slice(0, 50);

  const deptDist = (idx) => deptList.map((name, i) => ({ name, count: inRange.filter((c) => hash(c.visitorName || c.id) % deptList.length === i).length }));
  const hours = Array.from({ length: 12 }, (_, i) => ({
    hour: `${String(i * 2).padStart(2, '0')}:00`,
    count: inRange.filter((c) => {
      const h = Math.floor(cnParts(Date.parse(c.createdAt) || 0).minutes / 60);
      return h >= i * 2 && h < i * 2 + 2;
    }).length,
  }));

  const monitorSupporters = [];
  const ownByAgent = new Map();
  for (const tt of (t ? [t] : db.tenants)) {
    for (const a of tt.agents || []) {
      const own = inRange.filter((c) => c.tenantId === tt.id && c.assigneeId === a.id);
      ownByAgent.set(tt.id + '|' + a.id, own);
      const ownScored = own.map(serviceScore).filter((n) => n !== null);
      const open = all.filter((c) => c.tenantId === tt.id && c.assigneeId === a.id && ['ASSIGNED', 'SUSPENDED', 'PENDING'].includes(c.status)).length;
      monitorSupporters.push({
        tenantId: tt.id, tenantName: tt.name, id: a.id, name: a.name, team: a.team, status: supporterStatusOf(a),
        online: !!a.online, open, handled: own.length, closed: own.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status)).length,
        satisfaction: ownScored.length ? Math.round(ownScored.reduce((x, y) => x + y, 0) / ownScored.length) : 0,
        complaints: own.filter(isComplaint).length,
        serviceHours: 8 + (hash(a.id) % 3),
        inspection: Math.min(100, 70 + own.filter((c) => !isBadReview(c)).length * 5),
      });
    }
  }
  const monitorConvs = all.filter((c) => ['QUEUED', 'ASSIGNED', 'SUSPENDED', 'PENDING'].includes(c.status)).slice(0, 40).map((c) => ({
    id: c.id, description: String(((c.messages || []).find((m) => m.role === 'visitor') || {}).text || '').slice(0, 80),
    owner: staffOf(c.tenantId, c.assigneeId)?.name || '待接入',
    status: c.status, createdAt: c.createdAt, closedAt: c.closedAt || null,
    durationSec: Math.max(0, Math.round((Date.now() - Date.parse(c.handoffAt || c.createdAt)) / 1000)),
    satisfaction: serviceScore(c), escalated: isComplaint(c) || isOpinion(c),
    tenantName: tenantName(c.tenantId),
  }));

  const productRows = [];
  for (const c of inRange) {
    const r = ratings(c);
    if (!r || !Number.isFinite(Number(r.product))) continue;
    productRows.push({
      at: r.at || c.updatedAt, user: c.visitorName || '访客', page: `${tenantName(c.tenantId)} · 会话 ${c.id}`,
      content: r.comment || `产品评分 ${r.product}`,
      score: Number(r.product), doc: r.document || '', resolved: !!r.resolved, convId: c.id,
    });
  }

  const assessment = monitorSupporters.map((x) => {
    const ownRows = ownByAgent.get(x.tenantId + '|' + x.id) || [];
    const ownResp = ownRows.map(firstReply).filter((n) => Number.isFinite(n) && n >= 0);
    const ownResolve = ownRows.map(resolveSec).filter((n) => Number.isFinite(n) && n >= 0);
    const ownSusp = ownRows.map(suspendSecOf).filter((n) => n > 0);
    const ownClosed = ownRows.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status));
    const sameDay = ownClosed.filter((c) => c.handoffAt && c.closedAt && cnDateKey(Date.parse(c.handoffAt)) === cnDateKey(Date.parse(c.closedAt))).length;
    return {
      ...x, scale: x.handled, open: x.open, resolveRate: x.handled ? Math.round((x.closed / x.handled) * 100) : 0,
      firstLineResolve: ownClosed.length ? Math.round((sameDay / ownClosed.length) * 100) : 0,
      within15: rates(ownResp, 900), within30: rates(ownResp, 1800),
      within2h: rates(ownResolve, 7200), within4h: rates(ownResolve, 14400),
      avgResp: avg(ownResp), avgResolve: avg(ownResolve), suspendAvg: avg(ownSusp),
    };
  });

  const unanswered = inRange.reduce((a, c) => a + (c.messages || []).filter((m) => m.role === 'bot' && /没有找到|暂时没有|未找到/.test(m.text)).length, 0);
  const searchTotal = searchRows.length + unanswered;

  return {
    range: { days, start: startKey, end: endKey },
    overview: {
      total: inRange.length, valid: inRange.filter((c) => c.closeReason !== 'invalid').length,
      validHuman: inRange.filter((c) => c.handoffAt).length,
      avgResp: avg(respSecs), avgResolve: avg(resolveSecs),
      within15: rates(respSecs, 900), within30: rates(respSecs, 1800),
      within2h: rates(resolveSecs, 7200), within4h: rates(resolveSecs, 14400),
      satisfaction: scored.length ? Math.round(scored.reduce((a, b) => a + b, 0) / scored.length) : 0,
      serviceScore: scored.length ? Math.round(scored.reduce((a, b) => a + b, 0) / scored.length) : 0,
      closed: closed.length, resolveRate: inRange.length ? Math.round((closed.length / inRange.length) * 100) : 0,
    },
    search: { total: searchTotal, blocked: unanswered, rate: searchTotal ? Math.round((unanswered / searchTotal) * 100) : 0 },
    robot: { total: inRange.filter((c) => !c.handoffAt).length, rate: inRange.length ? Math.round((inRange.filter((c) => !c.handoffAt).length / inRange.length) * 100) : 0 },
    series, details, complaints, opinions, badReviews, searchRows: searchRows.slice(0, 80), knowledgeCards,
    portrait: { asks: details.reduce((a, c) => a + c.rounds, 0), searches: searchRows.length, departments: deptDist(), tenures: ['1 年以内', '1-3 年', '3-5 年', '5 年以上'].map((name, i) => ({ name, count: inRange.filter((c) => hash(c.visitorName || c.id) % 4 === i).length })), hours },
    monitor: { supporters: monitorSupporters, conversations: monitorConvs },
    productScores: productRows,
    assessment,
  };
}

  if (p === '/api/admin/datahub' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const tenantId = url.searchParams.get('tenant') || 'all';
    const days = clampInt(url.searchParams.get('days') || 30, 7, 90, 30);
    const t = tenantId === 'all' ? null : getTenant(tenantId);
    if (tenantId !== 'all' && !t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, datahubOf(tenantId, days));
  }

  if (p === '/api/admin/analytics' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const tenantId = url.searchParams.get('tenant') || 'all';
    const days = clampInt(url.searchParams.get('days') || 14, 7, 90, 14);
    const t = tenantId === 'all' ? null : getTenant(tenantId);
    if (tenantId !== 'all' && !t) return json(res, 404, { error: '租户不存在' });
    const all = db.conversations.filter((c) => tenantId === 'all' || c.tenantId === tenantId);
    const todayKey = cnDateKey(Date.now());
    const startKey = cnDateKey(Date.now() - (days - 1) * DAY);
    const dateOf = (c) => cnDateKey(Date.parse(c.createdAt) || 0);
    const inRange = all.filter((c) => dateOf(c) >= startKey && dateOf(c) <= todayKey);
    const handoffRange = inRange.filter((c) => c.handoffAt);
    const closedRange = inRange.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status));
    const csat5 = (c) => {
      const r = ratingsOf(c);
      if (!r) return NaN;
      const raw = Number(r.service);
      if (!Number.isFinite(raw)) return NaN;
      const mode = Number(r.mode) || ratingConfigOf(getTenant(c.tenantId)).mode || 5;
      return Math.round((raw / mode) * 50) / 10;
    };
    const csats = inRange.map(csat5).filter((n) => Number.isFinite(n));

    const firstAgentReply = (c) => {
      if (!c.handoffAt) return null;
      const cut = Date.parse(c.handoffAt);
      const m = c.messages.find((x) => x.role === 'agent' && Date.parse(x.at) >= cut);
      if (!m) return null;
      const sec = (Date.parse(m.at) - cut) / 1000;
      return sec >= 0 ? sec : null;
    };
    const respSec = handoffRange.map(firstAgentReply).filter((n) => n !== null);
    const avgFirst = respSec.length ? Math.round(respSec.reduce((a, b) => a + b, 0) / respSec.length) : 0;
    const within30 = respSec.filter((n) => n <= 1800).length;
    const resolved4h = closedRange.filter((c) => c.handoffAt
      && (Date.parse(c.closedAt || c.updatedAt) - Date.parse(c.handoffAt)) <= 4 * HOUR).length;

    const series = [];
    for (let i = days - 1; i >= 0; i--) {
      const key = cnDateKey(Date.now() - i * DAY);
      const day = all.filter((c) => dateOf(c) === key);
      const dayCsat = day.map(csat5).filter((n) => Number.isFinite(n));
      series.push({
        key,
        label: key.slice(5),
        total: day.length,
        handoff: day.filter((c) => c.handoffAt).length,
        closed: day.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status)).length,
        csatAvg: dayCsat.length ? Math.round((dayCsat.reduce((a, b) => a + b, 0) / dayCsat.length) * 10) / 10 : 0,
        csatCount: dayCsat.length,
      });
    }

    const tenantList = t ? [t] : db.tenants;
    const agents = tenantList.flatMap((tt) => (tt.agents || []).map((a) => {
      const own = inRange.filter((c) => c.tenantId === tt.id && c.assigneeId === a.id);
      const ownCsat = own.map(csat5).filter((n) => Number.isFinite(n));
      return {
        tenantId: tt.id,
        tenantName: tt.name,
        agent: agentPublic(a),
        open: all.filter((c) => c.tenantId === tt.id && c.assigneeId === a.id && ['ASSIGNED', 'SUSPENDED', 'PENDING'].includes(c.status)).length,
        handled: own.length,
        closed: own.filter((c) => ['CLOSED', 'RESOLVED'].includes(c.status)).length,
        csatAvg: ownCsat.length ? Math.round((ownCsat.reduce((x, y) => x + y, 0) / ownCsat.length) * 10) / 10 : 0,
      };
    }));

    const tagMap = new Map();
    for (const c of inRange) {
      for (const tag of c.tags || []) tagMap.set(tag, (tagMap.get(tag) || 0) + 1);
    }
    const topTags = [...tagMap.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
      .map(([tag, count]) => ({ tag, count }));
    const statusMix = ['BOT', 'QUEUED', 'ASSIGNED', 'SUSPENDED', 'PENDING', 'RESOLVED', 'CLOSED'].map((st) => ({
      status: st,
      count: inRange.filter((c) => c.status === st).length,
    }));

    return json(res, 200, {
      tenantId,
      days,
      range: { from: startKey, to: todayKey },
      metrics: {
        total: all.length,
        today: all.filter((c) => dateOf(c) === todayKey).length,
        inRange: inRange.length,
        open: all.filter((c) => !['CLOSED', 'RESOLVED'].includes(c.status)).length,
        closed: closedRange.length,
        handoff: handoffRange.length,
        handoffRate: inRange.length ? Math.round((handoffRange.length / inRange.length) * 100) : 0,
        resolutionRate: inRange.length ? Math.round((closedRange.length / inRange.length) * 100) : 0,
        avgFirstResponseSec: avgFirst,
        response30Rate: respSec.length ? Math.round((within30 / respSec.length) * 100) : 0,
        resolution4hRate: handoffRange.length ? Math.round((resolved4h / handoffRange.length) * 100) : 0,
        avgCsat: csats.length ? Math.round((csats.reduce((a, b) => a + b, 0) / csats.length) * 10) / 10 : 0,
        csatCount: csats.length,
      },
      series,
      agents,
      topTags,
      statusMix,
    });
  }

  if (p === '/api/admin/console' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, consoleView(t));
  }

  if (p === '/api/admin/console' && method === 'PUT') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const section = String(b.section || '');
    if (!['workbench', 'rating', 'userTerminal', 'notification', 'knowledgeOps', 'system', 'workbenchUi', 'roleGroups'].includes(section)) {
      return json(res, 400, { error: '未知配置分区' });
    }
    if (section === 'roleGroups') {
      if (!Array.isArray(b.value)) return json(res, 400, { error: '角色分组必须是数组' });
    } else if (!b.value || typeof b.value !== 'object' || Array.isArray(b.value)) {
      return json(res, 400, { error: '配置内容必须是 JSON 对象' });
    }
    try {
      if (section === 'notification') {
        for (const k of ['dispatch', 'response', 'resolve']) {
          for (const w of ((b.value && b.value.support && b.value.support[k] && b.value.support[k].webhooks) || [])) {
            if (!w || !String(w.name || '').trim()) return json(res, 400, { error: 'webhook 名称必填' });
            if (!/^(https:\/\/|\/)[^\s]+/.test(String(w.url || ''))) return json(res, 400, { error: 'webhook 地址必须是 https 链接' });
          }
        }
      }
      sanitizeConsoleSection(t, section, b.value);
      save();
      return json(res, 200, { ok: true, section, data: consoleView(t)[section] });
    } catch (e) {
      return json(res, 400, { error: e.message || '配置不合法' });
    }
  }

  if (p === '/api/admin/supporter-status' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, { agents: (t.agents || []).map(agentPublic) });
  }

  if (p === '/api/admin/supporter-status' && method === 'PUT') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    const a = getAgent(t.id, b.agentId);
    if (!a) return json(res, 404, { error: '客服不存在' });
    if (!['online', 'break', 'offline'].includes(b.status)) return json(res, 400, { error: '状态必须是 online / break / offline' });
    a.supportStatus = b.status;
    a.online = b.status === 'online';
    save();
    return json(res, 200, { ok: true, agent: agentPublic(a) });
  }

  if (p === '/api/admin/settings' && method === 'GET') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const t = getTenant(url.searchParams.get('tenant'));
    if (!t) return json(res, 404, { error: '租户不存在' });
    return json(res, 200, { settings: adminSettingsView(t), agents: (t.agents || []).map(agentPublic) });
  }

  if (p === '/api/admin/settings' && method === 'PUT') {
    const s = requireRole(req, res, 'admin');
    if (!s) return;
    const b = await body(req);
    const t = getTenant(b.tenantId);
    if (!t) return json(res, 404, { error: '租户不存在' });
    if (b.welcome !== undefined) t.settings.welcome = String(b.welcome).slice(0, 500);
    if (b.suggested !== undefined) {
      t.settings.suggested = Array.isArray(b.suggested)
        ? b.suggested.map(String).slice(0, 8)
        : String(b.suggested).split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 8);
    }
    if (b.autoHandoff !== undefined) t.settings.autoHandoff = Math.min(5, Math.max(1, Number(b.autoHandoff) || 2));
    if (b.handoffForm !== undefined) {
      const cur = handoffFormOf(t);
      const f = b.handoffForm || {};
      let schema = cur.schema;
      if (f.schema !== undefined) {
        schema = sanitizeHandoffSchema(f.schema, t);
        if (!schema) return json(res, 400, { error: '表单 JSON 不合法：需要包含 fields 数组' });
      } else if (Array.isArray(f.domains)) {
        schema = sanitizeHandoffSchema(buildSchemaFromLegacy({
          title: f.title !== undefined ? f.title : cur.title,
          help: f.help !== undefined ? f.help : cur.help,
          domains: f.domains,
        }), t);
      }
      t.settings.handoffForm = {
        enabled: f.enabled !== undefined ? !!f.enabled : cur.enabled,
        schema,
      };
    }
    save();
    return json(res, 200, { ok: true, settings: adminSettingsView(t) });
  }

  return json(res, 404, { error: 'not found' });
}

// ---------- static ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function serveUpload(req, res, url) {
  const pathname = url.pathname;
  const m = pathname.match(/^\/uploads\/([a-f0-9]{16})\.([a-z0-9]{2,4})$/);
  if (!m) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('not found');
  }
  const [, id, ext] = m;
  const filePath = path.join(UPLOAD_DIR, `${id}.${ext}`);
  const rec = db.uploads.find((u) => u.id === id);
  const conv = rec ? getConv(rec.convId) : null;
  // 附件鉴权：访客带自己的会话 token，客服/后台走 Cookie，其他租户一律拒绝
  if (!rec || !conv) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('not found');
  }
  if (!canReadUpload(req, url, rec)) {
    const anonymous = !url.searchParams.get('token') && !req.headers.cookie;
    res.writeHead(anonymous ? 401 : 403, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end(anonymous ? 'unauthorized' : 'forbidden');
  }
  const mime = UPLOAD_EXT[ext] || 'application/octet-stream';
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const headers = { 'Content-Type': mime, 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=86400' };
    if (!mime.startsWith('image/')) {
      const name = rec ? rec.name : `${id}.${ext}`;
      headers['Content-Disposition'] = `attachment; filename*=UTF-8''${encodeURIComponent(name)}`;
    }
    res.writeHead(200, headers);
    res.end(data);
  });
}

function serveStatic(req, res, pathname) {
  let rel = pathname === '/' ? '/index.html' : pathname;
  if (!rel.startsWith('/')) rel = '/' + rel;
  const filePath = path.join(PUBLIC_DIR, rel);
  const normalized = path.normalize(filePath);
  const root = path.normalize(PUBLIC_DIR);
  if (!normalized.startsWith(root + path.sep) && normalized !== root) {
    res.writeHead(403); return res.end('forbidden');
  }
  fs.readFile(normalized, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    const ext = path.extname(normalized).toLowerCase();
    res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(data);
  });
}

const server = http.createServer(async (req, res) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('Referrer-Policy', 'same-origin');
  res.setHeader('Content-Security-Policy', "frame-ancestors 'self'");
  try {
    const url = new URL(req.url, `http://${req.headers.host || '127.0.0.1'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(req, res, url);
    } else if (url.pathname.startsWith('/uploads/')) {
      serveUpload(req, res, url);
    } else {
      serveStatic(req, res, url.pathname);
    }
  } catch (e) {
    console.error(e);
    if (!res.headersSent) {
      const code = e && e.status >= 400 && e.status < 500 ? e.status : 500;
      json(res, code, { error: code === 500 ? 'internal error' : e.message });
    }
  }
});

server.on('error', (e) => {
  if (e.code === 'EADDRINUSE') {
    console.log(`端口 ${PORT} 已被占用：服务可能已在运行，直接打开 http://127.0.0.1:${PORT}`);
    process.exit(0);
  }
  throw e;
});

server.listen(PORT, '127.0.0.1', () => {
  console.log(`LinkDesk demo listening on http://127.0.0.1:${PORT}`);
  console.log('visitor: /  agent: /agent.html  admin: /admin.html');
});
