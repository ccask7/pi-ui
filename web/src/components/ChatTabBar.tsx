import { useMemo, useState } from "react";
import { FiMessageSquare, FiSettings, FiX } from "react-icons/fi";
import { PluginIcon } from "../plugin-icon";
import type { CollabLink, CollabTaskSummary, ConversationSummary, ElsewhereRunning } from "../types";
import { useT } from "../i18n";
import { ConfirmDialog } from "./ConfirmDialog";
import { normalizeCollabCwd } from "../collab-client";
import { resolveSessionStatus } from "../collab-status";
import { CollabStatusIcon } from "./CollabStatusIcon";
import { sessionIdentity, switchPending, switchTarget } from "../session-list";

/**
 * 顶部标签栏（VS Code 式）：显示「运行的对话」，替代原先左栏的
 * 「运行的对话」分区——多个并行对话/子代理之间靠顶部横排标签切换，
 * 不再占用左栏纵向空间。
 *
 * 标签来源：本客户端在跑的对话（含子代理，`↳` 前缀标识嵌套层级）
 * + 其他客户端在跑的对话（只读样式，点两次 = 过户到本页）。
 *
 * 交互对齐编辑器标签的习惯：
 * - 单击 → 切换（`switch_conversation`）
 * - X → 关闭（`dismiss_conversation`）；运行中/带子代理时弹窗确认
 * - 中键 → 同 X
 * - 有问卷在等答复 → `?` 角标（别处的会话点它直接抢答）
 */
interface ChatTabBarProps {
	conversations: ConversationSummary[];
	elsewhere: ElsewhereRunning[];
	activeConversationId: string;
	pendingSessionPath?: string | null;
	pendingConversationId?: string | null;
	page?: {
		id: string;
		title: string;
		kind: "settings" | "plugin";
		icon?: string;
		iconSvg?: string;
	} | null;
	/** Collaboration projections keyed by canonical project cwd (for member grouping/status). */
	collab?: Record<string, { revision: number; links: CollabLink[]; tasks: CollabTaskSummary[] }>;
	/** Conversation id currently waiting on a tool approval. */
	approvalId?: string;
	onActivatePage?: () => void;
	onClosePage?: () => void;
	panelSend: (msg: ChatPanelMessage) => boolean;
}

/** 这里只用到面板消息的这几种（与 LeftPanel 的联合类型保持一致的子集）。 */
type ChatPanelMessage =
	| { type: "new_chat" }
	| { type: "switch_conversation"; id: string }
	| { type: "switch_session"; path: string; sessionId?: string }
	| { type: "dismiss_conversation"; id: string; withFinishedSubagents?: boolean; force?: boolean }
	| { type: "take_over_conversation"; owner: string; id: string }
	| { type: "peek_elsewhere_question"; owner: string; id: string };

interface TabRow {
	key: string;
	conv?: ConversationSummary;
	elsewhere?: ElsewhereRunning;
	depth: number;
}

/** 按 parentId / 会话协作关系铺平（父在前、子随后，深度用于标题缩进提示）。 */
function flattenTabs(
	conversations: ConversationSummary[],
	elsewhere: ElsewhereRunning[],
	collab?: Record<string, { revision: number; links: CollabLink[]; tasks: CollabTaskSummary[] }>,
): TabRow[] {
	const byId = new Map(conversations.map((c) => [c.id, c]));
	const bySid = new Map(conversations.filter((c) => c.sessionId).map((c) => [sessionIdentity(c.cwd, c.sessionId!), c]));
	const collabParent = new Map<string, string>();
	if (collab) {
		for (const [cwd, st] of Object.entries(collab)) {
			for (const link of st.links) {
				const parent = bySid.get(sessionIdentity(cwd, link.parentSessionId));
				const child = bySid.get(sessionIdentity(cwd, link.childSessionId));
				if (parent && child && parent.id !== child.id) collabParent.set(child.id, parent.id);
			}
		}
	}
	const parentOf = (c: ConversationSummary): string | undefined => {
		if (c.parentId && byId.has(c.parentId)) return c.parentId;
		const cp = collabParent.get(c.id);
		return cp && byId.has(cp) ? cp : undefined;
	};
	const kids = new Map<string, ConversationSummary[]>();
	const roots: ConversationSummary[] = [];
	for (const c of conversations) {
		const pid = parentOf(c);
		if (pid) {
			const arr = kids.get(pid) ?? [];
			arr.push(c);
			kids.set(pid, arr);
		} else roots.push(c);
	}
	const rows: TabRow[] = [];
	const seen = new Set<string>();
	const append = (c: ConversationSummary, depth: number) => {
		if (seen.has(c.id)) return;
		seen.add(c.id);
		rows.push({ key: c.id, conv: c, depth });
		for (const child of kids.get(c.id) ?? []) append(child, depth + 1);
	};
	for (const root of roots) append(root, 0);
	for (const c of conversations) append(c, 0);
	elsewhere.forEach((w, i) => rows.push({ key: `elsewhere:${w.cwd}:${w.title}:${i}`, elsewhere: w, depth: 0 }));
	return rows;
}

/** 某个对话名下的子代理数量（含运行中/已结束，全部后代）。 */
function subagentCount(conversations: ConversationSummary[], id: string): number {
	const kids = new Map<string, ConversationSummary[]>();
	for (const c of conversations) {
		if (!c.parentId) continue;
		const arr = kids.get(c.parentId) ?? [];
		arr.push(c);
		kids.set(c.parentId, arr);
	}
	let n = 0;
	const walk = (parent: string) => {
		for (const child of kids.get(parent) ?? []) {
			n++;
			walk(child.id);
		}
	};
	walk(id);
	return n;
}

export function ChatTabBar({
	conversations,
	elsewhere,
	collab,
	approvalId,
	activeConversationId,
	pendingSessionPath,
	pendingConversationId,
	page,
	onActivatePage,
	onClosePage,
	panelSend,
}: ChatTabBarProps) {
	const t = useT();
	const rows = useMemo(() => flattenTabs(conversations, elsewhere, collab), [conversations, elsewhere, collab]);
	const latestTaskFor = (c: ConversationSummary): CollabTaskSummary | undefined => {
		if (!c.sessionId || !collab) return undefined;
		const st = collab[normalizeCollabCwd(c.cwd)];
		if (!st) return undefined;
		const link = st.links.find((l) => l.childSessionId === c.sessionId);
		if (!link) return undefined;
		return st.tasks.filter((x) => x.linkId === link.linkId).sort((a, b) => b.createdAt - a.createdAt)[0];
	};
	/** 已「点过一次」的别处会话标签（过户确认）。 */
	const [armed, setArmed] = useState<string | null>(null);
	const [pendingClose, setPendingClose] = useState<ConversationSummary | null>(null);

	if (rows.length === 0 && !page) return null;

	const closeTab = (c: ConversationSummary) => {
		const risky = c.isStreaming || subagentCount(conversations, c.id) > 0;
		if (risky) {
			setPendingClose(c);
			return;
		}
		panelSend({ type: "dismiss_conversation", id: c.id });
	};

	return (
		<div className="chat-tabs" role="tablist" aria-label={t("runningConversations")}>
			{rows.map((row) => {
				// ---- 别处的会话：只读标签，两次点击 = 过户 ----
				if (row.elsewhere) {
					const w = row.elsewhere;
					const canTakeover = Boolean(w.owner && w.convId);
					const confirming = armed === row.key;
					return (
						<div
							key={row.key}
							className={`chat-tab elsewhere${confirming ? " armed" : ""}`}
							title={`${t("elsewhereTip")}\n${w.cwd}`}
							onMouseLeave={() => setArmed((k) => (k === row.key ? null : k))}
						>
							<button
								type="button"
								className="chat-tab-main"
								disabled={!canTakeover}
								onClick={() => {
									if (!canTakeover || !w.owner || !w.convId) return;
									if (!confirming) {
										setArmed(row.key);
										return;
									}
									setArmed(null);
									panelSend({ type: "take_over_conversation", owner: w.owner, id: w.convId });
								}}
							>
								<span className="chat-tab-flag">{t("elsewhereBadge")}</span>
								<span className="chat-tab-title">{confirming ? t("takeoverConfirm") : w.title}</span>
								{w.hasQuestion && w.owner && w.convId && (
									<span
										className="chat-tab-badge question clickable"
										title={t("takeoverHasQuestion")}
										onClick={(e) => {
											e.stopPropagation();
											panelSend({ type: "peek_elsewhere_question", owner: w.owner!, id: w.convId! });
										}}
									>
										?
									</span>
								)}
								{w.isStreaming && <span className="chat-tab-dot streaming" title={t("streaming")} />}
							</button>
						</div>
					);
				}

				// ---- 本客户端的会话 ----
				const c = row.conv as ConversationSummary;
				const active = !page && c.id === activeConversationId;
				const pending = switchPending(c, c.sessionFile, c.sessionId, pendingConversationId, pendingSessionPath);
				const status = resolveSessionStatus({
					task: latestTaskFor(c),
					conv: c,
					isApproval: !!approvalId && approvalId === c.id,
				});
				return (
					<div
						key={row.key}
						className={`chat-tab${active ? " active" : ""}${pending ? " pending" : ""}`}
						title={`${c.title}${c.cwd ? ` — ${c.cwd}` : ""}`}
						onMouseLeave={() => setArmed((k) => (k === row.key ? null : k))}
						onAuxClick={(e) => {
							// 中键 = 关闭（与编辑器标签一致）
							if (e.button === 1) {
								e.preventDefault();
								closeTab(c);
							}
						}}
					>
						<button
							type="button"
							className="chat-tab-main"
							role="tab"
							aria-selected={active}
							aria-busy={pending || undefined}
							onClick={() => {
								setArmed(null);
								// 当前标签也要经过 panelSend：插件页中点击它应退出插件并返回会话。
								onClosePage?.();
								const target = switchTarget(
									c,
									c.sessionFile,
									c.sessionId,
									c.id === activeConversationId && !!(pendingSessionPath || pendingConversationId),
								);
								if (!pending && target) panelSend(target);
							}}
						>
							{row.depth > 0 && <span className="chat-tab-indent">↳</span>}
							{c.isSubagent && <span className="chat-tab-flag">{t("subagentBadge")}</span>}
							{c.isEphemeral && <span className="chat-tab-flag">{t("ephemeralBadge")}</span>}
							<span className="chat-tab-title">{c.title}</span>
							<CollabStatusIcon status={status} className="chat-tab-status" />
						</button>
						<button
							type="button"
							className="chat-tab-act close"
							title={t("dismissConversation")}
							onClick={(e) => {
								e.stopPropagation();
								closeTab(c);
							}}
						>
							<FiX />
						</button>
					</div>
				);
			})}
			{page && (
				<div className="chat-tab workspace-page-tab active" data-page-id={page.id}>
					<button type="button" className="chat-tab-main" role="tab" aria-selected onClick={onActivatePage}>
						{page.kind === "settings" ? <FiSettings /> : <PluginIcon icon={page.icon} iconSvg={page.iconSvg} />}
						<span className="chat-tab-title">{page.title}</span>
					</button>
					<button type="button" className="chat-tab-act close" title={t("close")} onClick={onClosePage}>
						<FiX />
					</button>
				</div>
			)}
			<button
				type="button"
				className="chat-tab-new"
				title={t("newChat")}
				onClick={() => {
					onClosePage?.();
					panelSend({ type: "new_chat" });
				}}
			>
				<FiMessageSquare />
			</button>
			{pendingClose && (
				<ConfirmDialog
					title={t("dismissConversationConfirm")}
					confirmLabel={t("dismissConversation")}
					danger
					onClose={() => setPendingClose(null)}
					onConfirm={() => panelSend({ type: "dismiss_conversation", id: pendingClose.id, force: true })}
				>
					{pendingClose.title}
				</ConfirmDialog>
			)}
		</div>
	);
}
