# Windows x64 桌面打包与 GitHub 发布优化执行方案

本文是实施计划。下文标为“拟新增”的命令和脚本尚未实现。打包、推送和正式发布分别按用户明确发起的范围执行。基准测试只在本地进行，不创建版本、tag 或 Release。

## 1. 首轮交付目标

- 在相同提交、依赖和缓存下，目标是安装包约 150 MiB，相比对照组减少至少 35%。同时报告实际打包耗时和上传耗时，不能把体积降幅当作耗时降幅。
- 上传中断后，能从已有安装包和 GitHub 草稿继续。远端已收到正确文件时，重试不再传输。保留 SHA-256 和完整发布前检查。
- 保持 Windows x64、NSIS 安装目录选择、应用 ID、图标、签名策略、`asar: false`、`npmRebuild: false`、更新地址和安装包命名不变。第一轮不切换 CI，不改客户端更新协议。

### 已有基线

本地 v0.0.20 安装包为 261,425,179 字节，SHA-256 为 `0f3f0e147fb747a138b2ec8bb0da36101a4e81e50d5f5a73d0bb8ec2bacb7f48`。安装包内的非固实 7z 归档支持按文件统计压缩占用。下表按现有文件相减，未计重新压缩后的变化。

| 依次排除 | 文件数 | 未压缩 MiB | 压缩占用 MiB | 预计剩余 MiB |
| --- | ---: | ---: | ---: | ---: |
| 原始包 | 21,075 | 887.29 | — | 249.31 |
| 25 个非目标 esbuild 平台包 | 59 | 272.51 | 77.70 | 171.62 |
| react-icons 依赖目录 | 106 | 81.90 | 18.07 | 153.55 |
| 依赖的 .map 文件 | 3,876 | 38.69 | 7.74 | 145.80 |

当前源码比 v0.0.20 增加了 `remark-parse` 和 `unified` 两项直接依赖。历史数字仅供估算，采用下面的 A 组作为验收对照。

## 2. 第一批改动：拆分构建与打包，取得可比较的计时

**文件**　`package.json`、拟新增 `scripts/desktop-package.mjs`、`scripts/inspect-desktop-package.mjs`，同步 `desktop/README.md`。

1. 保留用户现有的 `npm run desktop:dist` 入口，内部按顺序调用拟新增的 `desktop:build` 和 `desktop:package`。前者复用 `npm run build` 与 `npm run build:desktop`。后者仅打包已构建内容，固定 `--win nsis --x64 --publish never`，使用项目内锁定版本的工具。原有 `npm run build` 继续可用。
2. 用隔离的干净工作目录检出候选提交，运行 `npm ci`，只构建一次。不要在正在提供服务的目录安装依赖或重建。记录提交、锁文件摘要、Node、npm、Electron、electron-builder 版本和构建输入摘要。缺少产物、版本不符或输入变化时拒绝复用。
3. 拟新增 `desktop:bench`，用同一份构建输出串行运行各组。各自写入 `release/bench/<run-id>/<组名>/`，禁止覆盖正式产物。脚本直接传入参数数组，按组覆盖 `directories.output` 和相关选项，其他设置继承同一份配置。
4. 用单调时钟测量检查、构建、打包、校验、上传。给打包日志逐行加时间戳，标记运行时准备、文件收集、归档、安装包和 blockmap 的边界。无法拆开的阶段合并报告。记录最终签名状态，不能用日志中 signtool 字样的次数推算耗时。
5. 每组输出 `metrics.json` 和日志，记录 EXE 字节数、展开目录字节数、文件数、按依赖分类的大小、各阶段秒数、是否命中缓存和退出码。日志不保存访问令牌、证书口令或带凭据的 URL。

## 3. 第二批改动：先减文件，再比较压缩策略

**文件**　`desktop/electron-builder.yml`、上述两个脚本、拟新增 `tests/unit/desktop-package.test.ts`。

将以下三条候选规则追加到已有 `files` 列表。基准脚本按组启用，验收后只保留通过的规则作为正式默认值。

```yaml
  - "!**/node_modules/@esbuild/!(win32-x64)/**/*"
  - "!**/node_modules/react-icons/**/*"
  - "!**/node_modules/**/*.map"
```

只在 Windows x64 启用第一条，其他架构应拒绝套用。保留 `esbuild` 的 JS 包、`@esbuild/win32-x64`、全部 node-pty 运行文件和 `web/dist`。不改依赖树，不删除本地 node_modules。若需保留依赖栈的源码位置，可单独撤销第三条。

| 组别 | 相对上一组的唯一变化 | 用途 |
| --- | --- | --- |
| A | 原配置，不加过滤 | 同版本对照 |
| B | 加第一条 | 验证平台过滤 |
| C | 加第二条 | 验证图标与动态加载 |
| D | 加第三条 | 首选发布候选 |
| E | 在 D 上设置 `nsis.differentialPackage: false` | 评估取消差分支持 |

先各跑一次筛选。对 A、D 和有竞争力的 E 交替复测，至少各取得 3 次热缓存结果，比较中位数。首次下载另列。不能用旧包和新包的修改时间之差估算耗时。

**选型规则**　先通过功能验收，再比较总时间。用实际有效上行速度估算 `打包秒数 + EXE 字节数 ÷ 每秒上传字节数`。没有上传样本时列出 1、2、5 MiB/s 三档，不为测速向正式仓库传测试包。若 E 组在常用带宽下没有稳定收益，沿用 D。关闭差分会改变压缩参数，不能只比较生成 blockmap 的耗时。当前客户端只下载完整 EXE，仍需确认没有其他发布渠道依赖差分文件。

### 验收清单

- [ ] 过滤测试覆盖顶层和嵌套 node_modules、Windows 路径、win32-x64、win32-arm64、Linux 样本，以及不应被过滤的业务文件。对实际展开目录再扫描一次。
- [ ] 校验 `resources/app/package.json` 的版本和入口，以及 `dist/desktop/main.js`、`preload.cjs`、`welcome.html`、`dist/server/index.js`、`web/dist/index.html`、`dist/plugins/memory/manifest.json`。校验目标 esbuild.exe、node-pty 的 conpty.node 和 OpenConsole.exe 均存在。
- [ ] 在无开发依赖可回退的隔离 Windows 环境测试。使用临时用户目录、独立数据目录、临时工作区和空闲端口 ≥ 8900。通过打包的 Electron 以 `ELECTRON_RUN_AS_NODE=1` 从包内解析 esbuild，执行一次 TypeScript 转换。检查解析路径位于安装目录内。
- [ ] 启动桌面端，确认欢迎页、主窗口、服务端健康检查、侧栏与设置图标、Markdown 渲染、记忆插件可用。实际打开终端、执行回显命令并正常退出。
- [ ] 运行 `npx --no-install vitest run tests/unit/update-service.test.ts tests/unit/update-settings.test.ts`。用模拟响应覆盖草稿、缺少资产、文件名不匹配、有效完整安装包。隔离虚拟机验证全新安装、自选目录、从旧版覆盖升级、重启和卸载。升级测试使用更高的候选版本。
- [ ] 记录各组结果。若 C 或 D 出现回归，撤销对应规则，重跑保留规则的组合。体积目标未达到时列出剩余大依赖，不扩大通配符盲删文件。

## 4. 第三批改动：发布分阶段，失败可恢复

**文件**　拟新增 `scripts/release-desktop.mjs`、`tests/unit/release-desktop.test.ts`，在 `package.json` 注册 `release:desktop`。脚本分离本地准备、远端草稿、上传、正式发布，不把推送挂到 `desktop:dist`。

### 4.1 确定唯一的发布提交

1. 完成预定业务提交。Mermaid 和 run-trace 的 vendor 输出受 Git 跟踪。先在隔离目录执行 `npm run build:mermaid-vendor` 和 `npm run build:runtrace-vendor`，核对差异。若有预期变化，单独提交。
2. 对候选版本更新 `package.json`、锁文件顶层及根包版本、`CHANGELOG.md`，保留各文件行尾。核对差异，只提交本次发布元数据。记录 `git rev-parse HEAD` 的完整输出，不自动纳入其他工作区改动。
3. 在锁定发布提交的干净目录执行检查。保留 `format:check`、`lint`、`check:protocol`、`i18n:diff`、`typecheck`、完整构建、`build:extension`、`npm test`、`test:plugins`、`test:smoke`。按退出码和实际结果判断，测试数不写死。正式构建后若跟踪文件出现差异，停止发布并重新确定候选提交。检查通过后复用构建输出，只执行一次打包。
4. 在 `release/runs/<版本>/<完整提交 SHA>/` 保存安装包、发布说明、计时和 `manifest.json`。记录仓库、版本、提交、tag、配置摘要、文件名、字节数、SHA-256、验收结果、草稿 ID 和资产 ID。清单用临时文件写完再改名。按第 3 节验收，将结果绑定到安装包摘要。只复用摘要匹配且已验收的包。

### 4.2 远端操作顺序

下列是拟新增命令的调用约定。默认 `plan` 只读，其他阶段需明确指定，前一步失败立即停止。`prepare` 输出清单绝对路径，后续三个远端命令均须追加 `--manifest "<清单路径>"`。从该清单读取版本和提交，避免误选其他版本或最近一次测试包。

| 命令 | 动作与完成条件 |
| --- | --- |
| `npm run release:desktop -- plan` | 只显示仓库、版本、提交、目标文件和待执行步骤。 |
| `npm run release:desktop -- prepare` | 完成本地检查、构建、打包、校验，生成清单，不访问写入型 GitHub 接口。 |
| `npm run release:desktop -- draft` | 校验 origin 是 `ccask7/pi-ui`，对已验收的提交创建或复用 tag，推送分支和 tag，验证后创建或复用草稿。 |
| `npm run release:desktop -- upload` | 核对本地摘要、远程 tag、草稿和同名资产，按需上传。成功后回读远端元数据。 |
| `npm run release:desktop -- publish` | 再次核对提交、版本、说明、资产名称、大小和摘要，取消草稿状态。回读稳定版接口并用客户端解析逻辑检查下载地址。 |

远端操作固定传入 `--repo ccask7/pi-ui`。tag 为 `v<版本>`，资产为 `pi-ccui-<版本>-setup.exe`。推送前后都核对 tag 解引用后的提交，兼容轻量和附注 tag。已存在且指向不同提交时立即停止，禁止强推或自动移动。新建草稿使用 `gh release create` 的 `--draft --verify-tag --notes-file`。上传使用 `gh release upload`，不默认使用 `--clobber`。正式发布使用 `gh release edit` 的 `--draft=false`。

### 4.3 网络异常与重复执行

| 现场状态 | 处理方式 |
| --- | --- |
| 创建草稿时断线 | 先用已认证的仓库发布列表查找同 tag 草稿并核对 ID。查询失败不能当成不存在。 |
| 上传返回 Empty reply、超时或 5xx | 先回查草稿资产。文件完整且摘要一致则直接成功。确认缺失后按 5、15、45 秒退避，最多额外尝试 3 次。 |
| 同名文件不完整、摘要不符或仍为 starter | 停止并报告资产 ID、状态和差异。保留本地包，不自动覆盖或删除远端文件。 |
| 远端没有提供 digest | 下载该资产到临时目录计算 SHA-256，校验一致再发布。只有大小相同不足以通过。 |
| 权限不足、仓库错误、tag 或本地摘要不符 | 立即停止，报告具体差异。修复后从对应阶段继续。 |
| 发布时响应丢失 | 回查同一 Release ID。已经公开且资产一致则完成，不重复创建或发布。 |

这是按步骤恢复。网络中断且服务器没有完整文件时，仍需重新上传整个 EXE。公开发布后发现功能回归，保留已有 tag 和安装包，使用修复版本重新走流程。

用模拟 Git、gh 和计时器测试以上各分支。额外断言重复执行不会再次上传已校验资产、校验失败时不会调用发布命令。单元测试不接触真实远端。

## 5. 交付顺序与完成标准

1. **计时与对照**　提交构建拆分、检查脚本和使用说明。保留原入口，确认本地打包不会推送。
2. **依赖精简**　提交通过 A–D 验收的过滤规则、测试、体积与耗时对照表。E 单独评估，收益不足就不改差分配置。
3. **发布恢复**　提交分阶段脚本、模拟故障测试和操作说明。下一次获准发布时记录真实上传速度、重试次数与总耗时。
4. **后续优化**　若检查与构建仍占主要耗时，再评估限并发和 vendor 缓存。若上传仍占主要耗时，再评估 GitHub Actions Windows 构建。两项都与本轮分开测量。

参考 [桌面说明](../desktop/README.md)、[开发检查](development.md)、[客户端更新逻辑](../desktop/update-service.ts)、[GitHub CLI 发布参数](https://cli.github.com/manual/gh_release_create) 和 [GitHub Release 资产接口](https://docs.github.com/en/rest/releases/assets)。
