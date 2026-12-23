import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { FiFolder } from "react-icons/fi";
import type { ChatState } from "../use-chat";
import { useT } from "../i18n";
import { appSend, useAppField } from "../app-globals";
import { cacheMetrics } from "../cache-stats";
import { useStreamRate } from "../stream-rate";
import { formatCost, formatTokens } from "../usage-format";
import { MACHINE_ROOT, browseQuery, normalizePathForCompare, parentOf } from "../dir-browse";
import { TaskUsageDetails } from "./TaskUsageDetails";

interface FooterBarProps {
	/** 底栏条目（bottombar 槽位：内置 + 插件的最终结果，宿主已排好序）。 */
	bottombarItems: import("../ui-slots").UiSlotEntry[];
	/** 点击一个条目：view 由宿主切视图，其余（action）交给贡献它的插件。 */
	onUiAction?: (item: import("../ui-slots").UiSlotEntry, value?: string) => void;
	chat: ChatState;
}

/** 仅在 host:working 可见且正在生成时挂载：避免默认隐藏时订阅生成速度 store。 */
function FooterWorking({ queueTotal }: { queueTotal: number }) {
	const t = useT();
	const rate = useStreamRate();
	return (
		<>
			<span className="status-item working">
				<span className="working-spin" />
				{t("working")}
				{queueTotal > 0 && (
					<span className="status-queue">
						⏳ {queueTotal} {t("queued")}
					</span>
				)}
			</span>
			<span className="status-item status-rate">
				{/* 手机上「工作中」文案被隐藏，这里给个小转圈（仅窄屏显示） */}
				<span className="working-spin rate-spin" />
				{rate > 0 ? `${Math.round(rate)}${t("tps")}` : "…"}
			</span>
		</>
	);
}

/**
 * 工作目录入口：只有 host:cwd 实际可见时才挂载，目录编辑状态/补全定时器
 * 不占用默认隐藏底栏的 Hook 与渲染开销。
 */
function FooterCwd({ cwd, pathCompletions }: { cwd: string; pathCompletions: ChatState["pathCompletions"] }) {
	const t = useT();
	/** 额外工作区根（多根，见 server/protocol.ts 的 set_workspace_roots）：cwd 选择器里
	 *  可以直接把**当前浏览的目录**加成根 —— 这是除「右栏文件树右键」之外的第二个人口，
	 *  底栏本来就是改/看工作目录的地方，用户找得到。 */
	const workspaceRoots = useAppField("workspaceRoots");
	const [editing, setEditing] = useState(false);
	/** Directory currently shown in the picker (absolute, "/"-separated). */
	const [browsePath, setBrowsePath] = useState("");
	/** Free-form path input (still available for typing exact paths). */
	const [draft, setDraft] = useState("");
	/** "New folder" inline input state. */
	const [showNew, setShowNew] = useState(false);
	const [newName, setNewName] = useState("");
	/** Tab 补全的当前候选下标（-1 = 未选中，Tab 从头开始）。 */
	const [compIndex, setCompIndex] = useState(-1);
	const inputRef = useRef<HTMLInputElement>(null);
	const newInputRef = useRef<HTMLInputElement>(null);
	/** make_dir 后的列表刷新定时器：关闭选择器/卸载时取消，避免过期 complete_path。 */
	const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** Completion list scoped to the picker: directories only (files are noise
	 *  for a working-directory selector; the free-form input covers files). */
	const dirs = pathCompletions.filter((c) => c.type === "dir");
	const atMachineRoot = normalizePathForCompare(browsePath) === MACHINE_ROOT;

	const clearRefreshTimer = () => {
		if (refreshTimerRef.current) {
			clearTimeout(refreshTimerRef.current);
			refreshTimerRef.current = null;
		}
	};

	const closePicker = () => {
		clearRefreshTimer();
		setEditing(false);
	};

	/** 切换浏览目录：取消旧目录尚未执行的刷新任务；进入虚拟根时收起新建行。 */
	const navigateTo = (path: string) => {
		clearRefreshTimer();
		setBrowsePath(path);
		setDraft(path);
		setCompIndex(-1);
		if (path === MACHINE_ROOT) {
			setShowNew(false);
			setNewName("");
		}
	};

	// Debounced listing request while the picker is open.
	useEffect(() => {
		if (!editing) return;
		const timer = setTimeout(() => {
			appSend({ type: "complete_path", path: browseQuery(browsePath) });
		}, 60);
		return () => clearTimeout(timer);
	}, [browsePath, editing]);

	// 输入草稿 ≠ 当前浏览目录（正在打字）时，按草稿请求补全供 Tab 接受 ——
	// 换盘符（输入 D:）与任意路径的增量补全都走这里。
	useEffect(() => {
		if (!editing || draft === browsePath) return;
		const timer = setTimeout(() => {
			appSend({ type: "complete_path", path: draft });
		}, 150);
		return () => clearTimeout(timer);
	}, [draft, browsePath, editing]);

	useEffect(() => () => clearRefreshTimer(), []);

	const startEdit = () => {
		// 服务端 cwd 是原生分隔符（Windows 下带反斜杠），选择器内部统一用 "/"，
		// 否则 parentOf 按 "/" 切分会直接返回 null，↑ 按钮一开始就是禁用的。
		const norm = cwd.replace(/\\/g, "/");
		clearRefreshTimer();
		setDraft(norm);
		setBrowsePath(norm);
		setShowNew(false);
		setNewName("");
		setEditing(true);
	};

	/** Toggle the working directory and close the picker. 机器根是虚拟层，不能作工作目录。 */
	const commit = (path: string) => {
		const trimmed = path.trim();
		if (trimmed === MACHINE_ROOT) return;
		if (trimmed && normalizePathForCompare(trimmed) !== normalizePathForCompare(cwd)) {
			appSend({ type: "set_cwd", path: trimmed });
		}
		closePicker();
	};

	/** Create a folder under the currently browsed directory. */
	const createFolder = () => {
		const name = newName.trim();
		if (!name || atMachineRoot) return;
		appSend({ type: "make_dir", path: `${browseQuery(browsePath)}${name}` });
		// make_dir has no direct response — refresh the listing shortly after.
		clearRefreshTimer();
		refreshTimerRef.current = setTimeout(() => {
			refreshTimerRef.current = null;
			appSend({ type: "complete_path", path: browseQuery(browsePath) });
		}, 80);
		setNewName("");
		setShowNew(false);
	};

	const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
		if (e.key === "Escape") {
			e.stopPropagation();
			closePicker();
		} else if (e.key === "Enter" && !e.nativeEvent.isComposing) {
			commit(draft);
		} else if (e.key === "Tab") {
			// Tab 补全：循环接受目录候选（换盘符也走这里——候选可能是 D: 盘）。
			if (dirs.length === 0) return;
			e.preventDefault();
			const idx = compIndex >= 0 ? (compIndex + 1) % dirs.length : 0;
			navigateTo(dirs[idx].path);
			setCompIndex(idx);
		}
	};

	const upPath = parentOf(browsePath);

	if (!editing) {
		return (
			<button type="button" className="status-item status-cwd" title={t("cwdTip", { path: cwd })} onClick={startEdit}>
				📁 {cwd}
			</button>
		);
	}

	return (
		<>
			{/* Click-away backdrop closes the picker. */}
			<div className="status-cwd-backdrop" onClick={closePicker} />
			<div className="cwd-picker">
				<div className="cwd-picker-head">
					<span className="cwd-picker-title" title={browsePath === MACHINE_ROOT ? t("computer") : browsePath}>
						{browsePath === MACHINE_ROOT ? "💻" : <FiFolder />}
						<span>{browsePath === MACHINE_ROOT ? t("computer") : browsePath}</span>
					</span>
					<button
						type="button"
						className="cwd-up"
						disabled={atMachineRoot}
						title={t("computer")}
						onClick={() => navigateTo(MACHINE_ROOT)}
					>
						💻
					</button>
					<button
						type="button"
						className="cwd-up"
						disabled={!upPath}
						title={t("cwdGoUp")}
						onClick={() => {
							if (upPath) navigateTo(upPath);
						}}
					>
						↑ {t("cwdGoUp")}
					</button>
					{/* 把当前浏览的目录加成「额外工作区根」（宿主侧多根）：与右栏文件树右键的
					    「添加为工作区根」同一件事，两条入口。已在列 / 就是主工作区 / 机器根时禁用。 */}
					{(() => {
						// 选择器内部统一用 "/"（见 startEdit 的归一），而 cwd / roots 是原生分隔符：
						// 比路径一律折成 "/" 再比（win32 再折大小写），否则主工作区会被误判成「可加」。
						const cur = normalizePathForCompare(browsePath);
						const canAddRoot =
							Boolean(browsePath) &&
							!atMachineRoot &&
							cur !== normalizePathForCompare(cwd) &&
							!workspaceRoots.some((r) => normalizePathForCompare(r) === cur);
						return (
							<button
								type="button"
								className="cwd-up"
								disabled={!canAddRoot}
								title={t("addWorkspaceRootHint")}
								onClick={() => {
									if (!canAddRoot) return;
									appSend({ type: "set_workspace_roots", roots: [...workspaceRoots, browsePath] });
								}}
							>
								＋ {t("addWorkspaceRoot")}
							</button>
						);
					})()}
				</div>
				<div className="cwd-picker-row">
					<input
						ref={inputRef}
						className="status-cwd-input cwd-picker-input"
						value={draft}
						placeholder={t("enterPath")}
						spellCheck={false}
						onChange={(e) => {
							setDraft(e.target.value);
							setCompIndex(-1);
						}}
						onKeyDown={onKeyDown}
					/>
					<button
						type="button"
						className="cwd-choose-btn primary"
						title={t("cwdPickCurrent")}
						disabled={atMachineRoot}
						onClick={() => commit(browsePath)}
					>
						{t("cwdPickCurrent")}
					</button>
				</div>
				<div className="cwd-list">
					{dirs.length === 0 && <div className="cwd-empty">{t("cwdEmpty")}</div>}
					{dirs.map((d) => (
						<div key={d.path} className="cwd-item">
							<button
								type="button"
								className="cwd-enter"
								title={`${t("cwdEnter")} ${d.path}`}
								onClick={() => navigateTo(d.path)}
							>
								<FiFolder />
								<span className="cwd-name">{d.name}</span>
							</button>
							<button type="button" className="cwd-choose-btn" title={t("cwdChoose")} onClick={() => commit(d.path)}>
								{t("cwdChoose")}
							</button>
						</div>
					))}
				</div>
				<div className="cwd-picker-foot">
					{showNew ? (
						<div className="cwd-newrow">
							<input
								ref={newInputRef}
								value={newName}
								autoFocus
								spellCheck={false}
								placeholder={t("cwdNewName")}
								onChange={(e) => setNewName(e.target.value)}
								onKeyDown={(e) => {
									if (e.key === "Enter" && !e.nativeEvent.isComposing) {
										e.preventDefault();
										createFolder();
									} else if (e.key === "Escape") {
										e.stopPropagation();
										setShowNew(false);
										setNewName("");
									}
								}}
							/>
							<button type="button" className="cwd-choose-btn primary" disabled={atMachineRoot} onClick={createFolder}>
								{t("cwdCreate")}
							</button>
							<button
								type="button"
								className="cwd-choose-btn"
								onClick={() => {
									setShowNew(false);
									setNewName("");
								}}
							>
								{t("cwdCancel")}
							</button>
						</div>
					) : (
						<button
							type="button"
							className="cwd-newbtn"
							disabled={atMachineRoot}
							onClick={() => {
								if (!atMachineRoot) setShowNew(true);
							}}
						>
							＋ {t("cwdNewFolder")}
						</button>
					)}
				</div>
			</div>
		</>
	);
}

/**
 * Compact status bar: connection, context usage, cost, session, queue, and the
 * workspace path — click the path to open a directory picker (browse into
 * folders, go up, create folders, or pick one as the working directory).
 */
export function FooterBar({ chat, bottombarItems, onUiAction }: FooterBarProps) {
	const t = useT();
	const state = chat.state;
	if (!state) return null;
	const s = state.stats;
	const usage = s.task;
	const connClass = chat.ready ? "ok" : chat.status === "closed" ? "error" : "busy";

	const leftItems: { key: string; node: ReactNode }[] = [];
	const centerItems: { key: string; node: ReactNode }[] = [];
	const rightItems: { key: string; node: ReactNode }[] = [];
	let showTaskUsage = false;

	for (const entry of bottombarItems) {
		const id = entry.id;
		// host:conn 的默认隐藏只针对「正常连接」：异常时照常提示；用户明确勾回时正常也显示。
		const connAbnormal = id === "host:conn" && connClass !== "ok";
		const connUserShown = id === "host:conn" && entry.userOverrides.includes("hidden");
		if (entry.hidden && !connAbnormal && !connUserShown) continue;

		let node: ReactNode = null;
		if (id.startsWith("host:")) {
			switch (id) {
				case "host:conn":
					if (connClass === "ok") {
						if (!connUserShown) break;
						node = (
							<span className="status-item status-conn ok">
								<span className="status-dot ok" />
							</span>
						);
					} else {
						node = (
							<span
								className={`status-item status-conn ${connClass}`}
								title={chat.status === "closed" ? t("netDisconnected") : t("connecting")}
							>
								<span className={`status-dot ${connClass}`} />
							</span>
						);
					}
					break;
				case "host:ctx": {
					const context = s.contextUsage;
					const contextPercent = context.percent;
					const ctxText = `${contextPercent === null ? "?" : `${contextPercent.toFixed(1)}%`}/${formatTokens(context.contextWindow)}`;
					const ctxClass =
						contextPercent === null ? "" : contextPercent > 90 ? "warn" : contextPercent > 70 ? "mid" : "ok";
					node = <span className={`status-item status-ctx ${ctxClass}`}>{ctxText}</span>;
					break;
				}
				case "host:cost":
					node = <span className="status-item">${formatCost(s.cost)}</span>;
					break;
				case "host:cache": {
					const cache = cacheMetrics(s.tokens);
					const parts = [
						s.tokens.input > 0 ? `↑${formatTokens(s.tokens.input)}` : null,
						s.tokens.output > 0 ? `↓${formatTokens(s.tokens.output)}` : null,
						cache.read > 0 ? `R${formatTokens(cache.read)}` : null,
						cache.write > 0 ? `W${formatTokens(cache.write)}` : null,
					].filter((part): part is string => part !== null);
					const hasCacheActivity = cache.read > 0 || cache.write > 0;
					if (parts.length === 0 && !hasCacheActivity) break;
					const hitPct = cache.hitRate * 100;
					const hitClass =
						cache.totalInput === 0 ? "" : cache.hitRate >= 0.7 ? "ok" : cache.hitRate >= 0.4 ? "mid" : "warn";
					const hitText = cache.totalInput > 0 ? `${hitPct.toFixed(1)}%` : "—";
					node = (
						<button
							type="button"
							disabled={!usage?.calls}
							className="status-item status-token-stats"
							popoverTarget="task-usage"
							title={usage?.calls ? t("tokenTask") : undefined}
						>
							{parts.map((part) => (
								<span key={part}>{part}</span>
							))}
							{hasCacheActivity && <b className={`cache-pct ${hitClass}`}>CH{hitText}</b>}
						</button>
					);
					showTaskUsage = true;
					break;
				}
				case "host:msg-count":
					node = (
						<span className="status-item">
							{t("messages")} {s.totalMessages}
						</span>
					);
					break;
				case "host:plugin-status":
					if (chat.statuses.length > 0) {
						node = <span className="status-item ext-status">{chat.statuses.map((st) => st.text).join(" · ")}</span>;
					}
					break;
				case "host:working":
					if (state.isStreaming) {
						const queueTotal = state.queue.steering.length + state.queue.followUp.length;
						node = <FooterWorking queueTotal={queueTotal} />;
					}
					break;
				case "host:cwd":
					node = <FooterCwd cwd={state.cwd} pathCompletions={chat.pathCompletions} />;
					break;
				default:
					break;
			}
		} else {
			// kind="select"：底栏空间小，只画下拉本身（title=hint||label）。
			if (entry.kind === "select" && entry.options?.length) {
				node = (
					<select
						className="status-select"
						title={entry.hint ?? entry.label}
						aria-label={entry.label}
						value={
							entry.options.some((o) => o.value === entry.value) ? (entry.value as string) : entry.options[0]!.value
						}
						onChange={(e) => onUiAction?.(entry, e.target.value)}
					>
						{entry.options.map((o) => (
							<option key={o.value} value={o.value}>
								{o.label}
							</option>
						))}
					</select>
				);
			} else {
				node = (
					<button
						type="button"
						className="status-action"
						title={entry.hint ?? entry.label}
						onClick={() => onUiAction?.(entry)}
					>
						{entry.icon ? `${entry.icon} ` : ""}
						{entry.label}
						{entry.badge ? <span className="status-badge">{entry.badge}</span> : null}
					</button>
				);
			}
		}
		if (!node) continue;
		// 分区走数据不走 id：entry.align 支持 manifest/arrange/用户偏好覆盖。
		const zone = entry.align;
		if (zone === "end") {
			rightItems.push({ key: id, node });
		} else if (zone === "center") {
			centerItems.push({ key: id, node });
		} else {
			leftItems.push({ key: id, node });
		}
	}

	const renderGroup = (groupItems: { key: string; node: ReactNode }[]) =>
		groupItems.map((it, i) => (
			<Fragment key={it.key}>
				{/* 分隔符只在「前面真画了东西」时插：条件不满足的宿主条目不留孤儿 `·`。 */}
				{i > 0 && <span className="status-sep">·</span>}
				{it.node}
			</Fragment>
		));

	// 底栏没有任何可展示的条目时整条隐藏，把空间让给消息区。
	if (leftItems.length === 0 && centerItems.length === 0 && rightItems.length === 0) return null;

	return (
		<footer className="statusbar">
			{showTaskUsage && usage && usage.calls > 0 && (
				<section key={state.conversationId} popover="auto" id="task-usage" aria-label={t("tokenTask")}>
					<TaskUsageDetails usage={usage} />
				</section>
			)}
			<div className="statusbar-left">{renderGroup(leftItems)}</div>
			{centerItems.length > 0 && <div className="statusbar-center">{renderGroup(centerItems)}</div>}
			<div className="statusbar-right">{renderGroup(rightItems)}</div>
		</footer>
	);
}
