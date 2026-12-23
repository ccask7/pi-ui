# 会话协作插件（session-collab）

V1：把同一项目中的普通会话组成一层协作关系。主会话可向直属成员派发任务、跟进、停止并取回**该次任务**的结论；成员仍是普通会话，可单独聊天、刷新或重启后继续。

## 用户操作说明

### 开启 / 停用

- 内置插件随应用启动自动同步（`session-collab` 与 `memory`），设置 →「界面插件」可查看状态。
- **AI 派发默认关闭**：插件设置里「允许 AI 派发协作任务 / Allow AI to dispatch collaboration tasks」默认 `false`，此时不会向任何会话注入协作工具或提示词，用户仍可手动使用左栏协作功能。
- 开启后，主会话的模型才能使用 `collab_*` 工具。已保存的开关优先。
- 停用或重载插件：左栏协作入口与 AI 工具立即撤下，新协作请求被拒绝；已经启动的任务继续由宿主收尾，仍可在普通会话里查看、审批和停止；已有树形归属保留，可由用户解除。

### 添加已有会话 / 新建成员

1. 在左栏项目树中右键一个普通会话（它将作为**主会话**）：选择「新建协作会话」或「添加已有会话」。
2. 「新建协作会话」填写成员名称与首个任务内容；「添加已有会话」从同项目正式会话里选择（显示标题与最近时间）。
3. 成员缩进显示在主会话下方；有成员时父行出现折叠箭头与运行数量。点击箭头只展开/折叠，点击名称进入该会话。
4. 添加已有会话不会发送消息、不计费、不搬动文件；正在运行个人对话的会话不会被接管。

### 用自然语言派发

开启 AI 派发后，在主会话里直接说，例如：

> 让前端开发检查左侧栏，代码审查检查持久化，分别给结论。

主会话会通过 `collab_dispatch` / `collab_create` / `collab_wait` / `collab_result` 等工具在后台派发并取回每个任务各自的结论。任务在后台运行，不抢当前焦点。

### 查看、补充、停止、取回

- 成员右键：「查看任务」「补充指令」「停止当前任务」「解除归属」「返回主会话」。
- 成员会话里可以追加指令、处理审批/问卷；顶部有返回主会话的轻量入口。
- 总控可以只停止某一个任务；迟到的停止不会中断同一成员后来开始的任务。

### 解除归属

成员右键「解除归属」（无未结束任务时可用）。仅删除关系，成员在原项目恢复独立展示；原主会话不能再读取或控制它，旧 taskId 也不能再取内容。

## 数据与存储

- 位置：`<dataDir>/collaboration/v1/<projectKey>/state.json`（`projectKey` 为规范化工作区路径的 sha256 前缀，不用原路径作文件名）。
- 只保存关系与任务元数据（taskId/linkId/SDK sessionId、状态、runIds、结果条目 ID、幂等请求记录），聊天正文仍在原 SDK JSONL 会话文件中。
- 每项目单写队列 + 临时文件原子替换 + `revision` 单调递增；写前检测另一进程的 `state.lock`，拒绝覆盖。
- 启动对账：非终态且失去执行实例的任务标为 `interrupted`；已完成任务保留结果引用。
- 幂等：UI 使用 `requestId`；AI 由宿主用「项目 + 发起会话 + 本轮运行 + toolCallId」生成 `requestKey`，相同键不同参数拒绝。

## 权限与边界

- 关系校验在服务端同一写入临界区完成：同项目、一级（成员不能再挂成员，有下属的主会话不能作为成员）、一父、无自关联/环；并发争抢同一成员只成功一次。
- 所有列表/读取/补充/停止/等待都按直属关系在宿主鉴权；不属于当前主会话的任务返回 `FORBIDDEN`，不泄漏存在性。
- 首版限制：同项目最多 3 个并行协作任务（另受普通会话 8 个实例上限约束，背景打开前预占名额）；同一成员同一时刻最多一个协作任务。
- 运行在后台按需打开普通会话（单写者检查：已开实例直接复用，不创建第二个 writer，不切前台、不清草稿）。
- 任务写入范围共享同一工作区，不提供文件隔离或自动合并。

## 工具（AI，仅在开启 AI 派发后注册）

`collab_list` / `collab_create` / `collab_dispatch` / `collab_steer` / `collab_status` / `collab_result` / `collab_wait` / `collab_stop`。工具调用经 `host.collaboration`（需要 `collaboration` 权限族），父级身份只来自宿主提供的调用绑定，模型参数中不存在可冒充的发起者字段。

## 协议（协议 v29）

- 上行：`collab_command`（`snapshot / create / attach / detach / dispatch / steer / stop / task`）+ `requestId`。
- 下行：`collab_snapshot`（进入项目/重连/缺口重取，轻量摘要）、`collab_update`（按项目 + `baseRevision → revision` 增量）、`collab_ack`（受理确认，不代表任务完成）。
- `SessionSummary.sessionId` / `ConversationSummary.sessionId` 透传稳定 SDK 会话 ID；前端树与命令用它定位会话，不用路径或 c1/conversationId 作为长期身份。
- 错误码：`DISABLED / FORBIDDEN / NOT_FOUND / DIFFERENT_PROJECT / RELATION_CONFLICT / BUSY / LIMIT_REACHED / STORAGE_ERROR / RESULT_UNAVAILABLE / INVALID`。

## 验收修复记录（第二轮）

- 后台成员默认在发起协作的客户端会话里以非活动对话打开（无前台切换），只有无法确定发起客户端时才回退到无活动对话的伪客户端；执行/收口/审批/问卷始终绑定明确成员实例，后台快照与前台状态分离（`activeId` 判定）。
- 派发在消息被 SDK 接收后立即返回 `taskId`，模型运行结果经 `agent_start/agent_end` 事件单独收口；停止意图/创建/重试/回滚等所有修订写入都广播连续 `revision`；前端遇缺口按项目去重请求快照。
- 启动竞态：打开成员完成后原子核对任务状态与停止意图，已被停止/非 starting 则不投递并释放；`run_end` 必须匹配本任务绑定记录的实际 `runId`，迟到旧事件不会收口新任务。
- `createMember` 在创建前按「发起者 + requestKey + 原始参数」预占请求记录并合并并发重复请求，重试返回原成员/任务；失败清理占位；重启后未完成任务不会重复创建/投递。
- 项目标识统一为规范化路径（Windows 盘符路径转小写正斜杠、POSIX 保留大小写），快照/增量/前端查找共用同一规范化；历史列表在 200 条截断后仍补齐有成员的父会话，父级缺失时成员保留独立入口。
- 插件清单（attach / list / pushToAll）统一附带 `active` 相位与工具快照；停用真正落到插件管理器并移除会话工具，停用期间仍允许查看任务、停止、解除归属，禁止新建/添加/派发/补充。
- 旧 `subagent_*` 工具通过调用方会话绑定复查协作归属：无关主会话无法读取/追加/停止/交接其他主会话的成员；派发时取发起者与目标/全局的权限与预设交集（更严格者生效，任务结束后恢复成员原配置），无法确定发起者权限时拒绝派发。

## 复验整改记录（第三轮）

- **多窗口单写者**：AgentService 维护跨全部客户端/窗口的 `sessionWrites`（按 SDK sessionId）；派发在 store 临界区内原子 `claimMemberWrite`——检查所有持有者是否运行/审批/问卷/重试，拒绝重复 claim，多个空闲副本需 leaf/sessionFile 一致时才选定（优先发起客户端）并按 pin 绑定到实际实例；普通个人发送经 `acquirePromptWrite` 同样受 claim/其他窗口忙碌/陈旧副本（leaf 不一致）拦截。任务失败/停止/未开始/存储异常均释放 claim 并恢复成员策略。`findSessionOwner` 也感知 claim（跨窗口打开/切换给出忙碌）。
- **权限恢复**：`collabApplyPolicy` 首次变更前完整备份 `permissionPreset + agentPreset`，`collabRestorePolicy` 精确恢复；失败、取消、未开始、重试、重开路径都会经 `releaseIdle`/清理路径恢复；派发时仍取发起者与目标的更严格交集。
- **旧子代理工具范围**：`legacySubagentAccessDenied` 规则改为——任何协作成员（当前或曾为成员 `formerMembers` 墓碑）都不允许旧 `subagent_*` 工具访问（含直属主会话），普通会话也不可经旧工具控制，只有真正的旧子代理/派生会话可被其父链访问。
- **等待问卷时停止**：`interruptRun` / `collabAbortTask` 先按目标会话 `cancelPendingInteractionsFor` 取消挂起问卷与审批（不影响其他会话，不自动批准），再 abort；问卷/审批/重试的进入与退出通过 `kind:"pending"` 运行时事件推送 `collab_update`，左栏待回答/待审批标签优先于协作运行标签。
- **新建首轮成员显示**：`collabCreateSession` 立即 `emitConversations` 并设置标题；左栏按 `sessionId` 合并运行实例与历史行（含 `convId` 合成行），首轮未落盘也能点击进入/右键补充/停止，落盘后按 sessionId/path 去重。
- **历史截断与预览**：`listSessions` 为项目内每条协作关系补齐父子两端摘要（即使都在 200 条之外）；左栏选中成员时按父级反查并保留所属根在 5 条预览内。
- **创建并发冲突**：`pendingCreates` 在合并前校验请求参数特征，同键不同参数立即返回 `INVALID`。
- **查看任务**：无任务时不显示入口；任务详情按 `taskId` 读取指令并通过结果接口按结果条目取正文（不取最新聊天回复）。

## 复验整改记录（第四轮）

- **写入者关闭后的旧副本**：AgentService 记录每个 SDK 会话最新的已确认 leaf（`sessionLatest`，在 `agent_end`、`message_end`、新开/重开与回滚时更新）；协作 `claimMemberWrite` 与个人发送 `preparePromptWrite` 均比对持有者 leaf：
  - 有最新 holder 时优先选择它并忽略陈旧副本；
  - 只剩陈旧副本时标记 `needsSync`，在取得写入权后由 `ClientSession.collabReloadFromDisk` 从持久化记录安全重载运行时（保留会话对象/ID/标题与终端，不重新解析完整历史），再投递/发送；重载失败则拒绝（不调用模型）并提示重新打开。
  - 回滚会更新 latest，后续旧副本重载到回滚后的分支，保留用户明确的分支/回滚语义。
- **成员个人预设按稳定 sessionId 持久化**：`<dataDir>/collaboration/v1/<projectKey>/member-prefs.json` 保存 `agentPreset / permissionPreset / presetLocked`（独立于任务状态与 revision）。
  - 用户显式切换预设/权限（`selectAgentPreset` / `setPermissionPreset`）与首轮锁定会记录；关联成员时捕获当前打开的会话预设。
  - 后台重开（`collabOpenSession`）和普通历史打开（`performSwitchSession`）都会先恢复成员个人约束，再与发起者/工作区/全局策略取更严格交集；任务结束恢复个人配置。
  - 实测覆盖：成员保持打开、关闭后重新派发、服务重启后派发、切换全局默认预设后再派发；模型请求工具列表与 UI 预设/权限检查均保持 reader + read-only + locked。

## 复验整改记录（第五轮）

- **发送期间切换会话**：`prompt()` 在入口固定目标会话对象与 SDK `sessionId`；异步写入门/陈旧重载结束后重新核对原会话仍在 `convs` 且 `sessionId` 一致，再从**原会话**取 `conv.session`（绝不从 `activeId` 重新取 `this.session`）。正文、附件构建（`session`/`cwd`）、插件工具同步都用同一目标；目标已关闭/被替换时取消投递、释放写入占用、恢复草稿并提示。`collabReloadFromDisk` 在异步等待/重建前后复核会话仍存在，避免给已移除会话留下孤儿 runtime。
- **成员个人设置恢复与防放宽**：
  - 自动恢复最近会话（`ClientSession.create`）在首次可用前恢复 `member-prefs.json`；首次附加 `wireClient` 前通过 create 选项传入读取器。
  - 只有在个人设置确实缺失、用户显式修改预设/权限或首次锁定且已有记录时才写入；打开成员/派发前先读取并应用最新已保存个人设置，再用旧实例值写回的情况被移除（解决另一窗口只改权限不发消息的场景）。
  - 读取 `member-prefs.json` 区分「缺失」与「损坏」：损坏时保留原文件并拒绝覆盖；已跟踪成员若设置文件损坏，派发返回 `STORAGE_ERROR`（不调用模型）、个人发送被拦截并恢复草稿、打开会话时 fail-closed 到 `reader + read-only + locked`。
- **插件工具同步**：多预设会话并存时按会话记录已注入工具集合，累计全集用于移除，避免停用插件后非 standard 会话把记录清空导致协作工具残留。
- 集成测试 `tests/collaboration-flow-test.mjs` 已扩展到 88 项，覆盖：异步重载中 `prompt + switch_conversation` 竞态、多窗口仅改权限、重启自动恢复最近成员、重启后主模型派发、损坏设置文件拒绝/保留/兜底。

## 独立子代理复验记录（第六轮）

- 由独立 pi 子代理（只读审查 + 临时目录自写复现脚本）对第四轮复验整改做了多轮验收：
  - 第一轮独立复验发现「多窗口仅改权限后旧实例直接发个人消息仍会回写陈旧权限」；已通过把预设锁定改到 `applySavedMemberPrefs` 之后、并以 `lockOnly` 仅更新锁定字段修复，并加入 `collaboration-flow-test` 回归。
  - 第二轮独立复验发现「`member-prefs.json` 合法 JSON 但条目级/字段类型/未知预设枚举损坏时会静默忽略并覆盖文件」；已将条目结构与预设白名单校验为损坏、拒绝覆盖并 fail-closed，同时补充 `state.json` 不可读时的 fail-closed 处理，以及临时文件清理路径修正。
  - 第三轮独立复验结论为通过：全量 vitest 276 文件 / 2819 通过、插件测试 151、flow 93、collab-test 13、typecheck/协议检查通过，独立复现脚本（损坏矩阵 198 项、E2E 41 项、forceReset 4 项）均通过。
- 独立复验后额外加固：未知预设字符串（`agentPreset`/`permissionPreset`）同样按损坏 fail-closed；读取损坏状态异常时按 corrupt=true 处理。

### 正常工作环境复验补充（P3 体验修正）

- 新建/添加成员成功后自动展开父会话；成员有进行中任务时隐藏「解除归属」（与服务端 BUSY 规则一致，先停止或等待再解除）。
- 左栏成员行状态优先级：待回答/待审批 > 个人会话运行中 > 进行中的协作任务（含重试/待处理）> 最近协作任务终态；成员完成任务后再发起个人对话时显示实时运行状态，不被旧的「已完成」标签遮住。

## 已知限制（V1 未覆盖）

- 成员独立置顶/归档前的解除提示、删除父级默认仅解除关系、分支/回滚后的结果失效判定、左栏跨项目归档/置顶的全部交互细节仍沿用现有基础行为，部分未专门实现。
- 左栏协作入口由宿主 LeftPanel 直接渲染（会话树 + 右键菜单 + 原生样式对话框），未通过 `contextmenu.session` 插件槽位注册，也未新增独立插件 client 页面。
- 尚未用真实浏览器自动化验证左栏 DOM 的树形渲染与拖动/置顶/归档交互（项目标识与协议层已由集成测试覆盖）。
- 尚未提供自动唤醒主模型、自动排队、多级协作、成员间互派、跨项目派发或自动 Git worktree。
- Playwright 浏览器验收、性能对比（T12）与真实模型链路（T01/T04/T08 的模型部分）未在本轮自动化测试中覆盖。
