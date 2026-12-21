/**
 * Compaction transcript markers + transcript repair (issue #235).
 *
 * 背景：ccui 在 compaction_start 时往会话 JSONL 尾追加一行自有的 custom
 * 标记（crash-safe 的"正在压缩"记录），compaction_end 时原地改写为完成标记。
 * 0.90.x 用硬编码 id（ccui-compaction-pending / -done），多次压缩后文件
 * 里出现多个同名 entry；SDK 的 byId 索引是 last-wins，leaf 又是文件最后一行，
 * 若标记恰为末行则新消息的 parentId 记成共享 id，下次 open 回溯 parent 链成环，
 * getBranch 死循环 push 直到 V8 抛 RangeError: Invalid array length，整个会话
 * 打不开（"Failed to initialize session"）。
 *
 * 本模块：
 * - makeCompactionMarkerId：每次压缩唯一 id，根除新坏文件；
 * - repairSessionTranscript：纯函数，移除残留 pending（其子节点旁路到 pending
 *   的 parent，marker 对 LLM 上下文零贡献）＋ 重复 id 改名 ＋ 重复 id 引用改指
 *   最近的前序同名 ＋ 环路截断。只改坏行，其余字节不动；
 * - repairSessionFile：落盘版，改前写 <原名>.bak（已存在则保留最早那份）；
 * - looksLikeChainCorruption：识别链损坏报错，供 open 重试分支用。
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

export const COMPACTION_PENDING_TYPE = "ccui/compaction-pending";
export const COMPACTION_DONE_TYPE = "ccui/compaction-done";

/** 0.90.x 写死的 id——repair 用来识别存量坏标记。 */
const LEGACY_PENDING_ID = "ccui-compaction-pending";
const LEGACY_DONE_ID = "ccui-compaction-done";

type MarkerKind = "pending" | "done";

/** 每次压缩唯一 id：Date.now 保证先后可辨，random 保证同毫秒不撞。 */
export function makeCompactionMarkerId(kind: MarkerKind): string {
	return `ccui-compaction-${kind}-${Date.now().toString(36)}-${randomUUID().slice(0, 8)}`;
}

function markerKindOf(entry: unknown): MarkerKind | null {
	if (typeof entry !== "object" || entry === null) return null;
	const e = entry as { type?: unknown; customType?: unknown; id?: unknown };
	if (e.type !== "custom" || typeof e.id !== "string") return null;
	if (e.customType === COMPACTION_PENDING_TYPE) return "pending";
	if (e.customType === COMPACTION_DONE_TYPE) return "done";
	// 兜底：customType 丢失的手工改坏文件，按 id 前缀认（SDK 自生成的 id 不带此前缀）。
	if (e.id === LEGACY_PENDING_ID || e.id.startsWith(`${LEGACY_PENDING_ID}-`)) return "pending";
	if (e.id === LEGACY_DONE_ID || e.id.startsWith(`${LEGACY_DONE_ID}-`)) return "done";
	return null;
}

export interface TranscriptRepairResult {
	text: string;
	changed: boolean;
	/** 移除的残留 pending 标记数（被打断的压缩） */
	removedPending: number;
	/** 重复 id 改名数 */
	renamedIds: number;
	/** parentId 改指数（pending 子节点旁路＋重复 id 改指） */
	rewiredParents: number;
	/** 截断的 parent 环数 */
	cyclesBroken: number;
	/** 有压缩被打断——调用方弹"可 /compact 重试"提示 */
	interrupted: boolean;
}

interface Slot {
	raw: string;
	entry: Record<string, unknown> | null;
	removed: boolean;
	dirty: boolean;
	finalId: string | null;
}

function parentIdOf(entry: Record<string, unknown>): string | null {
	const p = entry.parentId;
	return typeof p === "string" ? p : null;
}

/** 一次扫描同时返回修复结果和尾部检查所需的已解析记录（调用方只在本次操作内短期使用）。 */
export interface TranscriptScanResult {
	result: TranscriptRepairResult;
	/** 所有成功解析的 JSONL 值（保持原文件顺序，脏行/空行已跳过）。 */
	entries: unknown[];
	/** 原文件最后一个带字符串 id 的有效记录 id。 */
	lastId: string | null;
}

/**
 * 修复会话转录文本并保留本次解析结果。健康文件原样返回（changed=false，text === raw）。
 * 有坏必修：pending 残留→删（子节点旁路）；重复 id→首个保留、其余改名，
 * 引用改指最近前序同名；残余环→截断。调用方负责落盘＋备份（见 repairSessionFile）。
 */
export function scanSessionTranscript(raw: string): TranscriptScanResult {
	const result: TranscriptRepairResult = {
		text: raw,
		changed: false,
		removedPending: 0,
		renamedIds: 0,
		rewiredParents: 0,
		cyclesBroken: 0,
		interrupted: false,
	};
	const lines = raw.split("\n");
	const parsedEntries: unknown[] = [];
	let lastId: string | null = null;
	const slots: Slot[] = lines.map((line) => {
		if (!line.trim()) return { raw: line, entry: null, removed: false, dirty: false, finalId: null };
		try {
			const parsed: unknown = JSON.parse(line);
			parsedEntries.push(parsed);
			if (typeof parsed === "object" && parsed !== null) {
				const id = (parsed as { id?: unknown }).id;
				if (typeof id === "string") lastId = id;
				return {
					raw: line,
					entry: parsed as Record<string, unknown>,
					removed: false,
					dirty: false,
					finalId: typeof id === "string" ? id : null,
				};
			}
		} catch {
			// 脏行：SDK 加载时同样跳过，这里原样保留。
		}
		return { raw: line, entry: null, removed: false, dirty: false, finalId: null };
	});

	// 第 1 步：移除残留 pending，记录 id→parent 供子节点旁路。
	const pendingParent = new Map<string, string | null>();
	for (const s of slots) {
		if (!s.entry || markerKindOf(s.entry) !== "pending") continue;
		const id = typeof s.entry.id === "string" ? s.entry.id : null;
		if (!id) continue;
		s.removed = true;
		result.removedPending += 1;
		if (!pendingParent.has(id)) pendingParent.set(id, parentIdOf(s.entry));
	}
	if (pendingParent.size > 0) {
		const resolveBypass = (id: string): string | null => {
			// pending 套 pending 理论上不存在，visited 防万一。
			const seen = new Set<string>();
			let cur: string | null = id;
			while (cur !== null && pendingParent.has(cur) && !seen.has(cur)) {
				seen.add(cur);
				cur = pendingParent.get(cur) ?? null;
			}
			return cur;
		};
		for (const s of slots) {
			if (s.removed || !s.entry) continue;
			const p = parentIdOf(s.entry);
			if (p === null || !pendingParent.has(p)) continue;
			const next = resolveBypass(p);
			if (next === p) continue;
			if (next === null) {
				// pending 本就没有 parent（首行标记）——子节点提升为根。
				s.entry.parentId = null;
			} else {
				s.entry.parentId = next;
			}
			s.dirty = true;
			result.rewiredParents += 1;
		}
	}

	// 第 2 步：重复 id 改名（首个保留），引用改指"最近的前序同名"。
	// 先算每行的最终 id，再统一改引用，避免先改后认错。
	const live = slots.filter((s) => !s.removed && s.entry && s.finalId !== null);
	const seenIds = new Set<string>();
	const takenIds = new Set<string>();
	for (const s of live) takenIds.add(s.finalId as string);
	const dupSeq = new Map<string, number>();
	for (const s of live) {
		const id = s.finalId as string;
		if (!seenIds.has(id)) {
			seenIds.add(id);
			continue;
		}
		let k = (dupSeq.get(id) ?? 0) + 1;
		let candidate = `${id}--dup-${k}`;
		while (takenIds.has(candidate)) {
			k += 1;
			candidate = `${id}--dup-${k}`;
		}
		dupSeq.set(id, k);
		s.finalId = candidate;
		takenIds.add(candidate);
		result.renamedIds += 1;
	}
	const dupIds = new Set<string>();
	{
		const counts = new Map<string, number>();
		for (const s of live) {
			const orig = typeof s.entry?.id === "string" ? s.entry.id : null;
			if (orig) counts.set(orig, (counts.get(orig) ?? 0) + 1);
		}
		for (const [id, c] of counts) if (c > 1) dupIds.add(id);
	}
	if (dupIds.size > 0) {
		// origId → 按行序排好的 (行号, 最终id)
		const occ = new Map<string, Array<{ idx: number; finalId: string }>>();
		live.forEach((s, i) => {
			const orig = typeof s.entry?.id === "string" ? s.entry.id : null;
			if (!orig || !dupIds.has(orig)) return;
			let arr = occ.get(orig);
			if (!arr) {
				arr = [];
				occ.set(orig, arr);
			}
			arr.push({ idx: i, finalId: s.finalId as string });
		});
		live.forEach((s, i) => {
			if (!s.entry) return;
			const p = parentIdOf(s.entry);
			if (p === null || !dupIds.has(p)) return;
			const arr = occ.get(p) as Array<{ idx: number; finalId: string }>;
			let target: string | null = null;
			for (const o of arr) {
				if (o.idx < i) target = o.finalId;
				else break;
			}
			// 引用落在全部同名之前（正常追加不可能，手改文件才有）——保持悬空，
			// SDK 按 orphan 截断，安全降级。
			if (target === null || target === p) return;
			s.entry.parentId = target;
			s.dirty = true;
			result.rewiredParents += 1;
		});
		// 应用改名。
		for (const s of live) {
			if (!s.entry || s.finalId === null || s.entry.id === s.finalId) continue;
			s.entry.id = s.finalId;
			s.dirty = true;
		}
	}

	// 第 3 步：残余环截断（纵深防御——前两步之后正常已无环）。
	// byId 语义与 SDK 一致：同名取其一（此时已无重复）。
	// checked 记录本次调用中已确认无环（或已断环）的节点，避免健康长链逐节点
	// 重复回溯祖先；每条边在整次修复里最多展开一次，整体 O(n)。
	if (live.length > 0) {
		const byId = new Map<string, Slot>();
		for (const s of live) if (s.finalId !== null) byId.set(s.finalId, s);
		const checked = new Set<string>();
		for (const s of live) {
			if (!s.entry || s.finalId === null || checked.has(s.finalId)) continue;
			const seen = new Set<string>([s.finalId]);
			let prev = s;
			let cur = parentIdOf(s.entry);
			while (cur !== null && !checked.has(cur)) {
				if (seen.has(cur)) {
					prev.entry!.parentId = null;
					prev.dirty = true;
					result.cyclesBroken += 1;
					break;
				}
				const next = byId.get(cur);
				if (!next?.entry) break;
				seen.add(cur);
				prev = next;
				cur = parentIdOf(next.entry);
			}
			for (const id of seen) checked.add(id);
		}
	}

	const anyChange =
		result.removedPending > 0 || result.renamedIds > 0 || result.rewiredParents > 0 || result.cyclesBroken > 0;
	if (!anyChange) return { result, entries: parsedEntries, lastId };
	result.changed = true;
	result.interrupted = result.removedPending > 0;
	const out: string[] = [];
	for (const s of slots) {
		if (s.removed) continue;
		out.push(s.dirty && s.entry ? JSON.stringify(s.entry) : s.raw);
	}
	result.text = out.join("\n");
	return { result, entries: parsedEntries, lastId };
}

/** 兼容入口：只返回修复结果。 */
export function repairSessionTranscript(raw: string): TranscriptRepairResult {
	return scanSessionTranscript(raw).result;
}

export interface SessionFileRepair extends TranscriptRepairResult {
	file: string;
	/** 备份路径；null = 文件健康、无需备份 */
	backup: string | null;
}

export interface SessionFileRepairScan {
	repair: SessionFileRepair | null;
	/** 仅当文件健康、未改写时提供：原文本与已解析记录，供同一轮尾部检查复用。 */
	healthy?: {
		raw: string;
		entries: unknown[];
		lastId: string | null;
	};
}

/**
 * 落盘版修复（带一次扫描结果）：健康文件只读不写并返回已解析记录；坏文件先写
 * <原名>.bak（已存在则保留最早那份，不覆盖），再写回修复文本。读失败/写失败
 * repair 为 null（调用方走原有回退路径）。
 */
export function repairSessionFileWithScan(filePath: string): SessionFileRepairScan {
	let raw: string;
	try {
		raw = readFileSync(filePath, "utf8");
	} catch {
		return { repair: null };
	}
	const scan = scanSessionTranscript(raw);
	const r = scan.result;
	if (!r.changed) {
		return {
			repair: { ...r, file: filePath, backup: null },
			healthy: { raw, entries: scan.entries, lastId: scan.lastId },
		};
	}
	try {
		const bak = `${filePath}.bak`;
		if (!existsSync(bak)) writeFileSync(bak, raw, "utf8");
		writeFileSync(filePath, r.text, "utf8");
		return { repair: { ...r, file: filePath, backup: bak } };
	} catch {
		return { repair: null };
	}
}

/** 兼容入口：文件健康打开前不写、无备份。 */
export function repairSessionFile(filePath: string): SessionFileRepair | null {
	return repairSessionFileWithScan(filePath).repair;
}

/** 链损坏的典型报错（SDK getBranch 死循环 → V8 RangeError）。 */
export function looksLikeChainCorruption(err: unknown): boolean {
	const msg = err instanceof Error ? `${err.name}: ${err.message}` : String(err);
	return /invalid array length|maximum call stack|too much recursion/i.test(msg);
}
