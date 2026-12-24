# 附件、图片与文件处理

> 覆盖附件模式、图片问答、视觉桥、文件上传/下载/预览协议。

## 附件模式（一律只给路径）

`ClientMessage.prompt.attachments[].mode` 决定附件如何发送给模型。**文件内容永远不注入 prompt**
（小文件也一样）：服务端只发路径引用，模型用自己的 read 工具按需读（自带截断/分页）。

| mode        | 含义   | 服务端处理                                                                                     |
| ----------- | ------ | ---------------------------------------------------------------------------------------------- |
| `reference` | 仅路径 | 发 `<file path="..." size="..."/>`（上传文件是 uploads 目录下的绝对路径）                      |
| `lines`     | 行范围 | 发 `<file path="..." lines="2-3" size="..."/>`，告诉模型用户选的是哪几行（不读文件、不带内容） |
| `inline`    | 遗留   | **旧版「全文注入」的遗留值**（旧客户端/旧草稿会发）：服务端按 `reference` 处理，不再注入内容   |

图片（`imageData`、指向图片的工作区路径）仍作为 image 内容发送（见下）；目录、网页引用、对话引用各有自己的卡片形态。

附件作为独立 custom message（`sendCustomMessage` + `deliverAs: "nextTurn"` asides）发送，渲染成可折叠卡片。客户端 `stripFileWrapper` 的正则要兼容 `lines="..."` 属性。

**消息序列化缓存按 `role:timestamp` 为 key——同一 prompt 的多个 aside 同毫秒创建会碰撞，必须靠内容指纹（`contentFingerprint`）区分，否则只有第一个渲染（已修，勿回退）。**

### 待发附件的生命周期（跟会话走，不跟页面走）

输入框里那排待发附件 chips（📎/🔗/💬/🖼/🌐）只活在 `App.tsx` 的 `attachments` state 里
（不进服务端、不持久化），**发送成功即清空**。它与正文草稿（按 `sessionId` 存、切回旧会话会恢复）
是同一个「本会话待发送内容」的两半，所以**会话身份一变就一起清空**：

- 判据是 `UiState.sessionId`（`conversationId` 重启即变，不能当会话身份），
  纯函数在 `web/src/composer-draft.ts` 的 `advanceComposerSession`（单测：`tests/unit/composer-draft.test.ts`）。
- 触发场景：新建对话、切换对话、手动过户、切项目（切 cwd）——新对话因此是干净开始。
- 瞬时态（断线重连、快照里 `sessionId` 短暂为空）不动水位也不清，避免误清用户的待发附件。
- 不做按会话保存：切走再切回来时正文草稿会恢复、附件不会（若要「切回旧对话连引用一起回来」，
  得把 chips 也按 sessionId 存，属于设计升级）。

## 图片问答（无工作区路径）

粘贴（Ctrl+V）/ 拖入输入框（**整个窗口都是拖放目标**，issue #19：`.app` 根节点接文件 dragover/drop + 全屏 `.app-drop-overlay` 高亮（唯一提示，输入条不叠局部遮罩）；输入条与编辑器自身 handler 在 drop 上 stopPropagation 保优先级，因此 App 另在 window 捕获阶段监听 drop 复位遮罩——否则落点在输入条时全屏遮罩会常驻）/ 🖼 上传的图片带 `attachments[].imageData`（base64）+ `mimeType` + `name` 发送——服务端直接作为 image content 附加，不走文件路径（`path` 忽略）。浏览器端（`web/src/image-paste.ts`）先把图片等比缩到 ≤1568px、按需转 PNG/JPEG，保证 payload 在服务端 2MB 上限内（`MAX_PASTED_IMAGE_BYTES`）。当前模型不支持识图（`model.vision`）时前端提示警告。

## 历史图片引用化与按需加载

快照不再把历史图片的完整 `dataUrl` 反复发给浏览器：

- **能力协商**：客户端 `hello` 可带可选 `imageRefs: true`；服务端 `ready.imageRefs: true` 确认后，才对该连接下发引用版 `snapshot` / `snapshot_delta`。旧客户端/未协商连接保持原样内联 `dataUrl`；新客户端连旧服务端也自动回退 `dataUrl`（协议 v30）。
- **服务端投影（`server/image-refs.ts`）**：在 `JSON.stringify` 之前，把快照里的 `UiImageBlock.dataUrl` 替换成高熵随机 `imageRef`（保留 `mimeType`、低成本探测的 `width/height`），不修改 SDK 消息、缓存 `UiMessage`、插件数据或增量比较对象。引用绑定当前 WebSocket 连接、当前会话和实际图片块对象版本；同一会话未变图片在增量/全量重同步中复用原 ref，切换/编辑/分支/回滚/新建/收件箱命令、重连、断开时立即撤销并取消队列/在途分块。`serializeShared` 按能力作用域隔离，避免跨连接复用错误版本；同一图块仅引用原字符串，不复制第二份 Base64。
- **按需取图**：`get_image` → `image_data` / `image_error`（明确 `expired|invalid|busy|too_large|unsupported` + `requestId`）。服务端按连接限制并发 4、总在途 8M 字符、排队 16；单帧超过 1.5M 字符时按 400k 字符分块，并在切换/撤销时停止后续块；累计响应字符上限 8M（覆盖现有 5MB 路径图上限）。`image_data` 不扩全局消息上限。
- **前端（`web/src/image-store.ts`、`components/OnDemandImage.tsx`）**：普通消息、附件卡、工具结果图片和编辑附件预览共用入口。仅进入视口才自动请求（首轮不预取）；占位保持宽高比，失败显示重试。按字节/条数限制的 LRU（48MiB / 120 条）缓存 Blob 与 Blob URL，消费者释放且被淘汰时 revoke；切换/重连清空缓存、取消队列并忽略过期响应；不写 localStorage。同一 ref 并发合并；可见优先于显式批量，导出按 4 并发分批。
- **显式操作还原**：编辑重问 `collectQuestionAttachments` 保留临时 `imageRef`（不当作永久草稿）；提交前按原顺序取回字节并转回 `imageData`，任一张失败提示错误并阻止提交。导出预览在快照 DOM 前分批加载全部引用图（失败阻止导出），克隆时会剥离 `data-image-ref`/`data-image-pending` 属性，确保导出内容只含真实 Blob 图片。
- **可靠传输与边界**：图片分块按 `ws.send` 回调和 `bufferedAmount` 低水位限流；切换时停止后续块，带 `switchAck` 的权威全量快照不会被普通背压丢弃，拥塞时保留最新确认、排空后优先发送（不能退化为增量重发）。超过引用传输上限（8M 字符）的历史图片在投影时保留原内联兼容路径，不签发不可取的引用。前端收到过期引用错误时每个连接/会话最多自动 `get_state` 重同步一次，避免循环。
- **恢复与导出校验**：`serialize.ts` 对同时含内嵌字节与本地 CAS URL 的图片块优先保留原始字节；`question-attachments.ts` 按原顺序还原内联、imageRef、本地 `/api/attachment/<hash>`（不读外链）与路径图片，路径图片按工作区 `reference` 重发以避开 2MiB 粘贴图上限。编辑提交携带目标会话/文件/会话 ID 与本地提交代次，取消/切换/卸载/重新编辑或图片转换 abort 后旧请求不发送；服务端在派生分支前核验目标并完整预检整组附件，失败不派生也不降级为纯文字。导出面板只有本次选择对应预览成功生成才启用复制，读取失败清空预览并禁用按钮。
- **测试**：`tests/unit/image-refs.test.ts`、`tests/unit/image-store.test.ts`、`tests/unit/message-image-ref.test.ts`、`tests/unit/edit-message-target.test.ts`、`tests/unit/save-image-dialog.test.ts`、`tests/image-refs-ws-test.mjs`、`tests/image-refs-rapid-test.mjs`、`tests/session-switch-perf-test.mjs --suite=images`。

## 视觉桥

当**当前对话模型不支持识图**（DeepSeek/GLM 等 `input` 只有 `text`）时，`buildAttachmentMessages` 不再把图片直接作为 image content 发送（会被忽略），而是交给一个**已配置的视觉模型**转写成文字证据再喂给主模型（`server/vision-bridge.ts`）：

- **零配置自动发现**：`findVisionModels` 扫描 `ModelRuntime` 所有 **`hasConfiguredAuth`** 的 provider，找出 `input` 含 `"image"` 的模型（qwen-vl、GLM-4V、Gemini…）——复用 models.json/auth.json 里已有的凭据，不新增任何配置。⚠️ 必须过滤未配置的 SDK 内置 provider（如 amazon-bedrock 自带 Nova 视觉模型但无 auth，不滤会调用失败）。
- **转写**：`transcribeImages` 用 `runtime.completeSimple` 把整批图（多图合并一次调用）发给视觉模型，提示词要求证据优先——逐字 OCR、版面布局、图表坐标/图例、实体，读不清明说「读不清」不编造（沿用 modlens 的 evidence-not-imagination 契约）。默认 90s 超时（`PI_WEB_VISION_TIMEOUT_MS`），maxTokens 4000 防爆上下文。
- **结果形态**：附件卡片 content 变为 `[text(<vision-bridge>包装), image(缩略图)]`，`details.mode` = `"bridged"`（前端 AttachmentCard 显示「👁 已转写」标签 + 展开看缩略图与转写文字；`stripFileWrapper` 同时剥 `<vision-bridge>` 包装）。notice 提示转写开始/完成/失败（失败回退原样发送）。
- **文件列表引用图片同样触发**：`buildAttachmentMessages` 预处理阶段除 `imageData` 外，还把**路径指向图片的附件**（扩展名 ∈ IMAGE_EXT 且非 SVG，`sniffImageMime` 魔数嗅探确认，≤5MB `MAX_PATH_IMAGE_BYTES`）读成 base64——纯文本模型走视觉桥（bridged 卡片带 `path`），视觉模型直接作为 image content 发送（不再让模型用 read 工具读二进制乱码）；SVG 保持普通文件（模型读源码）。
- **缓存**：`visionBridgeCache` 按批次 hash（name + base64 前 48 字符）缓存转写文本——编辑重问重发相同图片不再重复耗视觉 token。
- **无视觉模型时**：warning notice 提示「未找到可用的视觉模型」+ 图片原样发送。

### 设置面板可指定模型/开关/提示词

`SettingsModal` 视觉桥区块，走 `set_settings` + `UiSettingsState`，存 client-state.json 按客户端持久化：

1. **开关** `visionBridgeEnabled`（默认开；关掉后图片原样发送 + warning notice「视觉桥已在设置中关闭」）
2. **转写模型** `visionBridgeModel`（"provider/id"，默认 null=自动选第一个；服务端 `buildAttachmentMessages` 里 `resolveReviewModel` 解析并校验 `getModel().input` 含 image，无效则回退自动发现）
3. **转写提示词** `visionBridgePromptMode`（"append"/"replace"，语义同 promptMode）+ `visionBridgePrompt`（自定义文本，空 = 内置默认）——经 `buildVisionBridgePrompt`（vision-bridge.ts 导出）组装后传给 `transcribeImages` 的 `systemPrompt`；append 在默认提示词后追加，replace 整体替换（空文本仍回退默认）；**提示词纳入批次缓存键**——改提示词后同图重发不再命中旧转写缓存

`settings_state` 带 `visionModels`（`collectVisionModels()` = `findVisionModels` 结果）供下拉选择；预设（preset）**不包含**视觉桥偏好（`SettingsPreset extends Omit<ClientSettings, "visionBridge…">`，apply 时保留当前值）；`setSettings` 里视觉桥字段变更**不触发** `SettingsService.applyRuntime()`（无需 reload，下次 prompt 即生效）。

**两个 replace 输入框都会预填"原本的提示词"**（settings_state 带 `defaultSystemPrompt` + `visionBridgeDefaultPrompt`）：切换替换模式时空输入框自动填入内置默认文本供直接修改，内容与默认一致时保存为空（= 使用默认），切回 append 不会出现重复追加。

## 文件对话（无工作区路径）

拖入输入框 / 📎 上传的任意文件带 `attachments[].fileData`（base64）发送——服务端写入全局目录 `~/.pi-web/uploads/<clientId>/`（**不放项目内**，`MAX_UPLOAD_BYTES` 20MB 上限），一律以**绝对路径** reference 附加（read 工具支持绝对路径），不再内联小文本。前端分流（`isRasterImage`）：**只有栅格图片**（png/jpeg/gif/webp/bmp/avif…）走 imageData 管线；**SVG 等矢量格式排除**——createImageBitmap 解码 SVG 会失败，SVG 作为普通文件附加让模型读源码更有用，其余文件走 fileData。

## 文件预览协议

聊天正文中的 Markdown 本地文件链接、@文件提及和已发送的文件附件路径共用文件预览入口。支持工作区相对文件、Windows 盘符路径及本地 file URI。带空格的链接推荐写成 `[文档](<D:/项目 资料/说明.md#L12>)`。内置文本预览在已加载范围内定位并选中目标行，也支持 `:行:列` 格式，列号不参与定位。引用附件点击标题即可打开，行附件点击路径定位。链接只在用户点击时打开，网络共享不作为本地文件处理，网页外链继续走原有浏览器路径。

- 客户端发 `{ type: "read_file", path }` → 服务端回 `{ type: "file_content", path, name, text, truncated, binary, lines, size }`。
- 只读文件前 **512KB**（`MAX_PREVIEW_BYTES`）；**内容嗅探决定文本还是二进制**：无 NUL、控制字符占比 < 2% 即按文本预览（`looksLikeText`）——未知/无扩展名文件（jsonl、.log.1 等）也能打开；**文本解码带 GBK 回退**（`decodeText`：严格 UTF-8 失败 → GBK → latin1，预览/行附件都用它），Windows 老中文文件不再乱码；二进制返回 `binary: true`，`text` 为前 4KB 的**十六进制视图**（`hexDump`，前端 `.fp-hex` 渲染，可下载完整文件）。路径经 `resolve + relative` 校验，`..` 越界直接拒。
- **媒体预览走 HTTP**：image/video 经 `/api/file?clientId=…&path=…` 流式返回（`sendFile` 支持 Range），路径按**该客户端的会话 cwd**（打开的项目）解析，而非服务启动目录——两者可能不一致；`clientId` 缺失或会话不存在时回退到服务启动 `CWD`。路径校验统一走 `workspacePath()`（agent-service 导出）。
- **HTML 渲染走目录映射的 HTTP**：`/api/preview/<工作区相对路径>`（机器浏览的绝对路径加 `__abs__/` 前缀，各段 URI 编码），iframe 文档 URL 自带文件所在目录，页面里的相对引用（`<link href="../web/src/styles.css">`、`./app.js`、图片…）按浏览器正常语义解析加载，无需改写 HTML；HTML 文档带沙箱 CSP（`sandbox`，`?allowJs=1` 时 `sandbox allow-scripts`，永不加 `allow-same-origin`），其余子资源按真实 content-type 直送；`..` 越界由 `workspacePath()` 拒绝（路由层归一化兜底则落进 SPA 404，不会泄露文件）。
- 行号语义：**尾随换行不产生空行**（`countLines` 已修正），前后端 split 逻辑必须一致。

### 文件管理右键：压缩、解压与文件夹上传

- `contextmenu.file` 新增压缩、解压、上传文件夹、压缩并下载；复用统一菜单，在 `FileTransferDialog` 确认并显示错误/上传进度。
- 压缩递归生成同目录 `{文件夹名}-{UTC时间}.tar.gz`；单文件生成 `{原文件名}.tar.gz`，已有同名归档不会被覆盖。
- 解压仅对 ZIP、TAR、TAR.GZ/TGZ、GZ 显示；选择已有目标目录，冲突策略为跳过（默认）、覆盖文件、遇冲突停止。先在私有临时目录解包并完整检查冲突，再写目标目录。非冲突类 I/O 错误仍可能留下部分已写文件。
- `server/file-archives.ts` 使用 Node 库，不调用 shell 或依赖系统 tar/unzip。拒绝归档越界路径、Windows 特殊路径、链接和设备文件；检查目标的符号链接，覆盖时先 unlink，防止修改硬链接指向的其他文件。上限为 20,000 项 / 1 GiB；解析 TAR 的解压流也有字节上限。
- 两个引擎共用 `/api/file-transfer/archive` 和 `/api/file-transfer/upload`，位于现有鉴权中间件后，要求已连接的 clientId 与自定义请求头，路径规则与文件管理一致（包括机器浏览的绝对路径）。前端通过 `appUrl()` 保留反代前缀。
- 文件夹上传保留顶层文件夹及递归层级，按文件顺序发送二进制 HTTP 请求（每文件 32 MiB，不走 base64/WS），不会覆盖已有文件。支持 File System Access 的浏览器也上传空目录；其余使用 `webkitdirectory` 回退，仅包含文件及父目录。失败时已上传部分保留。
- 压缩并下载使用私有临时目录，HTTP 下载完成、断开或处理失败后清理；浏览器通过已有 blob 保存逻辑保存，不进行第二次下载请求。临时下载限 200 MiB，以控制浏览器内存；更大文件可先原地压缩再用原有流式下载。
- 回归：`tests/unit/file-archives.test.ts`、`tests/unit/file-transfer-routes.test.ts`、`tests/file-archives-ui-test.mjs`（构建后运行，独立端口/数据目录，零模型调用）。

### 下载

`web/src/download.ts`：不用 `<a download href>`（Chrome Safe Browsing 会拦截非 HTTPS 源的无信誉文件类型如 .zip/.exe），而是 fetch → blob 保存；>200MB 回退原生导航流式下载；失败 toast 显示服务端错误正文（`downloadFailed` i18n key）。

**Windows 特例**：blob 锚点下载在 Windows 上仍可能被 Safe Browsing 静默拦截（无 JS 错误，表现为「点了没反应」）——Chromium 安全上下文（localhost/HTTPS）下优先用 `showSaveFilePicker` 直接写入用户选中的文件（绕过下载管线）；Windows 上保存名经 `sanitizeFileName` 清洗（`<>:"\|?*`、尾随点/空格、CON/COM1 等保留设备名）；取消保存对话框不算错误（`cancelled`，不弹 toast）。`download-test.mjs` 覆盖回归（已禁用 picker 以测 blob 路径）。
