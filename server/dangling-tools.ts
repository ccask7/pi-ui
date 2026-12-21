/**
 * 悬空 toolCall 检测与修复（issue #280）。
 *
 * 背景：流式中模型卡死 → 工具看门狗 abort 无效 → forceResetConversation
 * dispose 在飞运行时并从磁盘重建。内存里未落盘的工具结果静默蒸发，
 * 会话文件尾留下一个「有调用、无结果」的悬空 toolCall；重建后继续
 * prompt 会把非法转录链喂给 provider——请求有发起迹象但零落盘、零报错，
 * 用户在往黑洞里打字。
 *
 * 本模块：
 * - findDanglingToolCalls：纯函数，消息/条目数组里找「有调用、无后继结果」的 toolCall；
 * - healDanglingToolCallFile：落盘版，文件尾追加合成 toolResult（append-only，不改历史字节）；
 * - 合成结果文案：DANGLING_TOOL_RESULT_TEXT（中英各一，toolResult content 只带一条文本）。
 */
import { appendFileSync, closeSync, existsSync, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { randomUUID } from "node:crypto";

export const DANGLING_TOOL_RESULT_TEXT =
	"（系统：上一次运行被强制终止（工具执行超时/模型流卡死），该工具调用没有返回结果。为避免对话记录损坏，已自动填入一条合成结果。请根据需要重新执行该工具或继续对话。）";
export const DANGLING_TOOL_RESULT_TEXT_EN =
	"(System: the previous run was force-terminated (tool timeout / hung model stream) and this tool call never returned. A synthetic result was inserted automatically to keep the transcript valid. Re-run the tool or continue as needed.)";

export interface DanglingToolCall {
	toolCallId: string;
	toolName: string;
}

interface ContentBlock {
	type?: unknown;
	id?: unknown;
	name?: unknown;
	toolCallId?: unknown;
	toolName?: unknown;
}

function toolCallsOfMessage(msg: unknown): DanglingToolCall[] {
	if (typeof msg !== "object" || msg === null) return [];
	const m = msg as { role?: unknown; content?: unknown };
	if (m.role !== "assistant" || !Array.isArray(m.content)) return [];
	const out: DanglingToolCall[] = [];
	for (const b of m.content as ContentBlock[]) {
		if (typeof b !== "object" || b === null || b.type !== "toolCall") continue;
		const id = typeof b.id === "string" ? b.id : "";
		if (!id) continue;
		const name = typeof b.name === "string" && b.name ? b.name : "unknown";
		out.push({ toolCallId: id, toolName: name });
	}
	return out;
}

function toolResultIdsOfMessage(msg: unknown): Set<string> {
	const ids = new Set<string>();
	if (typeof msg !== "object" || msg === null) return ids;
	const m = msg as { role?: unknown; toolCallId?: unknown; content?: unknown };
	if (m.role === "toolResult" && typeof m.toolCallId === "string") ids.add(m.toolCallId);
	// 兼容：个别版本把结果放在 content 块里。
	if (Array.isArray(m.content)) {
		for (const b of m.content as ContentBlock[]) {
			if (typeof b !== "object" || b === null) continue;
			if ((b.type === "toolResult" || b.type === "tool_result") && typeof b.toolCallId === "string") {
				ids.add(b.toolCallId);
			}
		}
	}
	return ids;
}

function messagesOfEntries(entries: unknown[]): unknown[] {
	return entries.map((e) => {
		if (typeof e === "object" && e !== null && "message" in e) {
			const msg = (e as { message?: unknown }).message;
			if (typeof msg === "object" && msg !== null && "role" in msg) return msg;
		}
		return e;
	});
}

/**
 * 会话条目（带 id/parentId）按当前叶节点的 parentId 链还原当前分支；
 * 物理文件里可能残留废弃分支的历史消息，不能拿它们做尾部判断。
 * 纯 Message[]（无条目结构）返回 null，由调用方按原顺序处理。
 */
function entriesOnCurrentBranch(entries: unknown[]): unknown[] | null {
	const byId = new Map<string, Record<string, unknown>>();
	let leafId: string | null = null;
	let hasEntryStructure = false;
	for (const raw of entries) {
		if (typeof raw !== "object" || raw === null) continue;
		const rec = raw as Record<string, unknown>;
		if (typeof rec.type !== "string" && !("parentId" in rec)) continue;
		hasEntryStructure = true;
		// SDK 的 byId/leafId 均不收录 session header。
		if (rec.type === "session" || typeof rec.id !== "string") continue;
		byId.set(rec.id, rec);
		leafId = rec.id;
	}
	if (!hasEntryStructure) return null;
	if (leafId === null) return [];
	const chain: unknown[] = [];
	const visited = new Set<string>();
	let cur: string | null = leafId;
	while (cur !== null && !visited.has(cur)) {
		visited.add(cur);
		const entry = byId.get(cur);
		if (!entry) break;
		chain.push(entry);
		cur = typeof entry.parentId === "string" ? entry.parentId : null;
	}
	chain.reverse();
	return chain;
}

/**
 * 找悬空 toolCall：出现过调用、但之后没有任何 toolResult 与之配对的。
 * 输入既可以是 Message[]（内存 agent.state.messages），也可以是
 * SessionManager entry[]（带 { message } 包装的落盘条目）——统一按顺序扫。
 */
export function findDanglingToolCalls(messagesOrEntries: unknown[]): DanglingToolCall[] {
	const messages = messagesOfEntries(messagesOrEntries);
	const calls: { call: DanglingToolCall; index: number }[] = [];
	const results = new Map<string, number[]>();
	messages.forEach((msg, index) => {
		for (const c of toolCallsOfMessage(msg)) calls.push({ call: c, index });
		for (const id of toolResultIdsOfMessage(msg)) {
			let arr = results.get(id);
			if (!arr) {
				arr = [];
				results.set(id, arr);
			}
			arr.push(index);
		}
	});
	const out: DanglingToolCall[] = [];
	const seen = new Set<string>();
	for (const { call, index } of calls) {
		const later = (results.get(call.toolCallId) ?? []).some((ri) => ri > index);
		if (!later && !seen.has(call.toolCallId)) {
			seen.add(call.toolCallId);
			out.push(call);
		}
	}
	return out;
}

/**
 * 只找当前消息尾可以安全补结果的悬空调用。
 *
 * 工具结果必须紧跟携带对应 toolCall 的 assistant 消息（同一组可有多条结果）。
 * 历史深处或 abandoned branch 的悬空调用不能追加到当前文件尾修复：中间隔着
 * user/assistant 消息时，合成结果自身就会变成 orphan toolResult，被 OpenAI
 * 兼容端点以 400 拒绝。遇到这种情况保持原样，让上层走转录修复/新建对话。
 */
export function findTrailingDanglingToolCalls(messagesOrEntries: unknown[]): DanglingToolCall[] {
	const branch = entriesOnCurrentBranch(messagesOrEntries);
	const messages = messagesOfEntries(branch ?? messagesOrEntries);
	let i = messages.length - 1;
	// 跳过文件尾的会话元数据，但不能越过任何其他角色的消息。
	while (i >= 0) {
		const role = (messages[i] as { role?: unknown })?.role;
		if (typeof role === "string") break;
		i--;
	}
	const resultIds = new Set<string>();
	while (i >= 0 && (messages[i] as { role?: unknown })?.role === "toolResult") {
		for (const id of toolResultIdsOfMessage(messages[i])) resultIds.add(id);
		i--;
	}
	if (i < 0 || (messages[i] as { role?: unknown })?.role !== "assistant") return [];
	return toolCallsOfMessage(messages[i]).filter((call) => !resultIds.has(call.toolCallId));
}

function parseTranscriptEntries(raw: string): { entries: unknown[]; lastId: string | null } {
	const lines = raw.split("\n");
	const entries: unknown[] = [];
	let lastId: string | null = null;
	for (const line of lines) {
		if (!line.trim()) continue;
		try {
			const parsed: unknown = JSON.parse(line);
			entries.push(parsed);
			if (typeof parsed === "object" && parsed !== null && typeof (parsed as { id?: unknown }).id === "string") {
				lastId = (parsed as { id: string }).id;
			}
		} catch {
			// 脏行：SDK 加载时同样跳过，这里忽略。
		}
	}
	return { entries, lastId };
}

/** 追加前确认文件非空时以换行结尾，避免两条 JSONL 拼成一行。 */
function ensureTrailingNewline(filePath: string): boolean {
	let fd: number;
	try {
		fd = openSync(filePath, "r");
	} catch {
		return false;
	}
	try {
		const size = fstatSync(fd).size;
		if (size === 0) return true;
		const last = Buffer.allocUnsafe(1);
		readSync(fd, last, 0, 1, size - 1);
		if (last[0] !== 0x0a) appendFileSync(filePath, "\n", "utf8");
		return true;
	} catch {
		return false;
	} finally {
		closeSync(fd);
	}
}

function appendSyntheticToolResults(filePath: string, dangling: DanglingToolCall[], lastId: string | null): number {
	try {
		if (!ensureTrailingNewline(filePath)) return -1;
		let parentId = lastId;
		for (const d of dangling) {
			const id = `synthetic-tool-result-${randomUUID().slice(0, 8)}`;
			const entry = {
				type: "message",
				id,
				parentId,
				timestamp: new Date().toISOString(),
				message: {
					role: "toolResult",
					toolCallId: d.toolCallId,
					toolName: d.toolName,
					content: [{ type: "text", text: `${DANGLING_TOOL_RESULT_TEXT}\n${DANGLING_TOOL_RESULT_TEXT_EN}` }],
					isError: true,
					timestamp: Date.now(),
				},
			};
			const line = JSON.stringify(entry);
			if (!existsSync(filePath)) return -1;
			appendFileSync(filePath, `${line}\n`, "utf8");
			parentId = id;
		}
		return dangling.length;
	} catch {
		return -1;
	}
}

/**
 * 复用调用方刚解析好的记录做尾部悬空修复：仅当尾部确实有悬空调用时才校验
 * 文件未变化并追加。若检测到外部写入（内容与扫描时不一致），重新读取文件并
 * 按最新内容重新判断，绝不用旧的 lastId 追加。
 */
export function healDanglingToolCallsFromScan(
	filePath: string,
	rawAtScan: string,
	entries: unknown[],
	lastId: string | null,
): number {
	const dangling = findTrailingDanglingToolCalls(entries);
	if (dangling.length === 0) return 0;
	let current: string;
	try {
		current = readFileSync(filePath, "utf8");
	} catch {
		return -1;
	}
	if (current !== rawAtScan) return healDanglingToolCallFile(filePath);
	return appendSyntheticToolResults(filePath, dangling, lastId);
}

/**
 * 落盘修复：向会话文件尾追加合成 toolResult（每条悬空调用一条），
 * parentId 链式接在当前尾行之后。append-only——历史字节不动，无需备份。
 * 返回追加条数（0 = 健康，无需处理；-1 = 文件不可读/不可写）。
 */
export function healDanglingToolCallFile(filePath: string): number {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return -1;
	}
	const { entries, lastId } = parseTranscriptEntries(raw);
	if (entries.length === 0) return 0;
	const dangling = findTrailingDanglingToolCalls(entries);
	if (dangling.length === 0) return 0;
	return appendSyntheticToolResults(filePath, dangling, lastId);
}
