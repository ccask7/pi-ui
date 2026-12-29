# 核心架构

> 改代码前必读。本文档覆盖快照驱动、协议单源、安全边界、主题切换、多对话并发等全局架构决策。

## 快照驱动

- **服务端是唯一事实源**：每次 SDK 事件后节流 60ms 推快照（`UiState`），浏览器只按快照渲染。重连只需重发 `get_state`。
- **增量快照（协议 v2）**：持久化消息内容不可变 + 对象引用稳定，`emitSnapshotNow` 用 O(n) 指针等同性遍历检测追加式增长——能追加则发 `snapshot_delta`（轻字段 + `appended` 尾部，baseRev 链），中途变更/截断/切会话/强制 resync 回落全量 `snapshot`。前端 reducer 按 rev 链合并，缺口触发防抖 `get_state`；背压下 delta 与 snapshot 同样可丢弃，丢包靠 rev 链断裂自愈。`get_state` 恒返全量。回归：`snapshot-delta-test`。**测试适配**：等「动作后快照」的测试必须同时接受 snapshot_delta（参照 conv-cwd/vision-bridge 的 rev 链合并写法）；连接后的首个快照恒为全量。
- **WS permessage-deflate**：WebSocketServer 开启压缩（threshold 16KB），大会话多 MB snapshot 线上传输降数倍；小消息（notice/心跳）不压省 CPU。
- **多标签页序列化共享**：emit 把同一消息对象发给客户端的所有 socket，index.ts 用 WeakMap 按对象身份缓存 stringify 结果——N 个标签页共享一次序列化，新 snapshot 即新对象自动失效。
- 序列化时**对象引用稳定**：`uiMessageCache` + 消息数组签名比对，消息没变就不重建数组，前端 `React.memo` 因此能跳过整条消息——**不要**破坏这个缓存（stable id、引用复用）。
- `UiState` 携带 `thinkingLevel`（当前生效）和 `availableThinkingLevels`（当前模型实际支持的级别，SDK 会把集合外的请求静默就近钳制——UI 只能启用这些，否则用户点"低/中"看起来"改不了"）。

### `message_delta` 实时增量通道

首个增量早于快照时，前端按助手消息初始化，取 `stream-<timestamp>` 中的有效时间戳用于定稿交接。`stream-0` 表示时间未知。同 ID 的快照已有元数据时沿用快照。临时消息经 `reconcileStreamingMessage` 校验时间戳和内容前缀后，只在 `MessageList` 的分页窗口内渲染一次。纯思考和工具步骤归入本轮工作记录，空首帧保留等待提示。

`message_update` 事件 → 只对**活动对话**推 `message_delta`（`conversationId` + 每对话单调 `seq` + `messageId = stream-<ts>`（与 `serializeStreamingMessage` 的稳定 id 一致）+ 实时 usage + 剥离 `partial` 后的 thinking/text delta）。它**不经 snapshot 通道**——`send()` 背压只丢 snapshot，增量永远可达，大会话不再因背压停更。前端 `applyMessageDelta`（`web/src/message-delta.ts` 纯函数、不可变——StrictMode 双调 reducer 会把原地 mutation 加倍）patch `streamingMessage` + `stats.tokens`；seq 缺口触发防抖 `get_state` 重同步；snapshot 权威收敛。

同时：delta 活跃期（1.5s 内有增量）snapshot 降为**事件驱动检查点**——agent_end / tool_execution_end 立即 flush，其余事件走 2s 兜底定时器（增量负责流畅度、快照只做边界校准）。单测：`tests/unit/message-delta.test.ts`。

### `tool_delta` 同协议

也带 `conversationId` + `seq`，与 message_delta 共享同一每对话单调序列（`conv.deltaSeq`）；前端按对话 Map 追踪 seq，仅活动对话缺口触发重同步（后台对话切回时 snapshot 收敛）。

前端先按对话 ID 隔离工具输出和结束状态，再按工具调用 ID 保留最新 200,000 个 UTF-16 代码单元，累计省略量独立存储。后台对话切回时由完整快照校正，关闭对话时释放缓存。连续增量快照仅用新增消息清理已完成的工具，空增量不检查历史。当前对话首次收到某个工具的事件时检查结果是否已落地，避免迟到事件重新创建缓存。

### 协议版本协商

`hello` 可带 `protocolVersion`，`ready` 回带服务端版本；前端比对不一致时显示持久刷新横幅（应用原地更新后「界面新的/WS 旧的」混跑防护）。常量在 server/ 与 web/ 各一份 protocol-version.ts，`check:protocol` 校验两份一致——改协议时必须同步 bump。

## 协议单源（types.ts 是 re-export shim，不再手工同步）

`server/protocol.ts` 是唯一事实源；`web/src/types.ts` 用 `export type * from "../../server/protocol"` 全量再导出（纯类型，构建时擦除），前端本地类型（FileContent/FileListing/ToolStatus）附在 shim 下方。

新增/修改任何消息：只改 `protocol.ts`，然后在 `server/index.ts` 的 `dispatch` switch 和 `web/src/use-chat.ts` 的 `onmessage` switch 各加一个分支。注意 protocol.ts 必须保持**纯类型导出**（不能加 const/function 等运行时代码，否则破坏 type-only 前提）；`npm run check:protocol` 守护这两个不变量。

左栏「插件」通过 `App` 的 `pluginsOpen` 在现有对话区内切换扩展包/技能/MCP 面板，不注册顶栏或右栏条目；对话组件仅隐藏、不卸载。原设置页的 pi 扩展包与界面插件统一迁入 `ExtensionsPanel` / `PluginsPanel`，在「插件」页签内按两组展示，后端安装、授权和执行机制不变；技能 UI 由设置页与该面板共享 `SkillsPanel`。MCP 使用只读 `list_mcp_servers` / `mcp_servers`（协议 v20），仅发送服务器状态与工具说明，不下发环境变量；`mcp.json` 热加载后广播刷新。

左栏「新建任务」先进入前端草稿，不立即创建会话或顶部标签；输入卡片外上方显示可编辑的项目选择器，正式会话不显示。首条消息通过 `new_task`（协议 v21）交由服务端依次完成目录切换、空白会话创建与 prompt 投递，失败时不回退到旧会话。

Windows 桌面安装版的「设置 → 通用 → 检查更新」通过 Electron IPC 手动查询 `ccask7/pi-ui` 最新稳定 Release；无启动、定时或后台请求。检查和下载分离，主进程缓存已验证的本仓库安装包信息，渲染进程不能传入下载 URL 或执行路径；下载完成后由用户再次确认启动 NSIS 安装器。

## 全局运行态（app-globals.ts：不逐层传 props）

`web/src/app-globals.ts` 是模块级单例 store，放「**整棵树都要知道**」的少量运行态：服务端身份/能力（整个连接内只变一次）+ 连接态与当前工作目录（低频变化，靠单字段订阅隔离）：

| 字段                           | 来源                                             | 谁在用                                                                         |
| ------------------------------ | ------------------------------------------------ | ------------------------------------------------------------------------------ |
| `tabs`（`PI_WEB_TABS`）        | `ready.tabs`                                     | 顶栏视图 tab 白名单（undefined = 全部）                                        |
| `appVersion` / `serverVersion` | `ready`                                          | TopBar 版本号                                                                  |
| `status` / `ready`             | useChat 的 reducer（`status` 动作 / hello+快照） | 左栏（能不能拉清单）、ChatInput（输入框能不能用）、TopBar / FooterBar 的连接点 |
| `cwd`（当前对话的工作目录）    | `chat.state?.cwd`                                | 左栏分组与「当前」标记、右栏路径拼接、全局搜索的当前项目标记、底栏目录选择器   |

写入点两处，都是单一来源、只镜像不复制：`use-chat.ts` 收到 `ready` 时写身份/能力（**在 dispatch 之前**同步落地，不闪一帧 `pi`）；另一个 effect 把 `ready` / `status` / `cwd` 镜像过来（值就是 reducer 里的真值，最多晚一帧 —— 对应默认值只会是「未就绪 / 未连接 / 空目录」，看不出来）。非 React 代码用 `getAppGlobals()` / `subscribeAppGlobals()`。

**读取规矩**：窄 props 的组件（`LeftPanel` / `RightPanel` / `ChatInput` / `GlobalSearchModal`）一律从全局读，不再要 prop；本来就吃整个 `ChatState` 的组件（`App` / `TopBar` / `FooterBar`）直接读 `chat.*`（自己就持有数据，没必要绕一圈）。两边的值来自同一个 reducer，不会不一致。

**订阅粒度**：只用一个字段时用 `useAppField("cwd")`（getSnapshot 只取一个字段，比较走 `Object.is`）—— `useAppGlobals()` 在任何字段变化时都会重渲染订阅者，只有确实要整对象时才用它。`cwd` 就是靠这条隔离的：切项目的通知只到真正读 cwd 的组件，不会把只读 `engine` 的组件也带上。

### 全局动作：`appSend`

发送器也放这里（下半部分）：`use-chat` 装配 `setAppSend(send)`，其他任何地方 `import { appSend }` 直接用 —— 它引用稳定、不进 state、不触发重渲染，所以不需要 hook。`web/src/App.tsx` 里因此不再有 `send={send}` 的逐层传参：对话框、弹窗、面板、插件视图、终端、SCM 全部自己取。

两点例外（故意的）：

- `LeftPanel` / `RightPanel` 的 prop 叫 **`panelSend`** —— 它们拿的是 App 的包装函数（顺手关手机抽屉的副作用），语义不同，不能换成全局发送器。
- **装配必须在 render 期间**（`setAppSend(send)` 直接写在 `useCallback` 后面，不是 `useEffect`）：子组件的 effect 先于父组件跑，放 effect 里装配会让「挂载即发请求」的弹窗（PiSetupModal / ModelConfigModal / TerminalPanel）在 `appSend` 还是空的时候调用而静默丢包。`send` 是 `useCallback([])` 的稳定引用，重复赋值无副作用。未装配/未连接时 `appSend` 返回 `false`（与 `send` 的既有语义一致）。

**两条纪律（否则会引入难查的渲染 bug）**：

1. **只放极少变化的字段**。`messages` / `state` / `settings` / `streaming` 这类快照流里的数据**绝不**放进来：`ChatInput` / `GoalBar` 等 `memo()` 组件靠「窄 props + 引用稳定」躲开流式重渲染，而 store 通知**绕过 `memo()`** 直接重渲染订阅者 —— 放错一个字段就是每个 token 重渲染一次输入框。
2. **快照引用必须稳定**：`getSnapshot()` 返回模块级 `cached`，只有 `setAppGlobals` 真正改了字段才替换对象并通知（数组按元素比、字段值相等则静默 return）—— 否则 `useSyncExternalStore` 会判定「快照每次都变」而无限重渲染。重连重放 `ready` 时靠这条不白刷一遍。

回归：`tests/unit/app-globals.test.ts`（合并语义/同值不通知/退订/回落）与 `tests/unit/question-dialog.test.ts`（组件测试改用 `setAppSend` 注入 + 记录发出的消息）。

## 安全边界

- **默认只绑 loopback**（`PI_WEB_HOST`，默认 `127.0.0.1`）：本地个人工具不暴露到网络；局域网/容器需显式 `PI_WEB_HOST=0.0.0.0`（docker-compose.yml 已内置，Docker 端口映射才能工作）。
- **WS 升级做 Origin/Host 同权威校验**（`server/index.ts` 的 `originAllowed`，`WebSocketServer({ noServer: true })` + 手动 `handleUpgrade`）：Origin 存在时其 hostname+**有效端口**必须与请求 Host 一致（浏览器里 `example-host:8445` 与 `example-host:9443` 是不同源）；非浏览器客户端（无 Origin）放行；`PI_WEB_ALLOW_ORIGINS` 白名单绕过（dev:server 已内置 `http://localhost:5173,http://127.0.0.1:5173`，反代场景自配）；`PI_WEB_ALLOW_HOSTS` 可选严格 hostname 白名单。**不要**加回「本地任意端口放行」——那正是提案要修的洞。
- **quiesce 准入控制**（`AgentService.quiesce/unquiesce`）：进入排空后**拒绝一切新工作**（新客户端 attach、新 prompt、编辑重问、会话恢复），已跑的回合跑完为止。
- **控制 socket**（`server/control-socket.ts`，`<dataDir>/ccui.sock`（Windows 上是命名管道 `\\.\pipe\ccui-<port>`））：本地进程可发 `{"cmd":"status"}` 取运行态、`quiesce` / `unquiesce` 控制准入；本 fork 不再有 CLI 子命令使用它，留给外部脚本/测试。
- **provider headers 不下发浏览器**（`models_config` 不再携带 `headers` 字段，可能含 Authorization/API key）：`saveModelConfig` 保存时若 config 无 headers 则保留旧值（`prevHeaders`）。`UiProviderConfig.headers` 已从 protocol.ts / types.ts 删除，前端没有任何地方编辑 headers（仅 apiKey 经独立消息 `set_provider_api_key` 走浏览器）。
- **内置服务商多密钥（不复制模型列表 + 纯名字通信）**：一个内置服务商（如 opencode/openai）可同时持有**多把 API key**，存于 `<agentDir>/provider-keys.json`（`{ <providerId>: { activeKeyName, keys:[{name,apiKey}] } }`），**模型目录始终复用该服务商的默认系统目录**，绝不复制进 models.json（`clone_provider` 只保留给程序化/测试路径，UI 已改为多密钥管理）。**安全**：前端**永远只拿到钥匙的**名字**（`ProviderKeyInfo={name,active}`），**原始 key 值 / 掩码片段（masked）一律不出服务端**——key 值只在添加时经 WS 上传一次落盘（同 auth.json）；`activate_provider_key`/`remove_provider_key` 都**按名字**寻址，服务端解析存储值。协议：`list_provider_keys` / `add_provider_key`（`{provider, apiKey, name?}`，名字自动去重）/ `activate_provider_key` / `remove_provider_key`，服务端回 `provider_keys`。**activeKey 与 auth.json + 运行时 override 同步**（`applyActiveKey`），切 key 后 `pushModels` 重推该服务商模型。前端模型下拉对多 key 服务商在左侧「供应商」栏**按 key 拆成多个条目**（供应商名在上、key 名在下，如 opencode 下 key1/key2 各一条，不拼接 `opencode-key2name`），**选中某 key 条目即只显示该服务商模型一次，点模型即切换激活 key** 再选模型——无需静态副本、始终最新；单 key 服务商仍显示普通单一条目。
- **内置服务商 OAuth（开放授权）登录**：`ProviderStatus` 同时下发 `supportsApiKey`、`supportsOAuth`、`oauthName` 与 `usingOAuth`，模型管理页和首次设置页据此只展示服务商真正支持的认证入口及对应账号名称。登录由服务端 `ProviderOAuthFlowManager` 驱动 SDK（软件开发工具包）的 `ModelRuntime.login`，浏览器只接收选择题、验证地址、设备验证码和进度；SDK 返回的访问令牌与刷新令牌不进入 wire 协议。每个流程使用 `flowId + promptId` 关联回复，可取消；活动流程留在 `ClientSession`，浏览器重连后通过 `provider_oauth_flows` 恢复当前公开状态。登录成功后 OAuth 凭据成为该服务商的活动认证，并清除各项目保存的 API key 选择，防止切换项目时覆盖；登出统一调用 SDK 的 `logout`。
- **token 反射防护**（issue #45）：`PI_WEB_TOKEN` 鉴权中间件里，`/api/health` 保持开放供探针，但 `Set-Cookie` 只在请求确实携带有效 token（`tokenOk(req)`）时才下发——匿名命中 `/api/health` 绝不反射真实 token cookie。回归：`tests/token-auth-test.mjs` 的「health does NOT leak pi_web_token」检查。
- **dev 兼容**：vite :5173 代理 /ws 到 :8788 时 Origin(:5173) ≠ Host(:8788)，靠 `PI_WEB_ALLOW_ORIGINS`（dev:server 内置）放行，勿删。

## 主题切换

- **机制**：`web/src/styles.css` 是**共享基线**（默认深色主题 + 全局布局，抽离出来只为方便复用，不是对主题的限制）；主题文件是**完整样式表**，可覆盖任何东西（`:root` 变量、任意选择器、布局改动、自带新 token 皆可——主题 link 后加载，在层叠中胜出）。选主题时前端注入 `<link id="theme-stylesheet" href="/themes/<id>.css">`（`web/src/theme.ts` 的 `applyTheme`，localStorage 键 `ccui:theme`，`main.tsx` 首帧前应用防闪烁）。唯一硬性要求：`var()` 引用的 token 必须在某处有定义（主题自带定义也算，见下“变量必须先有定义”）。
- **服务端**：`GET /api/themes` 列主题（`server/themes.ts` 的 `listThemes`），`GET /themes/:id.css` 发文件（`resolveThemeFile`，用户目录优先）。id 必须匹配 `ID_RE`（`^[A-Za-z0-9_-]+$`）防路径穿越。两个路由在 `server/index.ts` 注册于 SPA catch-all 之前（否则被吞返回 index.html）。dev 模式 Vite 需在 `web/vite.config.ts` 代理 `/themes`（已加）。
- **主题来源**：内置 `<pkgRoot>/themes/*.css`（随 npm 包分发，`package.json` files 白名单含 `themes/`）；用户自定义直接往 `<dataDir>/themes/` 丢 CSS 文件即可（id 冲突时用户覆盖内置）。`pkgRoot` 经 `resolvePkgRoot()` 向上找含 package.json 的祖先解析，dev(server/) 与 prod(dist/server/) 均正确。
- **浅色主题**：`themes/white.css`（显示名「白色」：纯白底 + GitHub 蓝强调）与 `themes/paper.css`（显示名「暖纸」：暖纸米黄底 + 赭石强调，护眼）与 `themes/mist.css`（显示名「雾蓝灰」：雾蓝灰底 + 天青蓝强调，冷淡风）与 `themes/sakura.css`（显示名「樱粉」：粉白底 + 樱粉强调，柔和风）与 `themes/md-preview.css`（显示名「紫晕」）+ `themes/cyberpunk.css`（赛博朋克）+ `themes/dazzle.css`（炫彩）+ `themes/vs-code-dark.css`（显示名「VS Code 黑」：VS Code Dark Modern 的 #1F1F1F / #181818 / #0078D4）+ `themes/vs-code-light.css`（显示名「VS Code 白」：VS Code Light Modern 的 #FFFFFF / #F8F8F8 / #005FB8）均由根目录脚本 `make-light-theme.mjs` 从 `styles.css` 的 `:root` 变量清单生成**纯调色板文件**（生成器读 styles.css 解析全部变量名，主题只覆盖差异值，输出完整 `:root` + 可选非布局 tail：white/paper/mist/sakura 带 `.hljs` 浅色高亮覆盖、md-preview 带 body 渐变 + chrome 透明、vs-code 黑/白带各自的高亮配色）。styles.css 新增变量后重跑 `node make-light-theme.mjs` 即自动同步进所有内置主题（新变量默认用深色值）。
- **主题显示名**：css 首行 `/* theme-name: 中文名 */` 即为下拉里的显示名（`listThemes` 读文件头 300 字节解析），缺省回退文件 id——文件名必须是 ASCII（id 校验 `ID_RE`），中文靠这个标记。第二行可选 `/* theme-name-en: English Name */`（英文 UI 用，无则回退中文名）；两行都由 `make-light-theme.mjs` 生成，手改主题文件头会被下次重跑覆盖——改英文名要改生成器。
- **面板收起/展开按钮对照色（issue #100）**：`.panel-collapse-btn` resting 态即带底色 + 边框（与窄屏顶栏 `.panel-toggle` 同级），前景/底/边框走专用 `--control-fg/--control-bg/--control-border`（默认取正文次级色而非 `--text-faint`），展开条 `.panel-rail` 加宽到 26px、图标套「药丸」底——在浅色/自定义主题下也不再隐形。主题可独立覆盖这三个变量；浅色默认值在生成器的 `LIGHT_DERIVED` 里。
- **聊天背景图/壁纸（issue #100）**：`--bg-image: none`（主题可写成 `url(...)` 自带一张）+ `--bg-image-dim`（`--bg` 压暗不透明度，默认 0.78）+ `--bg-image-blur`。`body.has-wallpaper` 时 body 全屏铺两层 fixed 壁纸：`body::before` 放图（cover 居中 + 模糊）/`body::after` 压暗；`.app` 抬 z-index 1 到壁纸之上，消息区/输入区透明直接见壁纸。**容器背景优先**：顶栏/底栏/左右面板背景是独立变量 `--topbar-bg`/`--statusbar-bg`/`--panel-bg`（默认 `color-mix` 半透明 → 壁纸从两侧与顶/底栏下透出），主题把某变量覆盖回实色（如 `var(--bg-elev)`）即关闭该区壁纸、设 `transparent` 即完全透图；统一透图率调 `--wallpaper-panel-alpha`（默认 62%，越小透图越多）。同层还有两类组件底板：卡片级 `--card-bg`（工具调用卡 `.toolcall`、快捷短语 `.quick-chip`、新对话提示词模板卡 `.empty-template`、展开条 `.panel-rail`、全部消息气泡 `.thinking`/`.bashblock`/`.skillcard`/`.attachcard`/`.queued-bubble`/`.retry-notice`）与控件级 `--chip-bg`（顶栏 `.chip`/`.tb-tab`/下拉菜单 `.dd-menu`、goalbar 收起态提示 `.goalbar-hint`、折叠钮 `.panel-collapse-btn`、代码面 `.codeblock pre`/`.termline`/`.toolcall-output pre`、工具参数块 `.toolcall-args pre`），默认同样半透明、共用 `--wallpaper-panel-alpha`，主题可单独覆盖回实色；整块聊天面板（`.main`：消息区 + goalbar / 问卷面板占的那一段 + 输入区）共用 `--msgs-bg`（同式半透明，气泡立在统一玻璃面上略实一层形成层次，覆盖回 `transparent` 恢复全透）。**只涂在容器上**：消息区 / 输入区 / goalbar / 问卷面板再各自上色的话，元素之间的间隙与列外区域会露裸背景 —— 浅色与壁纸主题下就是一条横跨整个面板、比聊天区差一档的带子（goalbar 一出现特别明显），所以 goalbar 与问卷面板不带自己的底色（只留边框与投影）；无壁纸时两层 `display:none`，且背景变量默认半透明叠在纯色上色差极小。输入框盒子 `--inputbox-bg` 默认与 `--chip-bg` 同式跟随 `--wallpaper-panel-alpha`。下拉弹窗（声音/语言/主题/模型/思考强度等 `.dd-menu`）背景走 `--menu-bg`：默认跟随 `--chip-bg` 半透，两个透明主题覆盖回 `var(--bg-elev2)` 实色保密集列表可读。终端视图读 `--term-bg`（xterm canvas + 容器）：默认实色不参与（终端可读性优先），半透明主题可覆盖成 `color-mix` 半透明随整体透图。内置「半透明」主题（`themes/translucent.css`）专配壁纸：`--wallpaper-panel-alpha: 45%` 整体统一容器色（顶栏/底栏/面板/卡片/控件/输入框全部联动）+ `--term-bg: color-mix(#0b0d12 45%, transparent)` 终端也透 + `--bg-image-dim: 0.72`，不配壁纸时观感偏暗属预期。「全透明」主题（`themes/transparent.css`）是极致版：`--wallpaper-panel-alpha: 0%`（全部 color-mix 表面 = transparent，含 `--term-bg`），只留边框与文字；文字靠压暗加重（`--bg-image-dim: 0.85`），尾段把实色 hover/浮动反馈（菜单项、折叠摘要、展开条、折叠键、复制键、滚到底按钮）统一改 25% 半透底保可用性，并再减一层代码面噪音：`--code-border: transparent` / `--code-pad: 0`（工具参数块 `.toolcall-args pre`、工具输出块 `.toolcall-output pre`、终端行 `.termline` 的边框与内边距）＋隐藏与卡头重复的终端图标 `.termline-icon`。代码面边框/内边距走 `--code-border`/`--code-pad`（默认 `var(--border-soft)`/`8px 10px`），卡片正文内边距 `--card-body-pad`（思考块 `.thinking-body` 与工具卡 `.toolcall-body` 共用 `4px 14px 12px`，保证同一条消息里两种卡片文字左缘对齐）。用户自定义地址存浏览器 localStorage（`ccui:wallpaper`，`web/src/wallpaper.ts`：URL 白名单 http(s)/blob/data:image/站内相对路径，内联变量覆盖主题，`useWallpaperEffect` 在 App 顶层应用并监听主题切换重算）， UI 在设置 → 消息显示（地址框失焦/回车提交，压暗/模糊滑杆即时预览；也可点「上传图片」选本地文件——复用粘贴图片管线等比缩 ≤1568px + 重编码为 data: URL 存 localStorage，上传失败/过大时行内提示；data: 图不回填输入框，下方缩略图即表示生效中，清除按钮同时清掉地址与预览）。
- **变量必须先有定义（幽灵 token 陷阱）**：`var(--x)` 引用一个全仓没有任何 `--x:` 声明的自定义属性，按规范是 guaranteed-invalid —— 整条声明在计算值阶段失效（不带 fallback 的 `background` 直接**没有背景**；`box-shadow` 连投影与聚焦光环一起丢；带 fallback 的静默用硬编码值，浅色主题下必是深色块）。`--bg-elev1`（正确名是 `--bg-elev`）全史未定义却被 10 处引用，goalbar 因此一直没有填充。新增/改名变量后跑 `tests/unit/css-tokens.test.ts`（静态体检：扫 `web/src` + `plugins` + `themes` + `web/index.html` 的每个 `var()` 引用，带 fallback 的也查；运行时注入的变量与刻意写的中性兜底在该测试的豁免表里登记并写明理由——新增豁免要一并写理由）。
- **终端跟随主题**：xterm 画布经 `web/src/theme.ts` 的 `buildTermTheme()` 读 `--term-*` 变量，主题切换时 `TermXterm.tsx` 监听 `ccui:theme-change` 事件用 `term.options.theme` 热更新画布；CSS 容器 `.term-main` / `.term-xterm .xterm-viewport` 用 `var(--term-bg)`，与画布自动融合。styles.css 改动后重跑 `node make-light-theme.mjs` 重新生成。
- **回归**：`theme-test.mjs`（端口 8937，隔离 data-dir）：列表/内置/用户主题、注入 link、浅色生效、刷新持久、用户主题可应用、回默认移除 link。

## 中央列几何（消息列与输入框永远等宽对齐）

- **唯一事实源**：`.main` 上的四个 token —— `--chat-pad`（列最小左右留白：桌面 20px / 手机 14px / 宽屏聊天列 260px）、`--chat-max`（列宽上限 860px；宽屏聊天列设成 `100%` 取消上限）、`--chat-rail`（提问导航条让位，桌面 48px）、`--chat-inset = max(--chat-pad, (100% - --chat-max) / 2, --chat-rail)`。消息列、输入框、goalbar、`/` 命令菜单、扩展问卷面板一律只用 `--chat-inset`（`.inputbar` 用它做左右 padding，子元素全是自适应宽度），**不允许**再出现 `max-width: 860px; margin: 0 auto` / `calc(100% - Npx)` 这类逐元素校正——两列等宽只是同一个值的两个使用点。
- **百分比基准**：`--chat-inset` 内含百分比，只在「包含块宽度 == `.main` 内容宽」的元素上使用（`.messages` / `.inputbar` / `.goalbar` / `.dialog-inline`）；fixed 浮层（文件预览的 markdown 缩放列、`/help` 面板）自成包含块，仍走定距写法。
- **滚动容器补偿**：`.messages` 带 `scrollbar-gutter: stable both-edges`，内容盒左右各被扣掉一条 gutter，所以它用 `padding-inline: max(0px, calc(var(--chat-inset) - var(--msgs-gutter)))`（外面那层 `max(0px, …)` 是防御：负 padding 会让整条声明失效、内容直接贴边）；`--msgs-gutter` 由 `web/src/scrollbar-gutter.ts` 维护——首帧前用与 `.messages` 同设置的探针给初值（必须 `overflow-y: auto` + `stable both-edges`，用 `overflow-y: scroll` 量到的是叠加层滚动条 0px，与实际占位宽度不符，这正是历史上「消息列比输入框窄 20px」的根因），`.messages` 挂载后改用真实元素实测并覆盖，窗口尺寸变化时再校一次。
- **长会话动态首屏窗口**：`message-window.ts` 只控制 `MessageList` 的渲染范围，不截断后端快照或 AI 上下文。切换会话后先挂载最后一个用户回合：`useLayoutEffect` 用 `.messages-content` 实际内容高度（扣除 `.messages` 上下内边距）同步补齐到可视区域后即提交首帧，额外约 0.75 屏缓冲由首帧绘制后的异步任务分批补充（卸载/切换/上滚立即取消）；用户上滚加载每次扩展两个完整回合。窗口起点用消息 ID 锚定，向上插入时以 `[data-lazy-id]` 消息为锚并按相对视口偏移补偿 `scrollTop`；`ResizeObserver` 监听内容高度变化（图片/代码/公式）同帧合并校正，滚动高亮/锚点捕获也合并到同一 rAF。搜索、问题导航与图片导出仍通过同一窗口扩展路径显示目标；已加载消息保持真实渲染，未加载前缀仅在搜索打开时扫描。导出目录改为按需构建，整条消息复制文本延迟到点击时计算，首屏不再全量跑 `useLayoutEffect`。
- **流式渲染**。以最后一个用户问题为界复用前面各回合的工作记录。最后一问尚无助手消息时，运行状态仍属于最近的助手回合。问题导航保留完整序号，只在已加载范围查询位置。导航按钮依赖问题、当前序号、尺寸、语言和跳转回调，正文增量无需重建。自动重试等待期间保留最后一份不带错误态的流式消息作为视觉内容，权威快照撤掉失败 attempt 时不让长回复塌缩并跳到顶部；新 attempt 到达或重试结算后立即恢复权威消息，临时错误仍不进入 UI 转录。
- **流式状态拆分**。`MessageList` 分别传递会话级生成状态 `isConversationStreaming` 与单条消息生成状态 `isMessageStreaming`：历史消息在会话生成期间仍可复制/导出，编辑重问、派生分支、回滚保留入口但禁用并提示等待；已打开的编辑重问框在会话进入生成状态后禁止提交（含 Ctrl+Enter）并保留草稿；正在生成的消息按原流式逻辑渲染并隐藏结构操作。聚合工作记录仍以 `turnActivity.streaming` 判断运行态。
- **当前回合边界与重试**：`activity-turns.ts` 以最后一条正式 user 消息为边界，历史工作记录始终结算；会话忙碌仅控制编辑/派生等操作。当前问题尚无助手时显示等待条，空首帧接管后只显示原 thinkingWait；自动重试按会话、正式 user entryId（缺失时用消息 ID）及助手检查点缓存真实展示的单份实时消息，权威落盘、切换、停止及新回合使缓存失效。已确认下一轮首增量可能早于正式 user 快照：遇到已结算的助手时临时作为未归属尾部展示，等权威边界接管，不制造新 user 或重激活历史。去重优先当前正式回合，同毫秒同内容的上一回合不应吞掉新帧；仅在确有更早时间且内容前缀匹配时保留旧帧抑制。明确 aborted/cancelled 优先于伴随错误，历史耗时不使用当前时钟伪造。
- **分支派生持久化**。`forkSession()` 对持久会话用独立 `SessionManager` 执行 `createBranchedSession()` 后直接复用该实例创建 runtime，不再按路径二次 `open()`。SDK 在分支尚无 assistant 消息时会延迟落盘，该实例仍保留完整上下文与父会话信息，首次助手回复后写盘；派生完成与延迟落盘后的列表刷新都会失效短期 session-info 缓存。
- **提问导航条让位**：`qn-rail` 钉在消息区右侧 14~38px，桌面（≥641px，rail 仅此时存在）恒定预留 `--chat-rail: 48px`，左右同时加 → 两列依旧等宽、左右边缘依旧对齐；主列够宽时（居中留白 > 48px）`max()` 取原值，宽屏观感不变。恒定预留而非「有 rail 才预留」是为了避免第一条消息发出、rail 出现时整列突然缩 28px。
- **回归**：`tests/message-pagination-test.mjs` 验证上翻、跨页跳转、搜索和导出预览。`tests/chat-column-align-test.mjs`（多视口 × 宽屏聊天列开关 × 手机，逐一比对 `.msg` / `.msg-text` / `.retry-notice` / `.inputbox` / `.goalbar` / `.slash-menu` / `.dialog-inline` 的左右边缘与宽度，并断言 rail 不压消息列）。

## 左栏会话导航

协议 v36 为 `sessions` 增加所属项目 `path`。它与 `project_sessions` 都写入按规范化路径索引的 `projectSessions`。旧服务端未标项目的历史响应会被忽略，展开目录仍通过 `list_project_sessions` 订阅。左栏、协作候选和插件的历史入口都按项目取数。未收到历史和已收到空历史分别显示加载中和无记录。

`web/src/session-list.ts` 按项目和 SDK 会话 ID 关联历史、置顶与运行实例，缺少 ID 时用规范化文件路径匹配，无路径行可用实例 ID。全局置顶序列决定位置、顺序和操作，收到置顶变更前保留原区域。协作成员在父会话存在时收进协作面板。置顶区整体只截取一次预览。

新建运行实例时，服务端记录 SDK 已分配但尚未写入的文件。首次列入历史前通过 `pendingHistorySince` 提供稳定的活动时间。历史接管或归档后清除此标记，打开的会话可留在顶部标签栏。左栏和标签栏同时识别路径与实例 ID 两种等待目标，保留已确认选中状态。确认前点回原会话时，优先按已保存的路径重新请求，避免原实例被释放后无法返回。

运行 `node tests/left-panel-navigation-test.mjs` 可用临时构建、隔离数据目录和本地模拟模型做浏览器复验。

顶部保留搜索、新建任务和插件提供的导航，底部左侧是设置，右侧是插件和归档图标，悬停可查看名称。默认宽度为 252 px，保留用户已有的宽度。小于 220 px 隐藏时间，220–279 px 使用简写，280 px 起显示完整时间。鼠标悬停或键盘聚焦时显示置顶、归档操作，归档后 5 秒内可撤销。

置顶区最多占左栏高度的 35%，与项目列表独立滚动。每组默认展示 5 条，必要时用第 5 个位置展示当前会话。分支父会话与子会话都是独立历史项，不再按 `parentSessionPath` 隐藏父会话（`parentSessionPath` / `forkFrom` 元数据仍保留）；搜索命中较早会话时，服务端在 200 条上限内保留当前项，仍过滤归档。仅切换会话时定位，后台更新保留用户的滚动和折叠操作。同一标签页刷新会恢复展开更多的状态和两个滚动位置。

会话行复用 `conversations` 更新，按等待问卷或审批、运行中、失败、后台完成未读的顺序显示。`sessionActivity` 仅在当前运行实例内记录，进入会话清除未读，新一轮开始清除旧标记。

## 多对话并发

会话创建、恢复历史、切项目、切预设、常规设置推送以及打开工具设置页都不会探测 LSP 依赖：工具开关只表示用户保存的启用意愿，会话按配置与 Agent 预设决定 LSP 工具是否对 AI 可见。依赖检查只在工具设置页按需异步进行（`check_lsp_availability` → `lsp_availability`，仅回请求连接，cwd 固定取该连接当前授权目录；项目 `node_modules/.bin` 优先、再查 `PATH`，异步文件查询、并发受限、命中即停、单次约 3 秒超时，同项目并发复用一个进行中的 Promise，不缓存完成结果、不启动候选进程、不回传路径或异常信息）。实际调用 LSP 工具时才按文件语言定位候选命令并启动；已开启但缺少依赖时工具仍对 AI 可见，调用返回缺依赖与安装建议。`patch` 工具的诊断追加仅在所属运行实例当前活跃工具集包含 `lsp` 时执行（不向共享池中已有实例同步文件，也不关闭其他会话正在使用的共享进程）。

同一项目的不同会话并行运行时，本窗口和其他窗口都不弹出并行通知。默认开启的 `parallelReminderEnabled` 只向 AI 提供隐藏的文件冲突提示。左栏仍显示运行状态，同一会话文件的跨窗口并发写入保护始终生效。

- 每客户端 `convs: Map<convId, Conversation>`，**每个对话一个独立 `AgentSessionRuntime`**：`new_chat` 新建 runtime + 新 session 文件（旧对话继续在后台跑，不中断）；`switch_conversation` 只换 `activeId`（不碰其他 runtime）；`runtime`/`session` 访问器指向当前活动对话。**对话按项目归属**：`conv.cwd` 即所属项目，每个项目各自的活动对话互不干扰。
- **`set_cwd` 不再重建当前对话**——改为切到目标项目自己的对话（该项目最近活动的那个；没有则新建一个并恢复该项目最近的持久会话）。
- **「运行的对话」列表生命周期**（每个对话 `listed` / `promptedSinceActive` / `lastActiveAt` 三字段）：
  - 入列：活动对话**正在流式输出时**被挤到后台（new_chat / switch_conversation / set_cwd，**跨项目切换同样入列**）→ `listed=true`；
  - 留在列表：后台跑完不移出（用户可能还没看结果）；**还有“用过”的存活 PTY 的对话也留在列表**（终端里可能有仍在跑的任务），但**已退出、仅保留输出的终端不阻止移出**——AI 结束且终端全部跑完后切走，`removeConversation` 顺带 `killAll()` 关闭残留终端并从列表消失（`openTerminals` 传 `terminals.countBlockingLive()`，只统计存活且用过的 PTY——**没动过的空 shell（点开终端 tab 自动建的那个）不算**，切走/✕ 移出时随对话一起释放，不拦截）；
  - 移出：仅从历史打开且未发送过新消息的对话，切走时 `displaceActive()` 返回它，`removeConversation` 释放 runtime（会话已持久化，历史列表仍可恢复）。已在当前运行实例发过消息的对话，即使切回后没有继续发问，再次切走仍会保留。**子代理豁免切换关闭**：活动的是子代理时切走永远保留（`listed=true`，`displaceActive()` 返回 null）——点开看过就切走也不释放，后台任务继续跑；清理走显式动作（单条 `dismiss_conversation` / 右键批量 `dismiss_finished_subagents`）。
  - **展示口径 vs `listed`**（issue #140）：左栏推什么由 `shownInRunningList()` 决定 = `listed` **或** 「当前对话 + 已经有内容」（有消息，或已被首条提示词命名——命名与首条消息同一时刻，`prompt()` 里那个 rename 块顺手 `emitConversations()`；`agent_start` 再补一次让「流式中」绿点立刻亮起来）。空白新对话仍不入列（防连点「新建对话」堆出一排空条目）。这是**纯展示口径**：`listed` 的语义、以及 `displaceActive` / `shouldRetainActive` / `MAX_OPEN_CONVERSATIONS` 那套「什么算运行中」的规则完全不变（换走时该释放的仍然释放）——所以当前对话那一行的 ✕ 必须按同一口径判定（`dismissConversation` 的「不在列表里就 no-op」用的是同一个函数），否则会出现「行在、点 ✕ 没反应」。回归测试：`tests/running-list-test.mjs`（零 token mock 模型）+ `tests/panel-layout-test.mjs`（真浏览器：区标题/「当前」样式/流式绿点）。
  - 关闭父对话连带提示：`dismiss_conversation` 带 `withFinishedSubagents=true` 时连带关闭该对话下已结束的子代理（传递后代，与批量口径一致；active 的跳过）——只关不运行的：运行中的后代不受影响，关完后若还有后代剩下父级暂留并提示；只有运行中的后代时拒绝。不传 flag + 存在已结束子代理后代时拒绝并提示。前端：父行有子代理后代时 ✕ 点一次展开两个选项——「仅关已结束（{n}）」（= 按行批量 `dismiss_finished_subagents`，父级保留）/「强行全关」（`force=true`，见下）。
  - 强行关闭 `force=true`：中止自身运行（如在跑，`interruptRun`）+ 中止全部子代理后代（运行中的也停，`stopSubagent`）再整体移出；终端/审查/后台唤醒等保留态一并放行。active 对话也可关闭（`vacateActive`：优先切到其他已列出对话，否则新建一个再移）。无子代理时：force 只放行 active/终端限制，运行中仍拒绝（单 runtime 无法单独 abort，请先点停止）。前端：所有行（含选中/运行中）都显示 ✕；无子代理的运行中行两段确认强行关闭（`dismissStreamingConfirm`）；行右键菜单同样有两个选项（`forceDismissConversation` 两段确认）。
- 上限 `MAX_OPEN_CONVERSATIONS = 8` **按项目计，且只计普通对话——子代理（`isSubagent`，inMemory 后台任务）不占位、不被拦截**，超出时 new_chat / switch_session 发 warning notice。
- 所有对话共享**一个 ModelRuntime**（首个对话创建时播种，`makeRuntimeFactory` 传入复用）——顶栏换模型对全部对话生效。**消息序列化缓存（msgIds/uiMessageCache/签名）按对话隔离**：两个对话可能产生相同的 (role, timestamp) 键，共享会串号。
- **项目切换记住 {模型, key} + 全局默认模型**：`client-state` 持久化 `projectModels`（cwd→"provider/id"）与 `projectProviderKeys`（cwd→provider→keyName）。**选模型即刻保存**（`setModel` → `rememberProjectModel`，不等一次问答——SDK 只有存在 assistant 消息后才把 `model_change` 落盘，否则新对话选完模型就切走会丢）；**切换项目/会话时恢复**（`restoreProjectModelForCwd` + `restoreProjectProviderKeysForCwd` 于 set_cwd / switch_conversation / switch_session / ClientSession.create），新对话也会套上该项目上次的 {模型, key}。模型/密钥被删时恢复静默跳过。**全局默认**（`defaultModel` + `defaultProviderKeys`，存 `__settings__` 全局键、全客户端共享）：模型下拉底部「☆ 设为全局默认」把当前模型（含当时 key）记成全局默认，行上 ★ 标记；无项目记忆的新项目回落到它（`set_default_model` / `clear_default_model` / `default_model` 推送，attach 即推；pi 引擎专有）。回落链：项目记忆 > 全局默认 > SDK 默认；key 同理（`restoreKeyForModel` 先项目 pin 再全局 pin）。删 key 时全局引用同步改指（`repointDeletedKeyInDefault`）。回归：`tests/unit/default-model.test.ts`。
- `snapshot` 带 `conversationId`；`conversations`（ServerMessage）推**全部项目已入列的对话 + 当前对话（有内容后，见 `shownInRunningList`）**（前端按 `cwd` 分组显示，当前项目不显示组标题）+ `activeId`（activeId 只在还是个空白对话时才不出现在列表里）；`switch_conversation`（ClientMessage）**可跨项目切换**——切到其他项目的对话时同步切换工作区，补齐 `set_cwd` 的副作用（文件树/会话历史/项目顺序/命令目录/onCwdChanged 钩子）。
- `switch_session`（恢复持久会话）会为目标会话创建独立 runtime，再按上述生命周期把当前对话移到后台；若目标会话已在运行列表中则直接复用其 conversation，绝不因打开历史记录中断当前生成。回归测试：`tests/switch-session-background-test.mjs`。`edit_message` 在**当前**对话内 fork；`dispose` 遍历销毁全部对话；attachSink 重连时补推 conversations。
- **切换并发与即时反馈**：前端用 `pendingSessionPath` / `switchRequestId` 在点击时先标记目标行（`.pending`，约 120ms 后淡入 spinner），但 `activeConversationId` 保持服务端已确认值直到带 `switchAck.requestId` 的最新权威快照到达；旧请求的迟到快照直接丢弃，连接断开清理等待态。等待确认期间输入框禁止发送，避免消息落入未确认的旧/新会话。服务端 `switchSession`/`switchConversation` 按客户端串行排队并使用单调导航序号跳过已过期请求；打开 runtime 后若已被更新请求取代则立即 dispose、不提交 active。`snapshot` 带 `switchAck`（`ok=false` 时恢复原选中态并保留旧快照）。回归：`tests/unit/switch-state.test.ts`、`tests/switch-navigation-order-test.mjs`。
- **图片引用化与按需加载**：客户端 `hello.imageRefs` 协商通过后，快照/增量里的历史 `UiImageBlock` 投影为连接+会话+图块版本绑定的 `imageRef`（保留 mime/尺寸），通过 `get_image` 按需取回（服务端并发/字节/队列有界，大图有界分块，切换/断开撤销）；前端仅视口内自动加载，共享字节上限 LRU + Blob URL 释放策略，编辑重发/导出显式还原原始字节，旧端保持 `dataUrl`。详见 `docs/architecture-attachments.md`。
- **会话列表轻量摘要缓存**：`pushSessions` 先按实际会话目录（默认每项目目录或 `PI_CODING_AGENT_SESSION_DIR` 共享根）做内存目录指纹（文件名/dev/ino/size/ns mtime/ctime，不读正文）；目录不变直接复用不含 `allMessagesText` 的轻量摘要，未变化刷新零正文读取。新增/删除/外部追加/替换时回退权威 `SessionManager.list()` 全量刷新（不复制 SDK 解析逻辑），读前读后指纹不稳再重读；stat/权限/解析异常禁用该缓存并走原 SDK。SDK 对仍存在但暂时截断/半写的 JSONL 可能静默返回空表或过滤条目：若此前有效的文件仍在磁盘上却从结果消失，则保留其最近有效摘要、不写入新指纹缓存并允许重试；真实删除全部文件才更新为空表。全文搜索始终走权威 `SessionManager.list()` 读取 `allMessagesText`，不复用轻量摘要。
- **消息序列化缓存身份**：同一毫秒、等长但内容不同的图片/附件消息不能共用缓存；缓存键使用会话内稳定的消息对象身份 token（不哈希全量图片），避免返回上一张图片对象。
- **Markdown 跨会话缓存与渐进渲染**：`web/src/markdown/` 提供容量受限 LRU（默认 200 条 / 32 MiB 估算上限）缓存已完成 Markdown 的元素树，缓存键含内容指纹、`rawHtml`、`hardBreaks`、高亮/管线版本与渲染配置，命中时还比较完整原文（原文计入 32 MiB 容量估算）以防哈希冲突串内容；流式 `StreamMarkdown` 显式 `cache=false`。超长历史正文按 Markdown 顶层 AST 节点边界切块并用 `scheduleIdle` 分批补渲染，分块结果同样进入带完整原文校验的有界缓存，跨会话重新挂载不再重复 AST 分块；含引用链接/脚注/链接定义等文档级语法时整体回退完整解析（搜索/导出时也强制完整渲染）。开发性能追踪（`?perf=1` 或 `localStorage ccui:perf-switch=1`）记录 T0–T7、首屏填满时间/内容高度比、服务端耗时、长任务、消息/快照/挂载数量与缓存命中率；默认关闭。回归：`tests/unit/markdown-cache.test.ts`、`tests/session-switch-perf-test.mjs`。
- 前端：左栏「运行的对话」区（≥1 个时显示，活跃高亮 + `当前` 副标签、流式绿点；空白新对话不显示该区），MessageList 以 conversationId 为 key 强制切换重挂载。跨项目分组见 `web/src/conv-groups.ts`（纯函数 + 单测）：**当前项目那组不显示组标题**，判定以「当前对话在哪个组」为准（`currentCwd` 只当回落）——`conversations` 推送先到、带新 cwd 的快照后到，只按 `cwd` 判定会让当前项目在切换那一帧被当成「别的项目」而闪一下项目名（bin 浏览器逐帧回归 `tests/conv-group-flash-test.mjs`）。

### 会话归档与置顶

删除或调整归档时，归档与置顶列表共用本次操作的一次全局扫描，均为空时跳过扫描。两类列表仍可单独刷新，分别按修改时间和置顶时间倒序排列。项目历史按会话根目录和项目路径合并进行中的读取，保留原有单条 3 秒缓存，读取失败后允许重试。一次项目列表刷新共用归档和置顶信息。删除等操作使旧读取失效，旧结果不能覆盖新列表。

## 其他桥接

### 工具结束实时状态（`tool_status`）

服务端 `onEvent` 监听 `tool_execution_start/end`（AI 调工具路径，注意区别于 `bash_execution_update`——那是 `!cmd`/终端直接执行路径专属）。`tool_execution_end` 触发时立即推 `tool_status`（conversationId/toolCallId/toolName/isError/exitCode/durationMs），**先于** toolResult 快照落盘——浏览器 tool 卡片随即从「执行中」切到「已结束 · 等模型 · 耗时」，一眼区分「命令还在跑」vs「命令完了在等模型响应」。bash 工具的 details 不带 exitCode（成功时返回 truncation 信息，失败时错误文本含 `Command exited with code N`），服务端从错误文本正则提取；`tool_execution_start` 时刻记在 `conv.toolStartTimes`（按对话隔离）算真实执行耗时。前端 `toolStatuses` Map 在 toolResult 落盘（snapshot prune）后清除，回落到权威的 toolResult 状态。

### 工具挂死看门狗

每个 `tool_execution_start` 都会为 toolCallId arm 一个看门狗 timer（**优先取设置面板「工具」页的 `ClientSettings.toolWatchdogTimeoutMs`**（分钟，0 = 禁用，逐 run 实时读取、无需 reload）；未设时回落环境变量 `PI_WEB_TOOL_TIMEOUT_MS`（毫秒），再回落默认 20 分钟）——超时仍在跑就 `session.abort()`（杀进程树）+ warning notice，`tool_execution_end` / `removeConversation` / `dispose` 都会清掉对应 timer。**若工具调用自己显式声明了更长的超时**（目前只有 bash 的 `args.timeout`，秒），看门狗自动顺延到 `max(基础值, 工具超时 + 5s)` —— 否则 AI 传 `timeout: 5400`（90 分钟）也会被 20 分钟的看门狗联同整轮对话一起剁掉。恢复重建 + 重绑会话（同一 conv 记录，UI 不掉线）；看门狗超时也走同一 `interruptRun`。**只停止运行，不碰后台服务**——那些由「后台任务」面板单独管理。回归：`tests/unit/tool-watchdog.test.ts`。

**豁免 `ask_user_question`**：问卷阻塞等的是「人类回答」，不是挂死的工具——arm 前按工具名跳过（`tool_execution_start` 里 `event.toolName !== ASK_USER_QUESTION_TOOL_NAME`）。它的收场自有路子：用户回答/取消、会话 dispose（`cancelPendingQuestions`），**不限时**（提问桥自带 10 分钟超时，前端显示倒计时）。同理，问卷挂着也不算「失联」——stall 检查（`startStallTimer`，默认 180s 无 SDK 事件告警）对 `isWaitingOnUser(conv.id)` 的对话跳过。回归：`tests/question-bridge-test.mjs`（`PI_WEB_TOOL_TIMEOUT_MS=2000` 挂着不答超过阈值仍不终止）。

### 审批三档放行与自定义规则库

人机协同审批（`tool_approval_pending`）原先只有「批准 / 拒绝 / 修改并放行」三个单次选项，同一类高危操作反复出现时每次都要点。现在的审批系统分为**规则评估引擎**与**放行策略**两个层次：

#### 1. 自定义规则库与匹配引擎（`<dataDir>/approval-rules.json`）

规则由 `server/approval-rules.ts` 的 `ApprovalRulesStore` 持久化，所有客户端全局共享。规则在设置面板「审批规则」页可视化编辑与排序，按列表顺序自顶向下匹配，首个命中生效：

- **适用工具**（tools）：支持单工具（如 `bash`）、多工具组合（如 `["write", "edit", "edit_soft"]`）或通配 `*`；
- **检查字段**（field）：`command`（命令字符串）、`path`（目标文件路径）、`params`（完整参数 JSON 字符串）；
- **匹配模式**（match）：
  - `regex`：大小写不敏感正则表达式匹配；
  - `glob`：路径通配符（支持 `*` 单段、`**` 跨目录跨段，统一归一化正反斜杠）；
  - `contains`：包含子串匹配；
  - `prefix`：前缀开头匹配；
  - `outside_workspace`：工作区外写入越界检测（基于当前工作区 cwd 与额外 roots 物理路径判定）；
- **命中动作**（action）：
  - `ask`：触发人机协同审批（弹窗让用户决定，支持就地编辑参数与允许同类）；
  - `deny`：直接拒绝阻断执行并向模型回传错误（不弹窗、不产生待审批 pending）；
  - `allow`：免审直接放行（白名单，跳过后续规则与内置检测，直接执行工具）。
- **内置规则转化**：原硬编码的 10 项内置高危检测（`rm -rf`、Windows `del /s /q`、磁盘格式化、破坏性 Git、危险 `chmod`、系统目录重定向、敏感配置 `.env`/SSH/Shell 以及越界写入）全部转换为默认内置规则（`builtin: true`），用户可自由停用、调整动作或一键恢复默认。

#### 2. 三档放行策略（运行时快速免问）

门禁统一在 `ClientSession.askApproval` 入口（纯函数 `approvalSuppressionReason(policy, enabled, categoryId)`，`server/tool-approval.ts`，单测 `tests/unit/tool-approval.test.ts`）：

1. **全局关**：设置 →「工具」页的「工具执行审批」总开关（`ClientSettings.toolApprovalEnabled`，默认开，纯运行开关不进预设）。关掉后一切审批都不弹——内置高危检测直接放行、插件 pre guard 的 `ask` 也按放行处理（`withToolGuard` 的 `ask` 分支只改 `needApproval`，最终都经 `askApproval` 定夺）；开关被关掉的那一刻，挂着的待审批项由 `autoApprovePendingApprovals` 全部按批准放行（不让人对着弹窗干等）。
2. **本对话全部允许**（弹窗按钮，`tool_approval_response.scope = "all"`）：该对话后续任何高危操作都不再询问。
3. **本对话允许同类**（弹窗按钮，`scope = "category"`，仅在本次命中规则档位时出现）：只放行同一档位。档位 = `UiApprovalCategory{ id, label, labelEn }`，id 稳定不许改名：`bash.rm-rf` / `bash.win-del` / `bash.disk` / `bash.git-destructive` / `bash.chmod` / `bash.system-redirect` / `file.sensitive.env` / `file.sensitive.ssh` / `file.sensitive.shell` / `file.outside-workspace` / `plugin:<pluginId>`（插件 pre guard 的 `ask` 按插件分档）。无档位的拦截（自定义 reason）只受前两档影响。

**策略挂在哪**：`Conversation.approvalPolicy = { allowAll, categories: Map<id, UiApprovalCategory> }`，**仅内存**（不落 client-state），且挂在对话对象上而不是 ClientSession——手动过户搬的就是对话本体，策略跟着走；重启服务 / 新对话即恢复询问。记住后同对话内**已被新策略覆盖的其它待审批项一并放行**（`approveCoveredPending`），并给一句回执 notice。

**撤销**：设置 →「工具」页列出当前对话已记住的放行（`UiSettingsState.approvalPolicy`，服务端 `approvalPolicyState()` 现取），逐条「撤销」走客户端 `set_approval_policy`（`allowAll` 赋值 + `categories` 作保留名单整体替换；纯内存态，不走 `set_settings`）。弹窗本身在策略生效后就不再出现，所以撤销入口必须留在设置里。

回归：`tests/approval-policy-test.mjs`（协议面：开关持久化 / 策略推回面板 / 垃圾消息 no-op）、`tests/approval-rules-test.mjs`（自定义规则协议面）、`tests/unit/approval-rules.test.ts`（匹配引擎单测）、`tests/unit/tool-approval.test.ts`（档位与三档判定）。

### 待答问卷进快照（重连恢复对话框）

`question_pending` 是即时通道：只推给「提问那一刻在线」的连接，刷新页面 / WS 重连 / 新标签页都收不到那条历史消息，而服务端还在阻塞等人回答——面板会凭空消失（`DshQuestionDialog` 没有别的入口）。因此待答问卷同时挂在快照上（`UiState.pendingQuestion`，标准引擎按对话过滤：`pendingQuestionForSnapshot()` 只带当前对话的那张，切回原对话会重推快照；提问桥是 runtime 级的，不分对话）。前端 `use-chat.ts` 收到 `snapshot` / `snapshot_delta` 时用纯函数 `web/src/pending-question.ts` 的 `resolvePendingQuestion` 决定面板去留：快照有待答问卷就恢复（已答过的 id 跳过——回答消息与在途快照会交错），但只有「由快照恢复出来的」面板才接受快照收起（避免一张回答之前的旧快照把刚由即时通道弹出的面板闪掉）。单测 `tests/unit/pending-question.test.ts`。

### 后台任务列表

bash 工具执行前后各拍一次监听快照（`snapshotListeningPorts`，Windows netstat / POSIX lsof），diff 出的新增 LISTENING 进程记入 `bgServers`（端口→pid→since→name，name 经 `lookupProcessName` tasklist/ps 尽力获取），启动后 notice 提示「可在顶栏「后台任务」里单独停止或全部关闭」；**列表按客户端持久**（ClientSession 字段，非对话级）——对话结束/切换/断线重连都不消失（attachSink 重推 `bg_servers`），只有任务被停或进程自行退出才移除（30s 定时器 `refreshBgServers` 重新对端口快照，port+pid 都匹配才算还活着，静默剔除死项）。

**误报过滤**（`BgServerTracker.filterAgentSpawned`）：端口 diff 只是候选，还需通过 `shouldTrackBackgroundServer` 判定才记入——① 进程名命中黑名单 `NON_AGENT_PROCESS_NAMES`（WeChat/QQ/Telegram 等桌面软件）直接跳过；② 一次 PowerShell CIM / `ps -Ao pid=,ppid=` 批量拉全量父子映射，沿父链回溯：撞上服务器进程（`process.pid`）或本次 diff 出的其他新 pid（bash 留下的中间层）→ 记录；完整回溯到系统根（pid 0/1）未命中 → 桌面软件自启（如自己开的 Chrome，父链是 explorer），跳过；断链（父已退出/reparent）→ 保守记录。**Chrome 不进黑名单**：Playwright 等由 AI 拉起的浏览器父链能回溯到服务器进程，与用户自开的 Chrome（父链 explorer）区分开。

协议：`bg_servers`（ServerMessage，推送全量列表）/ `kill_background_server`（按端口停单个）/ `kill_background_servers`（全部关闭，`killAllBackgroundServers` 对每个 pid `killPidTree`，Windows `taskkill /F /T`）/ `list_bg_servers`（面板打开时请求刷新）；前端 `BgTasksModal`（每个任务行「停止」+ 底部「全部关闭」「刷新」，空列表有占位文案）。

### 只停止 bash 命令（对话继续）

bash 工具卡片运行中显示「停止」→ 发 `{ type: "abort_bash" }` → `ClientSession.abortBash()`。服务端用 **killable bash 工具**（`makeKillableBashTool`，经 `customTools` 按 name 覆盖 SDK 内置 bash）：执行时把自己的 AbortController 注册进客户端级 `bashKills` 集合，abort 只杀这些 controller → bash 子进程进程树被杀（工具抛 "Command aborted"，被 agent-loop 捕获成工具错误结果）→ **agent run 与对话继续**；与 SDK `session.abortBash()`（只对扩展 `executeBash` 路径有效，agent 工具路径无效）不同，这里对对话中的 bash 工具调用真实生效。

命令被中止时 SDK 会把**终止前已输出的内容拼接进工具错误结果**（AI 能看到输出 + "Command aborted"）；随后 `abortBash()` 再 `sendUserMessage` 注入「用户手动停止」提示，让 AI 明确知道是用户手动而非失败。

### 独立宽松编辑工具 edit_soft（不覆盖内置 edit）

内置 `edit` 要求 oldText 与文件恰好匹配（含缩进/空白）。对缩进非语法意义的语言（如 JS/JSON），模型给出的 oldText 常与文件差几个空格/制表符而导致编辑失败。ccui 经 `customTools` 注入一个**不覆盖**内置 `edit` 的独立工具 `edit_soft`（`server/edit-soft-tool.ts`）：先用精确子串匹配，失败后按「逐行核心（trim）序列一致」做宽松匹配（忽略行首/行尾空白差异），命中后**整行原样写入 newText**（缩进即最终缩进）。仅唯一匹配才写，重叠 edit 报错，并参与同一个 per-file 变异队列（`withFileMutationQueue`）。

**多 edit 必须按位置排序再逆序应用**（`applySoftEdits`）：所有 edit 都相对同一份原内容定位，得到各自的 `start/end` 后要**先按位置升序排**、再逆序套用，左侧偏移才稳定。早期实现漏了排序，直接按 edits 的传入顺序逆序应用 —— 模型若把靠后的 edit 写在前面，后面的替换先改变长度，前面的偏移随即串位，写出错乱内容（历史 bug：`protocol.ts` / `use-chat.ts` / `ChatInput.tsx` 被写坏）。内置 `edit` 同样是先按 `matchIndex` 排序（`edit-diff.js`），此处对齐。回归测试覆盖全部 6 种排列。

**非法片段防御**：宽松匹配要求 oldText 每行都是完整行。（a）精确命中若跨多行却首/尾未落在行边界（如 `a);\nfoo(`），直接子串替换会吃掉行首/行尾残留写出粘连内容（`foo(z();b);`）→ 拒绝并提示按整行给；（b）宽松阶段整块对不上、且首/尾行只是某行的一部分时，报「片段」错而非笼统的「找不到」；（c）单行片段（如 `b();`）不改行结构，照旧支持。

开关走统一工具管理（`server/tool-manager.ts` 的 `disabledAgentTools`，默认关）：关闭时该工具从活跃集移除（`applyAgentToolsGating` 经 `setActiveToolsByName`，与终端/子代理工具同一机制，live 生效无需 reload），不会出现在 Available tools 段。无该工具时，设置面板无「工具」分区。

### read 覆盖：路径是目录时列出目录条目（`server/read-tool.ts`）

SDK 内置 `read` 只处理文件（`read("server")` 直接 `EISDIR: illegal operation on a directory`），SDK 自带的 `ls` 又不在默认活跃集（`["read","bash","edit","write"]`）里，模型要看一眼目录只能改用 bash。ccui 因此经 `customTools` **按名覆盖**内置 `read`（bash 覆盖是先例）：用 `createReadToolDefinition(cwd)` 拿原实现当基底，`execute` 里先判路径是不是目录 —— 是目录就分流到 SDK 的 `createLsToolDefinition(cwd)`（一行一项、目录带 `/` 后缀、排序与条目/字节截断口径与 SDK `ls` 完全一致），正文前置一行 `[Directory: <path>]`；其余情况（文件、图片、路径不存在、读取报错）原样转发基底，行为与内置一致。目录分支里 `limit` 是条目上限、`offset` 忽略。

开关 `readDirEnabled`（设置 → 工具页首行，默认开）：这是**行为开关**（read 本体不可关，关了 agent 就残），不是 ActiveSet 开关 —— 因此不进 `tool-manager.ts` 的 `AGENT_TOOL_CATALOG`，覆盖定义每次调用实时读设置（改动即时生效、无需 reload），也不进设置预设。无 customTool 注册面（工具来自 shipped preset），不支持该覆盖，快照里恒为 true。

参数上额外接受 `file_path` 作为 `path` 的别名（部分客户端/模型习惯发 `file_path`）：schema 里 `path` 仍必填，靠 `prepareArguments` 在校验前把只有 `file_path` 的调用归一成 `path`（两者都给时 `path` 为准），转发内置实现时也带上归一后的 `path`。前端工具卡头的路径提示（`web/src/tool-args.ts`）本来就同时认这两个名（SDK 自带 renderers 亦然）。

### 模型操作浏览器页面（`browser_page` 工具）

让模型直接读/操作你在浏览器里打开的页面（详见 `plugins/page-picker/README.md` 的「AI 操作页面」）。
**四段链路**，缺一段都不通：

```
模型 ── browser_page 工具（server/agent-service.ts makeBrowserPageTool）
  │   参数：op（pages/read/click/type/scroll/goto/wait/eval）+ target/origin + 各动作参数
  ▼
ClientSession.pageCall()  ── 发 page_request（带 id + timeoutMs，默认 30s/上限 120s，**有空闲超时**）
  │   没有「人类在等」，所以不进看门狗豁免；前端不在线时直接给可执行的错（“打开 ccui 页面”）
  ▼
浏览器里的 ccui 页面 ── use-chat.ts 收到 page_request → 宿主桥 `window.__piWebUiHost.pageCall()`
  │   （web/src/plugin-host.ts 的 `pageCall()`，宿主 API 自 v3 引入、当前 v11；桥不在就给一句“装/启用 page-picker 并刷新本页”）
  ▼
page-picker 扩展 ── content script → service worker → chrome.scripting.executeScript(world:MAIN)
  │   准入：sender.tab.url 必须是「已绑服务地址的 ccui 页面」+ 目标在扩展的授权列表里 + op 过白名单
  ▼
目标页面 ── 内置动作（read/click/type/...）在页面主世界里执行，结果原路回到模型（page_response）
```

**为什么另一端固定是 ccui 页面**：扩展只能被浏览器里的东西调（模型在服务端进程里），而
`window.__piWebUiHost` 是现成的、已认证的页面内桥（插件系统用了同一套）。代价：那个标签页得开着；
好处：服务端零新增监听、天然复用登录态，而且**人类看得见模型在动哪个浏览器**。

**协议**：`page_request`（server→client，`op` 由扩展解释、服务端只透传）/ `page_response`（client→server）。
不进快照（没有要人回答的东西；刷新即这次调用失败）—— 与 `question_pending` 的区别就在这。

**引用到对话（人在环中的入口）**：`web/src/components/BrowserControl.tsx` 把已授权页面做成
「网页引用」附件（`mode:"page"`，`path` = 页面 origin、`name` = 标题）；**只授权一个页面时顶栏按钮直接
变成该页面标题**（点主体=引用、右侧 ▾ =打开面板），多个页面时面板里每项都有「引用到对话」。
服务端 `attachments.ts` 对 `mode:"page"` **不 stat / 不读文件**，只给模型一句 `<browser-page url title>`：
「这个页面已授权，用 `browser_page`、`target=<origin>`」—— 用户不必在话里手打网址。
**截图**（`op:"shot"`）不走页面执行：`captureVisibleTab` 只能截活动标签页，且只认 `<all_urls>`
或 activeTab（普通 host 授权不够）—— 所以扩展先切页、截、裁（`planCrop`）、**切回**，并且
需要用户在扩展里额外授一次「所有网站」权限。图片回给模型有两条路：主模型能识图就在**工具结果里**
直接带 image block（当轮可见）；纯文本模型走 `ClientSession.transcribeToolImage()` → 视觉桥转写成
文字证据（与用户附件同一套选择逻辑与提示词）。

**闸门全在扩展侧**（授权表 + 白名单 + 总开关 + eval 开关）：服务端不做动作白名单，否则
「扩展能做什么」就散落在两处了。

**入口在网页侧**（顶栏「浏览器操作」按钮 + `web/src/browser-control.ts` + `BrowserControl.tsx`）：
能力在扩展里，网页只能做三件事 —— 报状态（扩展动作 `status`）、把人送到扩展设置页
（动作 `openOptions`，因为网页不能自己导航到 `chrome-extension://`）、给可照抄的例子。
状态是**按需查询**（不进快照流）：挂载后查一次 + 打开面板时刷新 + 45s 轮询。
模型在目标页面上动手时，页面右下角会闪一条「AI 正在操作本页」的提示（挂 shadow DOM、
pointer-events:none、2.2s 淡出），避免用户以为页面自己在动。回归：`tests/unit/browser-page-tool.test.ts`、
`tests/unit/page-picker-ai-ops.test.ts`、`tests/page-picker-bridge-test.mjs`、`tests/page-picker-edge-ext-test.mjs`。

### 扩展 UI 桥

扩展的 `setWidget/setStatus/notify/select/confirm/input` → `widgets/statuses/notice/dialog` 消息；对话框经 `dialog_response` 回传，Esc 视为取消。`Dialog.tsx`（扩展对话框）与 `DshQuestionDialog.tsx`（模型提问桥）的正文/选项/详情/预览都走 `Markdown(rawHtml)` 富渲染（markdown + 原始 HTML 混排，模型自选、信任模型；默认 `rawHtml=false` 的聊天正文渲染不受影响），可选项 `preview` 展示「选项预览」框。

`snapshot` 里 `streamingMessage` 是进行中的消息（60ms 粒度流式），`messages` 是已落盘的。

## 目标审查结束通知

审查通过、受阻、轮次耗尽时用可见的 `goal-review` 消息记录结论，显式设置 `triggerTurn: false`。仅需修改的反馈继续使用 `sendUserMessage` 启动下一轮。

## 单轮用量与节省选项

「设置 → 对话」中的选项由 `tokenPolicy` 独立保存，套用提示词预设不会覆盖。保持全功能预设和权限规则。除重复提醒外，以下行为默认关闭。

- **精简输出**处理成功、纯文本的 bash 和 read。超过 6000 字符、至少 50 行的命令输出保留开头、结尾和命中错误或警告关键词的行。中间内容可能包含有用信息，精读日志时可关。相同参数的较长重复结果可引用本轮仍可见的结果。文件读取仅在行数相同、变动不超过 20 行且明显更短时返回差异，按工具输出的相对行号标注。每次仍执行工具，避免跳过写入、使用旧文件或绕过授权。
- **旧输出裁剪**在消息估算量达到有效容量的 70% 后，精简最近两次用户发言之前的大型成功命令和读取结果。保留错误、多媒体、思考块与调用配对。两种精简均在 SDK 已执行扩展转换后按请求生成副本，不写回会话。关闭后可再次发送仍在上下文中的原文。SDK 自带的截断和摘要仍然有效。变动历史前缀可能影响缓存。
- **工具筛选**只在全功能预设下匹配中英文编程关键词，临时移除委派、定时、浏览器等工具，结束后恢复。显式提及相关能力或在请求里写「全功能」可保留原集合。判断基于本轮开头的指令，运行中追加指令不会扩展工具。需要频繁切换能力时建议关闭。
- **重复提醒**对连续三次相同工具的相同错误或较长读取、命令结果，每轮最多提醒一次，不会自动中止。
- **单轮预算**默认为 0，表示不限。根据主会话已收到的普通输入、缓存写入与输出计数，在后续执行工具或开始目标审查前检查。超限后发新消息继续。已经发出的请求可能超出预算。缓存读取、独立审查、子代理和摘要不计入此阈值，不能用作账户费用上限。

点击底栏 Token 数字查看本轮明细。每条 SDK 用户消息开始新一轮，实时统计随运行时保留，不回算历史。主会话费用、输入输出、推理与缓存采用模型上报值，推理可能已含在输出中。另列 SDK 能报告的独立审查、直接派出的子代理初次运行和压缩用量，附加项含缓存读取，勿与主会话重复相加。提示词及工具定义取首个响应时的本地文本长度，工具输出取原始文本，精简量仅对应最近一次请求。字符数不等于账单 Token。

离线回归见 `tests/unit/token-session.test.ts` 和 `tests/unit/token-policy.test.ts`，前者使用临时项目与模拟响应执行真实 SDK 会话。

## 会话协作（session-collab，协议 v41）

异步协作等待由 `server/collaboration/await-service.ts` 管理：`collab_await` 只登记当前主会话有权访问的任务集合和未完成目标。`ProjectState.awaits` 沿用原子存储及 revision，等待变更通过 `collab_snapshot` / `collab_update` 的 `awaits` 字段同步，仅传递等待状态及关联 ID，等待状态摘要不重复传输目标正文；目标保存在服务端等待记录，普通工具调用参数和会话历史仍按原机制同步。不伪造任务更新。任务完成、主会话空闲及重新打开会话时触发检查，对原主会话实例取得单写入权后认领；不轮询、不自动打开已关闭会话，不抢占排队用户消息。恢复用隐藏的 `collab-resume` 自定义消息触发普通模型回复，优先复用上下文中的独立协作汇报，必要时按任务 ID 补充结果。重启前 `resuming` 状态标记 `interrupted`，不重放模型请求。

会话协作按项目在现有状态文件中保存 SDK sessionId 白名单 `enabledParentIds`，缺省关闭。开启会话使用 collaboration 或 both，关闭会话保留原生工具。服务端在工具同步、实际调用和异步等待认领时复核开关；状态变更只刷新已打开的同一会话实例，不重建 SDK 会话。

AI 续派使用成员当前的 `linkId` 和 `childSessionId`，同一写入操作内校验两者。新版面板和 `@` 也携带 `linkId`。按成员查历史只返回分页任务摘要，游标使用同一关系中的任务 ID。补充、停止和读取结果按指定任务处理。

从 `@` 候选选择成员后，界面发一次 `mention`。宿主核对前台实例、项目、主会话和每组关系 ID 与成员会话 ID，在操作绑定的会话上设置本轮 `collabMentions`。主模型收到名称、稳定 ID、最近任务状态和调度指引，按需调用协作工具。所有派遣模式都暂时隐藏原生代理工具、`collab_create` 与 `collab_wait`，继续尊重插件开关、工具开关和预设。服务层用宿主提供的 `selectedLinks` 限制查询与操作。本轮结束后恢复常规工具；同一次 SDK 运行内的下一条排队/插队用户请求也按新请求边界清除 `collabMentions` 并恢复常规工具。

新任务包含 `autoReport` 标记。任务结束、主会话激活、重连、主模型空闲及下一次 prompt 前会检查尚无回执的终态任务；SDK 从队列取出排队/插队用户消息时也会先把已完成的汇报排在该消息之前。只给原项目、原主会话、关系仍有效的任务写入 SDK `collab-report` 消息。结果按 `resultEntryId` 读取，截断上限 8000 字符，以引用数据展示，不触发模型。写入前复核会话实例、写入权与任务归属，忙碌或过期的窗口不写入。以主会话持久记录中的任务 ID 去重，压缩或回滚不会重放历史汇报。普通协作快照不携带结果正文。

原生子代理和协作成员共用 `ClientSession.makeBackgroundConversation`、`registerBackgroundConversation` 和 `applyRuntimeSelection`，负责运行时创建、事件订阅、重试与压缩设置，以及先切模型再设置思考强度。各自的会话存储、工具权限、任务归属和释放流程独立处理。两者都不自动复制派遣者的聊天历史。

原生子代理在注册前用 `subagentTitle(prompt)` 从任务首行设置标题，首个标签和 `subagent_list` 使用同一标题。协作成员沿用自己的会话名称。`collabReleaseIdle` 移除后台实例后立即推送 `conversations`，覆盖输入被接管、启动中停止等没有 `agent_end` 的情况。协作面板通过历史路径或 SDK 会话 ID 打开成员，服务端可复用现有实例，也可在释放后恢复同一会话。

仅创建成员时接收 `model`、`thinkingLevel`，缺省值从派遣会话按 ID 获取。首次落盘前，`pendingMembers` 保存实际生效的模型与强度，落盘后按 SDK 会话分支恢复。成员的普通模型和强度切换不写项目模型或全局思考偏好。SDK 恢复原模型失败时，后台派遣先检查分支中的模型记录，防止任务意外使用其他模型。

宿主侧唯一事实源在 `server/collaboration/`：

- `store.ts`：每项目 `collaboration/v1/<projectKey>/state.json`（`schemaVersion: 1` + 单调 `revision`），只存关系（`Link`）与任务元数据（`Task`，含 `runIds`、`inputEntryId`、`resultEntryId`、幂等 `requests`），不复制聊天正文；单写队列 + 临时文件原子替换 + 跨进程 `state.lock` 检测；首次加载按进程生命周期对账，`starting/running` → `interrupted`。
- `service.ts`：关系校验（同项目、一级、一父、无环、拒绝已有父级/有下属者作为成员）、鉴权（直属关系，`FORBIDDEN` 不泄漏存在性）、`createMember/attach/detach/dispatch/steer/stop/list/history/status/result/wait/taskDetail/snapshot`、3 个并行任务上限、幂等 requestKey、终态只提交一次、`wait` 事件驱动且支持 AbortSignal。`result` 按 `targetSessionId + resultEntryId` 读取，不取「最后一条回复」。
- `runtime.ts`：运行时宿主契约与结果条目匹配辅助（按角色+时间戳+文本解析持久 entry id）。
- `projection.ts`：轻量快照（links + task summaries）、按 entry id 流式读取单条 JSONL 文本（8000 字截断）、不读全文。

宿主接线（`server/agent-service.ts` / `server/index.ts`）：

- **稳定身份**：长期主键是 SDK `sessionId`（`SessionInfo.id` / `session.sessionId`），已透传到 `SessionSummary.sessionId`、`ConversationSummary.sessionId`；`c1`、conversationId、tab id、路径只作运行时/展示用途。
- **后台执行**：AgentService 持有伪客户端 `plugin:session-collab`（`ClientSession.createBackground`，不打开默认会话）。`openMember` 先查所有客户端已有实例（单写者），否则用 `SessionManager.open` 在后台新建 runtime；`createMember` 用 `SessionManager.create`。`collabReserveOpen` 预占名额并把预占数计入 `newChat/switchSession/spawnSubagent(persist)` 的同一个 `MAX_OPEN_CONVERSATIONS` 上限检查。不切前台、不清草稿、不解释斜杠命令。
- **未落盘成员恢复**：`ProjectState.pendingMembers` 记录新建成员的稳定 `sessionId/title/cwd/sessionFile/model/thinkingLevel`，`openMember`/前台 `switchPendingMemberSession` 在历史文件尚不存在时按原 ID 与原路径创建空会话（绝不使用 `continueRecent`），文件真正落盘（`agent_end` 检测到文件存在）或解除/回滚后清理；`forceResetConversation` 校验目标项目/ID/文件，未确认身份或历史丢失时拒绝空白重建并保留写入保护，重建后经 `bindConversationRuntime` 显式绑定目标会话并刷新 leaf。
- **任务绑定/收口**：`ClientSession.onEvent` 在 `agent_start` / `agent_end` / 输入 `message_end` 把绑定任务事件（带 `taskId`）转发给 `CollaborationService.handleRuntimeEvent`；任务派发后保持 `starting`，只有匹配本次投递的真实 `agent_start` 才转 `running` 并填 `startedAt`；首条用户消息落库后解析持久 `inputEntryId` 并动态更新，`agent_end` 用该任务首条输入（非最后一次 steer）作为 `inputEntryId`、用该任务助手回复作为 `resultEntryId`；`willRetry` 不结束任务，自动重试沿用 taskId；审批/问卷/重试作为 running 的附属状态（`pending`）展示，不另造终态。投递前在 `collabDispatchTask` 安装可取消 prompt 门并维护 `collabDelivery`（准备中仍算 busy）；扩展接管输入导致未启动、异步投递失败、停止未启动任务分别经 `delivery_settled` 收口为 `failed`（带原因）/`stopped`，停止未启动任务会以 `forceResetConversation(..., {silent:true})` 隔离旧运行时并跳过旧 prompt，避免晚到事件写入或调用模型；所有运行事件携带 `taskId`，迟到事件不会命中新任务。
- **协议**：`collab_command` → `collab_ack`；`collab_snapshot` 在 attach 与前端请求快照时下发；`collab_update` 广播给所有连接，前端按 `projectCwd`、`baseRevision`/`revision` 过滤旧增量与缺口（缺口保留上次快照，重连/切项目重取快照）。
- **插件权限**：新增 `collaboration` 权限族（`plugin-manifest-validate.ts` / `protocol.ts#PluginPermissionFamily` / `plugin-sdk`）。`host.collaboration` 仅向声明该族的插件开放，且按插件工具调用的 `binding`（`conversationId + sessionId + runId + toolCallId`，由运行时按会话闭包注入，不用全局 toolCallId 猜测）构造 actor 与 `requestKey`。
- **启停**：服务 `isEnabled` 读取 `pluginMgr.disabledIds()`；停用后用户命令与 AI 工具均被拒绝（`DISABLED`），宿主仍可收尾已启动的任务。快照/树展示不依赖启用状态，便于用户解除归属。
- **后台执行与前台分离**：成员优先在发起协作的客户端会话里以非活动对话打开（`collabOpenSession`/`collabCreateSession`，不切前台/不清草稿），无法确定发起客户端时才回退伪客户端；`onEvent` 的活跃对话判断使用 `activeId`，无活动对话的后台客户端不再访问 `this.conv`。`collabDispatchTask` 不等待整轮运行完成（立即返回 taskId），结果经 `agent_start/agent_end` 收口；启动前在写入临界区原子核对任务状态与停止意图，失败/已停止则不投递；`run_end` 必须命中本任务绑定同步记录的 `runId`，旧任务迟到事件被忽略。
- **修订连续与幂等**：所有 `store.mutate` 变更（含停止意图、重试、创建预占/回滚）都广播 `collab_update`，`baseRevision === 上一 revision`；前端遇未知项目/缺口按项目去重请求一次完整快照。`createMember` 创建前按发起者+requestKey+原始参数预占请求记录并合并并发调用，重试返回原成员/任务。
- **项目标识**：`normalizeProjectCwd` 对 Windows 盘符路径转小写正斜杠、POSIX 保留大小写；快照/增量/前端 `normalizeCollabCwd` 同口径。`listSessions` 在 200 条截断后补齐有成员的父会话；前端父级缺失时成员降级为独立根入口。
- **停用语义**：插件停用即时落插件管理器并移除工具；服务端仅对新建/添加/派发/补充返回 `DISABLED`，查看任务、停止、解除归属保持可用；左栏成员查看/停止/解除入口在停用期间保留，新建/添加/补充隐藏。
- **旧工具隔离与权限交集**：`withSubagentOwner` 把调用方会话传给 `getSubagent/listSubagents/steerSubagent/stopSubagent/handoffSubagent`，`ClientSession.collabAccessDenied` + `collabMemberAccessDenied` 拒绝无关主会话访问其他主会话的成员（含其私聊内容/旧任务），用户直接打开会话不受影响；派发前由 `resolveDispatchPolicy` 取发起者权限/预设，打开或复用成员时按更严格者取交集（`collabApplyPolicy`），任务收口恢复原配置，无法确定时拒绝派发。
- **插件清单一致性**：`PluginManager.decoratePluginList` 统一 attach / list / pushToAll 的 `active` 与 `agentTools` 字段；`pluginsDisabledReader/Writer` 已转交到每个 ClientSession。
- **前端展示**　`web/src/collab-workspace.ts` 以项目和 SDK 主会话 ID 组织成员、待发引用与通知。`CollaborationPanel` 通过顶部入口在右侧展开，按任务 ID 查看历史、预览最近文字、继续派发和处理异常。左栏在父级旁显示运行数或待处理标记，关联成员不再常驻历史树。成员正文的派发卡片仍按 `UiMessage.entryId === task.inputEntryId` 替换。连续的 WebSocket 增量按当前连接已接收的项目修订号排序，不依赖 React 提交时序。
- **显式发送**　点「带入主会话」时只保存任务 ID 和标签。点击发送时由 `send_results` 在读取每项结果前后检查归属，复核原会话和实例，整组交给一次正常 prompt。任何一项不可用则拒绝整组。完成通知不触发模型，无默认的自动验收。运行中的任务仅在详情展开时请求 `progress`，以项目、成员和任务 ID 定位。
- **测试**：`tests/unit/collaboration-store.test.ts`、`tests/unit/collaboration-service.test.ts`、`tests/unit/collaboration-guard.test.ts`、`tests/unit/collaboration-ui-status.test.ts`、`tests/collaboration-test.mjs`（协议/启停/重启）、`tests/collaboration-flow-test.mjs`（真实宿主 + 真实 SDK 会话文件 + 本地 mock 模型：后台派发、打开运行中成员、AI 工具派发、停用移除工具、重启后再派发、启动前暂停/停止、扩展接管输入未启动、输入条目绑定等）、`plugins/session-collab/test/collab.test.mjs`。
