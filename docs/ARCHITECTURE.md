# LinkDesk 架构说明（Clean-room）

## 1. 目标与边界

复刻研发支持类系统的核心闭环：

```
访客提问 ──► AI 检索/工具查询 ──►（低置信/主动请求）转人工
                                   │
                          值班路由（在线 + 负载最低）
                                   │
                     客服工作台（双人实时会话）──► 结束 ──► CSAT
                                   │
                          多租户后台（指标/记录/排班/配置）
```

这是**独立实现**：没有引用原系统代码，也没有抓包证据。所有与原站一致的假设都集中在“适配点”（第 9 节），拿到 URL/HAR 后替换对应层即可。

技术选型刻意保持零依赖：Node 内置 `http`、`crypto`、`fs`，前端原生 ESM + CSS，无构建步骤。

## 2. 进程与模块

单进程 `server.mjs`，职责：

| 区块 | 位置（server.mjs） | 说明 |
| --- | --- | --- |
| 种子数据 | `seedDb()` | 三租户（acme / globex / nimbus）、12 名客服、20 篇文档、工单/发布、值班与角色分组、异常事件、31 条演示会话 |
| 持久化 | `load/save` | `data/db.json` 原子写（`.tmp` + rename） |
| 会话状态 | `routeHandoff / chooseAgent / dutyInfo` | 状态机与值班路由 |
| 值班时间 | `cnParts / hmToMin / cnDateKey` | 固定 UTC+8，无 DST |
| 检索 | `tokenize / retrieve / answerFromDoc` | 中文 n-gram + IDF/BM25 风格 |
| 工具意图 | `ticketSearch / releaseSearch` | 工单号、发布关键词 |
| 回答编排 | `generateBotResult` | 工单 → 发布 → 值班 → RAG 的优先级 |
| 流式回答 | `runBot` | `bot_start / bot_delta / bot_end` |
| SSE | `streams / sseEmit / notifyState` | 每会话一个订阅集合 |
| 鉴权 | `sign / verify / setLogin` | HMAC 签名 HttpOnly Cookie |
| API | `handleApi` | 见第 6 节 |
| 静态站 | `serveStatic` | `public/`，带路径穿越防护 |

前端：

- `public/common.js` 暴露 `window.UIDesk`：状态徽章、时间、头像、工具卡片、消息渲染、流式渲染、Modal。
- `index.html/visitor.js`：访客端，SSE 消费与本地 token 存储。
- `agent.html/agent.js`：客服工作台，列表轮询 + 当前会话 SSE，支持关键词搜索与排序。
- `exception.html/exception.js`：异常事件列表、筛选、新建/编辑、模拟拉群。
- `profile.html/profile.js`：客服个人资料、头像颜色、提醒偏好、在线状态。
- `admin.html/admin.js`：后台各 section 的渲染与 CRUD，含数据看板与派单策略。

## 3. 会话状态机

```
BOT ──(显式转人工/不满/连续未命中)──► QUEUED ──(有人在线/claim)──► ASSIGNED
 └────────────► QUEUED（非值班时段）                                │  ▲
                                                                 挂起 │  │ 恢复
                                                                  ▼  │
                                                              SUSPENDED
                                                                  │
                                         ┌──── 解决(requireConfirm=false) ───► RESOLVED
                                         ├──── 解决(requireConfirm=true) ─────► PENDING ──确认──► RESOLVED
                                         └──── 标记无效 ───────────────────────► CLOSED(invalid)

RESOLVED / CLOSED ──(重开/客服回复)──► ASSIGNED
```

字段：`status / assigneeId / handoffAt / closedAt / resolvedAt / closeReason / agentReadAt / visitorReadAt / priority / tags / meta / ratings / csat`。两个 `*ReadAt` 是双向已读水位：客服打开会话时推进 `agentReadAt`，访客端打开或停留时推进 `visitorReadAt`；气泡下方据此显示“已读/未读”（只标在该侧自己发出的消息上）。`closeReason` 区分 `visitor|manual|invalid|resolved`；`ratings` 保存结构化的服务/产品/文档评分、是否解决、差评标签与备注，旧 `csat` 仅作兼容读取。

工作台配置由租户 `settings.workbench` 控制：`requireConfirm`（解决后进入待确认）、`reopenEnabled`、`invalidEnabled`；评价由 `settings.rating` 控制星级制式、启用分区、差评阈值与标签。

`meta` 里维护检索上下文：`lastTicketKey`、`lastDocId`、`lowConf`、`offhours`。

消息字段：`{id, role, text, at, citations?, tool?, agentName?, attachments?}`。`attachments` 是已落库的附件公开信息 `[{id, name, mime, size, kind, url}]`；`kind=image|file` 决定气泡里渲染缩略图还是下载卡片，`text` 可与附件同时存在，也可只发附件。

转人工写入一条 `system` 消息并广播 `state`，保证访客与客服两边时间线一致。

## 4. 值班路由

数据：

```js
dutyRules:   [{ weekday: 0..6, start:"09:00", end:"18:00", agentIds:["a1"] }]
overrides:   [{ date:"2026-12-12", start:"09:00", end:"18:00", agentIds:["a2"], note }]
dutyMonthly: [{ month: 12, agentIds:["a2"] }]
dutyFixed:   { agentIds:["a1"] }                       // 兜底，表示全天固定值班
settings.dispatch: { mode, smart, avoidComplaintDays, avoidBadReviewDays, badReviewMaxScore, transferSmart }
roleGroups:  [{ id, name, agentIds, scheduleMode, editor, updatedAt }]
settings.workbench:   { requireConfirm, autoSuspendMinutes, autoCloseMinutes, reopenEnabled, invalidEnabled,
                        manualSuspend, autoSuspend, pendingMinutes, invalidConfirm, sortBusiness, ... }
settings.rating:      { mode:5|7, serviceEnabled, productEnabled, documentEnabled, badThreshold, *BadTags }
settings.userTerminal:{ basic, mode, nonService, robot, announcements, conversation, permanentButtons }
settings.notification:{ support:{dispatch,response,userResponseTip,resolve,duty,digest}, user:{unread,inviteReview} }
settings.knowledgeOps:{ hotSearches, searchMatches }
settings.system:      { openApi, subscribe }
settings.workbenchUi: { externalApp, labels, quickPhrases }
agent.supportStatus:  online | break | offline           // 与 online 布尔同步；break 不参与自动派单
```

后台配置统一走 `GET/PUT /api/admin/console`，PUT 按白名单 `section` 深层合并并做边界校验（分组唯一/非空、阈值范围、webhook https、标签上限、密钥脱敏）。`publicTenant()` 只下发用户端配置的安全子集，访客页据此渲染昵称、引导语、公告、常驻按钮与关闭会话开关。

数据中心由 `datahubOf()` 在一次请求内从会话/评分/引用/Agent 状态派生全部视图；部门、入职年限与来源渠道均为确定性虚构值，不引入真实用户数据。工单明细列偏好只写当前租户的 localStorage key。

`dutyInfo(tenantId, atMs)`：

1. 把时间换算到 UTC+8 的 `{dateKey, weekday, minutes}`。
2. 优先级：单日 `overrides` → 周规则 `dutyRules` → 月度 `dutyMonthly` → 固定 `dutyFixed`；命中的窗口返回 `{covered, window, agents, next, source}`，未命中则从今天起 7 天内找下周规则的开始时间生成提示。
3. 转人工先看表单模块直派：访客/自动匹配到带 `agentId` 的模块选项时直接 `ASSIGNED`，不再走候选池。
4. 其余候选交 `chooseAgent`：先按 `settings.dispatch` 的 `mode` 排序——`balanced`（进行中会话最少，其次最久未接）、`roundRobin`（最久未接优先）、`fixedOrder`（客服列表顺序）；`smart` 开启且配置了规避天数时，先剔除近期带“投诉”标签或 CSAT ≤ `badReviewMaxScore` 的客服（全部被剔除则保留原池）。候选必须在线；都为离线则返回 null → 会话保持 `QUEUED`。

## 5. 检索与工具

- 分词：中文连续片段切成 2/3 字符的 n-gram，英文/数字按词；去停用词。
- 打分：租户文档按“关键词命中 × IDF × 词频饱和”累计；文档标题/关键词加权；`meta.lastDocId` 对上一轮文档轻微加权。
- 抽取：按句切分文档正文，按与问题的 n-gram 重合度选 1–2 句作为答复主体；引用附前 160 字摘要。
- 意图优先级：工单号/工单词 → 发布词 → 值班词 → 文档检索。
- 低置信：无文档命中且非工具意图时 `lowConf++`；达到租户 `settings.autoHandoff` 即自动转人工。
- 追问：短句且含“这个/现在/状态…”且不含新主题词（值班/发布等）时，把 `lastTicketKey` 拼进查询。

## 6. HTTP API

鉴权：`POST /api/login` 成功后下发 `ld_session`（HMAC-SHA256 签名，12h 过期，HttpOnly）。访客不需要登录，用 `visitorToken` 校验会话访问。

### 公共 / 访客

| Method | Path | 说明 |
| --- | --- | --- |
| GET | `/api/public/tenants` | 租户、欢迎语、推荐问题、公开客服 |
| GET | `/api/public/doc?tenant=&id=` | 引用原文 |
| POST | `/api/conversations` | 创建会话（返回 `token`） |
| GET | `/api/conversations/:id?token=` | 会话与 summary |
| GET | `/api/conversations/:id/stream?token=` | SSE |
| POST | `/api/conversations/:id/messages` | 访客发言（`attachments` 传已上传附件 id） |
| POST | `/api/conversations/:id/read` | 访客已读上报（推进 `visitorReadAt`） |
| POST | `/api/conversations/:id/handoff` | 请求转人工 |
| POST | `/api/conversations/:id/csat` | 结案后结构化评价（服务/产品/文档、是否解决、差评标签、备注；每会话一次） |
| POST | `/api/conversations/:id/uploads?name=&token=` | 上传附件（原始二进制 body，`Content-Type` 由浏览器文件类型给出） |
| GET | `/uploads/:id.:ext` | 读取附件（图片 inline，其他附件带下载 disposition） |

### 客服（需 agent 会话）

| Method | Path | 说明 |
| --- | --- | --- |
| GET | `/api/agent/me` | 当前客服、租户、值班、同事、个人资料 |
| PUT | `/api/agent/status` | 在线/离线 |
| GET | `/api/agent/profile` | 个人资料与提醒偏好 |
| PUT | `/api/agent/profile` | 保存昵称、手机号、头像颜色、声音/闪烁/浏览器通知 |
| GET | `/api/agent/conversations?status=&assignment=&q=&sort=&from=&to=&tag=` | 列表；`status=open\|queued\|assigned\|suspended\|pending\|resolved\|closed\|all`，`assignment=mine\|involved\|all`，`sort=default\|recent\|priority\|business`，`q` 匹配访客/标签/最后一条消息；`from>to` 返回 400 |
| GET | `/api/agent/conversations/:id` | 详情 + 快捷工具数据 + 业务标记/评分 |
| POST | `.../read` | 清除未读 |
| POST | `.../reply` | 回复（QUEUED/BOT/CLOSED/RESOLVED 会自动接入/重开；SUSPENDED/PENDING 拒绝；可只带附件） |
| POST | `.../claim` | 接入排队会话 |
| POST | `.../transfer` | 转交（同租户，写入参与人） |
| POST | `.../close` | 结案（可带备注，`closeReason=manual`） |
| POST | `.../support` | 呼叫支援：增加参与客服并写系统消息 |
| POST | `.../state` | 状态操作 `{action: suspend\|resume\|resolve\|confirm\|invalid\|reopen}`，非法迁移 409/422 |
| POST | `.../tags` | 保存标签 |
| GET | `/api/agent/incidents?status=&level=&from=&to=&q=` | 异常事件列表与计数（`from>to` 返回 400） |
| POST | `/api/agent/incidents` | 新建事件（标题/描述必填） |
| GET/PUT | `/api/agent/incidents/:id` | 事件详情/更新 |
| POST | `/api/agent/incidents/:id/group` | 建群（演示：返回 `.invalid` 房间地址与 `mock:true`） |
| GET | `/api/agent/lookup?q=` | 工单/发布快捷查询 |

### 管理员（需 admin 会话）

| Method | Path | 说明 |
| --- | --- | --- |
| GET | `/api/admin/overview?tenant=` | 概览指标、7 日趋势、客服负载、最近会话 |
| GET | `/api/admin/conversations?tenant=` | 全部会话（含 transcript） |
| GET/POST | `/api/admin/duty?tenant=`、`/duty/rule`、`/duty/override` | 排班读取/新增 |
| DELETE | `/duty/rule/:id`、`/duty/override/:id` | 删除（body 带 `tenantId`） |
| GET/POST | `/api/admin/agents` | 列表/新增 |
| PUT/DELETE | `/api/admin/agents/:id` | 更新/删除（进行中会话的客服禁止删除） |
| GET/POST | `/api/admin/docs` | 知识库列表/新增 |
| PUT/DELETE | `/api/admin/docs/:id` | 编辑/删除 |
| GET | `/api/admin/tickets`、`/releases` | 只读数据 |
| GET/PUT | `/api/admin/settings` | 欢迎语、推荐问题、自动转人工阈值、转人工表单 |
| GET/PUT | `/api/admin/console?tenant=` | 配置台分区读取/保存：workbench、rating、userTerminal、notification、knowledgeOps、system、workbenchUi、roleGroups |
| GET/PUT | `/api/admin/supporter-status` | 支持者在线/小休/离线状态（小休不参与自动派单） |
| GET/PUT | `/api/admin/dispatch?tenant=` | 派单策略（模式、智能规避、投诉/差评窗口） |
| GET | `/api/admin/analytics?tenant=&days=7..90` | 数据看板指标、每日序列、客服负载、热门标签、状态构成 |
| GET | `/api/admin/datahub?tenant=&days=7..90` | 数据中心：核心指标、逐日序列、工单明细、舆情/投诉/差评、搜索/知识卡片、画像、监控、产品评分、人员考核 |

### 附件上传

- 传输：浏览器直接 POST 原始二进制（非 multipart），文件名走 `?name=`，访客带 `?token=`；客服可用同租户 `ld_session` Cookie。
- 限制：单文件 10MB、每条消息最多 3 个；白名单 `png/jpg/jpeg/webp/gif/pdf/txt/log/md/csv/json/zip`（扩展名优先、MIME 兜底）。
- 校验：空文件 400；magic 与扩展名不符 400（png/jpeg/gif/webp/pdf/zip 查文件头）；超限 413（不 destroy 连接，保证客户端能读到 413）；访客在 CLOSED 会话上传/发言 409。
- 存储：文件落 `data/uploads/<16位id>.<ext>`，登记在 `db.uploads`：`{id, convId, tenantId, name, mime, size, kind, ext, at}`；消息只存公开信息 `{id, name, mime, size, kind, url}`，`resolveAttachments` 只接受**同会话**的 id。
- 回收：服务启动时删除未被任何消息引用的记录与文件（覆盖“上传后未发送”和重置 DB 后的孤儿）。
- 呈现：图片显示缩略图（`object-fit: cover`，最高 210px）；文件显示扩展名/文件名/大小，点击新窗口打开，非图片响应带 `Content-Disposition: attachment`。响应统一 `X-Content-Type-Options: nosniff`。
- 边界：`/uploads/<id>.<ext>` 是能力 URL（不在 API 层再验证会话），见 README“已知边界”。

## 7. SSE 事件契约

客户端订阅 `GET /api/conversations/:id/stream?token=`：

| event | data |
| --- | --- |
| `message` | `{id, role: visitor\|agent\|bot\|system, text, at, citations?, tool?, agentName?, attachments?}` |
| `state` | `{status, assignee, handoffAt, closedAt, closeReason, resolvedAt, ratings, csat, agentReadAt, visitorReadAt, meta}` |
| `read` | `{agentReadAt, visitorReadAt}`：任一方上报已读时广播，用于实时翻转“已读/未读” |
| `bot_start` | `{id, at}` |
| `bot_delta` | `{id, delta}` |
| `bot_end` | `{message}` |

`runBot` 以 2–4 字符、约 28ms 的节奏推送 delta；结束后落盘完整消息（含引用/工具卡片），再按需转人工。流式期间再有访客消息，会在当前回复结束后补答最新一条；附件-only 消息回固定提示（AI 只读文字）。SSE 每 20s 发注释 ping。

已读回执：客服打开会话或收到新访客消息时自动上报；访客端在加载会话、收到客服消息、页面重新可见时上报（防抖）。服务端只在“最新对方消息时间 > 本方水位”时推进并广播 `read`，避免重复帧。访客端只在转人工后的消息显示回执，AI 阶段不显示。

## 8. 多租户模型

```
db.tenants[] = {
  id, name, subtitle, welcome?,
  agents[] = { id, name, team, online, avatarColor, profile: { nickname, phone, sound, flash, browserNotify, updatedAt } },
  docs[], tickets[], releases[],
  dutyRules[], overrides[], dutyMonthly[], dutyFixed,
  settings: { welcome, suggested[], autoHandoff, handoffForm, dispatch }
}
db.incidents[] = { id, tenantId, title, level, env, status, category, reporter, responder,
                  description, result, ticketKey, roomName, roomUrl, roomCreatedAt, createdAt, updatedAt }
```

- 异常事件按 `tenantId` 隔离；客服只能看到/修改本租户事件。`roomUrl` 为演示占位，不发起外部请求。
- `profile` 与 `avatarColor` 同步：修改头像颜色会同时更新客服列表/会话头像。
- `settings.dispatch` 在 `normalizeDb` 中补默认值，旧数据无需手工迁移。

- 隔离键：客服只读本租户会话；后台“全部租户”仅聚合，写操作必须指定单租户（后台 UI 在选择非聚合 section 时自动收敛到首租户）。
- 租户切换只影响读取范围，不改变登录身份。

## 9. 与原系统对齐的适配点

拿到内部 URL/HAR 后，建议按以下顺序替换：

1. **鉴权**：`/api/login` 与 `sign/verify` 换成公司 SSO（OAuth/SSO 回调 + 服务端 session），把角色映射进现有 `session` 结构。
2. **知识源**：`retrieve/answerFromDoc` 换成内部知识库/LLM 网关；保留 `{text, citations, tool}` 返回结构即可复用前端。
3. **工具查询**：`ticketSearch/releaseSearch` 换成工单/发布平台 API；`ticketItem/releaseItem` 字段对齐。
4. **在线状态与转人工**：`dutyInfo/chooseAgent` 可接内部值班表或 IM 在线状态。
5. **消息通道**：SSE 可换 WebSocket；保持 `message/state/bot_*` 事件语义，前端改动最小。
6. **页面结构**：用 HAR 中的字段名、接口路径、查询参数逐项对齐；已知 UI 假设集中在：会话列表三态、客服三栏、后台 section 划分、CSAT 星级。

## 10. 明确假设（无抓包前）

- 原系统为网页版、内部授权可拆包（用户已确认）。
- 研发问答会带引用；工单/发布是结构化工具查询而非纯文本。
- 转人工是“排队 → 人工接入”的两段式，而不是直接创建 IM 群。
- 后台按租户隔离数据，并支持值班规则 + 单日覆盖。
- 会话结束后才收集 CSAT。

这些假设不影响 Demo 可用性，但拿到真实接口后应逐条校正。
