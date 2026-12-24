# 开发工作流

## 常用命令

```bash
npm run dev          # 并行：node --watch --import tsx 后端(:8788，dev:server 脚本，cross-env 固定 PI_WEB_PORT=8788，
#                     避开全局 ccui 的默认 :8787) + vite 前端(:5173，代理 /ws 到 :8788)。
#                     注意：不要用 `tsx watch` 起后端——它在 Windows 下、stdio 为管道（concurrently 的 spawn 方式）
#                     时会静默挂死（tsx 上游 bug），改用 Node 原生 --watch。
npm run typecheck    # TypeScript 类型检查，按下文范围执行
npm run check:protocol  # 协议改动必跑
npm run format       # 批量改写文件，局部修改只格式化涉及的文件
npm run format:check # 只检查不改写（与 format 配对）
npm run build        # build:web (vite) + build:server (tsc) + build:mermaid-vendor + build:runtrace-vendor
npm start            # 跑编译产物 dist/server/index.js（生产）
npm test             # Vitest 全量单测，指定文件示例见下文
npm run test:smoke   # 默认运行 tests/run-smoke.mjs 中的冒烟清单，可指定脚本名
npm run test:plugins # 仓库内插件的 node:test 单测
npm run test:freeze  # 冻结/重连回归测试（Playwright，需要本机 chromium headless）
```

## 日常开发与提交前验收

制定任务、开发和复验时，根据实际影响选择检查。跨模块改动按涉及的风险补测。提交前核对最终差异和检查结果，已有证据覆盖的部分无需重复执行。

| 改动                                         | 日常验收                                                                                                                                                                                     |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 轻量（文档、文案、样式、局部布局）           | 核对差异、链接或受影响的界面。用户可见文案改动跑 `npm run i18n:diff`，新增样式变量跑 `css-tokens.test.ts`。                                                                                  |
| 常规（局部功能、一般缺陷、插件行为）         | 跑相关单测，验证主流程和关键异常。涉及类型或调用契约时跑 `npm run typecheck`。改动交互时在浏览器验证受影响的操作。                                                                           |
| 核心（会话读写、共享状态、协议、权限、并发） | 跑类型检查、相关单测和集成回归，覆盖可能的数据丢失、越权或串台路径。协议改动必跑 `npm run check:protocol` 和相关协议冒烟。共享机制影响广或难以界定时，扩大到全量单测及相应的冒烟、插件测试。 |

### 何时结束验收

- 同一任务中，代码、测试、依赖、配置、构建产物和运行环境等相关输入未变，可复用有记录的通过结果。输入变化时重跑受影响的检查。未运行或结果不明的项目不能标为通过。
- 本次改动引入或直接涉及的数据损坏、权限越界、会话串台、核心功能失效必须解决，即使复现概率低。与本次无关的历史问题单独记录，不擅自扩大修改范围。
- 约定目标已满足且没有相关阻塞问题即可结束。低影响的极端性能波动可记录后续处理。说明做了哪些验证及仍未覆盖的关键风险，无需逐项罗列无关场景。

### 专项测试

超长上下文、大规模数据压测、长时间稳定性测试和重复性能采样只在专项优化、复现已知问题或用户明确要求时执行。选择能说明问题的样本，不把其他任务的耗时阈值、重复次数、平台和场景组合沿用为默认要求。保留已有低成本边界单测，不能仅凭样本条数决定跳过。

会话切换性能脚本为 `tests/session-switch-perf-test.mjs`。按问题选择 `core`、`large`、`single`、`rapid`、`memory` 或 `images`。`images` 套件用浏览器 canvas 生成可解码的 512KiB JPEG 对照数据：`--group=a`（100 个纯文本会话）、`--group=b`（100 个会话，三个 50 图目标分别覆盖历史图/末屏 2 图/同回合 50 图，另带原始 `images-before.json` 与 `images-after.json` 对比）、`--group=c`（100 个会话共 ≥2GiB 压力组，空间不足会打印跳过原因）；未知套件/组直接失败。`--mode=prod --port=8977` 为隔离生产模式；脚本输出首屏绘制/填满/可见图片完成时间、快照字节、在途请求、缓存/堆/服务端 RSS，以及目录指纹列表刷新（cold/warm/TTL/single-change/search）。专项测试还包括 `tests/image-refs-ws-test.mjs`（协议能力协商、越权/伪造/撤销/分块）和 `tests/image-refs-rapid-test.mjs`（100 次快速图片会话切换 + 导出预览）。例如排查历史正文过大造成的卡顿时可用 `large`，修改侧栏样式无需运行该脚本。

### 正式发布

桌面正式发布保留 `scripts/release-desktop.mjs` 的完整检查和产物验收，按脚本校验规则复用已验收的发布清单。日常抽测不能替代发布检查。只有用户明确发起时才打包、推送或发布。

## 编码约定

- **缩进用 Tab**；前端组件小写文件名（`copy-button.tsx` 例外）；代码注释中英混写，UI 文案默认中文。
- **i18n**：所有用户可见字符串走 `useT()`；改 `i18n.tsx` 必须同时给 `zh`/`en` 两个内置 locale 各加一个 key（`en` 的类型是 `Record<keyof typeof zh, string>`，漏一个会编译报错，这是特性不是 bug），value 只用字符串字面量（可用 `+` 续行），改完跑 `npm run i18n:diff`。`locales/*.json` 的 8 个可下载语言包（de/es/fr/it/ja/ko/pt/ru）是可选翻译：新增核心 key 不要求同步八包，缺 key 自动回退英文；`tests/unit/locales.test.ts` 锁定已提供条目属于核心、非空、占位符与 `zh` 一致、相对顺序与 `zh` 相同。删除核心 key 时须同步清理语言包里的旧条目，改变占位符或语义时更新受影响翻译或移除失效条目让其回退。
- **通知文案**：服务端 notice 写中文 `text` + 英文 `textEn`（客户端按 locale 二选一；中英双语字段，见 `ChatInput` 的 `description`/`descriptionEn` 先例）。发给模型的提示保持中文。
- **样式**：全部在 `styles.css`，按 `/* ---- 组件名 ---- */` 分区；颜色用 CSS 变量（`--bg-elev*`、`--border*`、`--text*`、`--accent*`、`--amber`、`--green`、`--red`）。新写/改名变量前先确认它**真有定义**：引用未定义的自定义属性按规范是 guaranteed-invalid，整条声明在计算值阶段失效（不带 fallback 的 `background` 直接没背景、`box-shadow` 连投影一起丢；带 fallback 的静默用硬编码值 → 浅色主题下是深色块）。`tests/unit/css-tokens.test.ts` 静态体检全仓 `var()` 引用，新增变量后跑一次。
- 文件列表 `IGNORED_ENTRIES`（node_modules/.git/dist 等）在 `files-service.ts` 顶部维护（分平台两套）。
- **lint（oxlint）**：`npm run lint` 必须零警告；`lint:fix` 只修机械项。`.oxlintrc.json` 关掉的三条是故意：`no-control-regex`（文件名清洗正则）、`unicorn/no-new-array` 与 `typescript/no-this-alias`（oxlint 忽略行内 disable 注释，改写法反而伤可读性）。广播循环的 `[...set]` 拷贝是故意的（处理器可能在 emit 中途退订），行内有注释，别“优化”掉。
- 新增协议消息 → 只改 server/protocol.ts（见 `docs/architecture-core.md`「协议单源」），再在两端 dispatch/onmessage switch 各加分支。

## 斜杠命令目录

服务端 `pushSlashCommands()` 收集当前活动会话的扩展命令（`session.extensionRunner.getRegisteredCommands()`）+ 模板（`promptTemplates`）+ 技能（`resourceLoader.getSkills()` → `skill:<name>`）加上 11 个内置命令（NATIVE_COMMANDS：/new /name /model /compact /cwd /thinking /resume /reload /help /copy /ccui:quit），经 `slash_commands` 消息推送（attach / set_cwd / new_chat / switch_conversation / switch_session / get_commands 时刷新）；内置命令在 `prompt()` 里拦截（`execNativeCommand`，含 /model 模糊匹配、/thinking 中英别名、`/reload` 调 `session.reload()` 重新发现扩展/技能/模板后重推目录），其余透传 SDK（SDK 会展开扩展/技能/模板命令）。

注意 SDK 的 `getSkills()` 返回的是会话创建时的内存快照——删除/新增 skill 文件后必须 `/reload`（或 /new / 切项目重建 runtime）才生效。改动时保持 `NATIVE_COMMANDS` 与 `execNativeCommand()` 同步。回归：`slash-commands-test.mjs`。

## 测试规范

### 全局 vs 本地

用户日常可能正用**全局安装**的 `ccui`（`npm root -g` 下的 `ccui`，默认端口 `8787`）跑着对话/工作。开发改造对象永远是**本地仓库**（clone 下来的 ccui 目录）。用户会在自己测试时手动关闭全局 dev、切到本地。

**绝对不要杀全局进程/占 8787**：禁止 `pkill -f "dist/server/index.js"`——它会命中全局 server（端口 8787），把用户正在用的会话打断。清理只针对**自己启动的测试 server**。

### 隔离端口

每个 `*-test.mjs` 用独立端口（≥8900，避开 8787/5173/3300），并在启动 server 前先 `lsof -ti :PORT -sTCP:LISTEN` 确认空闲；若被占，改端口而非硬杀。

### 精确清理自己起的进程

spawn 后记录 `server.pid`，测试收尾（含异常 catch 路径）用 `process.kill(pid, 'SIGTERM')` 只杀自己启动的。多开几个 server 时用各自 PID 逐个杀，别用宽泛模式匹配。

### data-dir 隔离

测试 server 设 `PI_WEB_DATA_DIR` 为 `mkdtempSync(tmpdir…)`，`PI_WEB_CWD` 指本地仓库——避免污染真实 user data / client-state / session。

### 自包含 vs 外部依赖

能进 `tests/run-smoke.mjs` 清单的测试必须**自起 server + 自清理**；不进清单的分两类（原因写在 run-smoke.mjs 头部注释）：

- ①attach 型需外部已运行 server——ws-session-test / file-upload-test / image-paste-test / commands-test(8791) / edit-reask-test / projects-test
- ②需真模型——goal-abort-test / goal-autostart-test / goal-wizard-test / goal-wizard-cancel-test / tool-status-test（title-jsonl-test 已修复可本地跑；win32 下 terminal-smoke / restart-handoff 自动跳过）

### 需要真模型/走审查调研的（goal-*, wizard）

会真实调用 LLM、耗 token 且依赖本机模型（opencode-go 可能慢/卡）——写测试时区分「协议冒烟（无 token，如 goal-test/goal-prefs 的 set/clear 轮序）」和「live（真调用）」两类，避免误以为功能坏。

### 定向验证示例

- 修改 Markdown 缓存时，可先跑 `npm test -- tests/unit/markdown-cache.test.ts`。
- 修改快照增量协议时，跑 `npm run check:protocol`，再用 `npm run test:smoke -- snapshot-delta-test` 验证协议往返。引用 `dist/server` 的脚本须使用当前代码的构建产物，服务运行中请在隔离副本构建。

### 测试家族速查

| 测试组                 | 说明                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **goal 家族**          | `goal-test`=协议冒烟；`goal-prefs-test`=偏好持久化；`goal-pill-test`=GoalBar UI；`goal-rounds-test`=最大轮数输入；`goal-autostart-test`=自动触发生成；`goal-abort-test`=Stop 清除 goal；`goal-wizard-test`=问卷收敛；`goal-wizard-cancel-test`=调研取消/超时；`goal-review-loop-test`=锁定+无限轮数审查循环（需真模型）                                                                                                                                             |
| **settings 家族**      | `settings-test.mjs`（端口 8931）：设置面板协议冒烟——settings_state 推送 / get_settings / set_settings / save_preset / apply_preset / delete_preset / 重连持久化                                                                                                                                                                                                                                                                                                     |
| **global-search 家族** | `global-search-test.mjs`（端口 8962）=search_files 协议冒烟；`global-search-ui-test.mjs`（端口 8963）=真 Chrome headless UI 测试                                                                                                                                                                                                                                                                                                                                    |
| **scm 家族**           | `scm-features-test.mjs`=SCM v2 功能协议测试（懒加载 history / 远程分支 / git-dir watcher）；`scm-test.mjs`=SCM 面板 E2E（真 Chrome headless）                                                                                                                                                                                                                                                                                                                       |
| **其他**               | `message-pagination-test.mjs`=消息分页、搜索、跳转与图片预览（独立 Chrome，内存构建）；`terminal-bash-test.mjs`=终端接管 bash 回归；`quiesce-test.mjs`（端口 8911）=安全加固冒烟；`fetch-models-test.mjs`（端口 8955）=模型列表自动获取；`clone-provider-test.mjs`（端口 8965）=内置供应商复制；`model-config-ui-test.mjs`=模型管理 UI（真 Chrome）；`vision-bridge-test.mjs`（端口 8945）=视觉桥端到端；`vision-bridge-ui-test.mjs`=视觉桥设置面板 UI（真 Chrome） |

**Playwright 脚本**：Chrome 路径不再写死——`tests/lib/chrome.mjs` 逐平台探测（`PI_WEB_CHROME` 可覆盖）。跨平台两条硬规则：① 脚本里取仓库根用 `fileURLToPath(new URL("..", import.meta.url))`，`URL.pathname` 在 Windows 上是 `/E:/...`，`spawn` 的 cwd/脚本参数都会 ENOENT；② 服务端进程清理在 win32 用 `tests/lib/port-utils.mjs` 的 `freePort(port)`（Windows 没有负数 PID 的进程组，`process.kill(-pid)` 静默失败会留下监听进程）。

**测试脚本里禁止在 try 块内直接 `process.exit`**：`process.exit` 会跳过 `finally`，spawn 的 server 永远不会被杀 → 每次运行泄漏一个进程，下次跑同端口测试报 "port busy — abort"（steer-queue-smoke 踩过，已修：设 ok 标志 + finally 里杀进程并等端口释放再 exit）。
