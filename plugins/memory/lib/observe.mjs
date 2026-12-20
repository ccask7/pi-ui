/**
 * P0 可观测性：事件流 + 每条聚合统计。
 *
 * 设计约束（见 .review/plan-pages-v4.md §6）：
 *   - events 是**可丢弃的诊断数据**：按天一个文件，单文件超过上限滚到 `.2`/`.3`，
 *     只保留 N 天。滚动与清理都挂在 append 路径上（写入前查大小、每 N 次扫一次目录），
 *     不引入任何定时器。
 *   - stats.json 是**长期唯一真源**：append 时同步累加，永不用 events 重算覆盖
 *     （events 只留 30 天，重算会把更早的计数清零，而淘汰判据依赖长期计数）。
 *   - 不记内容，只记 id / 工具名 / 事件类型 —— 事件文件随库增长，必须能安全分享。
 *   - batch 模式把同一轮事件与统计合并到 flush 一次落盘（同步批量追加，无定时器）。
 *
 * 事件行：{at, ev, id?, n?, src?, conv, turn}
 *   ev: turn(每轮一条) | call(工具调用) | hint(注入) | search(检索命中) |
 *       read(显式读) | use(被证实用上) | ignore(推了没用) | lint(体检)
 */
import {
	appendFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	statSync,
	unlinkSync,
	writeFileSync,
	renameSync,
} from "node:fs";
import { join } from "node:path";
const DAY_MS = 24 * 60 * 60 * 1000;
const EV_FIELD = { hint: "hint", search: "search", read: "read", use: "used", ignore: "ignored" };
function dayKey(ms) {
	return new Date(ms).toISOString().slice(0, 10);
}
export function createObserver({
	dataDir,
	keepDays = 30,
	maxBytes = 5 * 1024 * 1024,
	pruneEvery = 20,
	now = () => Date.now(),
	log = () => {},
	batch = false,
} = {}) {
	const eventsDir = join(dataDir, "events");
	const statsFile = join(dataDir, "stats.json");
	let stats = {};
	let appends = 0;
	let eventWrites = 0;
	let statWrites = 0;
	const turns = new Map();
	let dirty = false;
	/** 批量模式按运行键隔离缓冲：一个对话结束/丢弃不会影响其他对话未提交的统计。 */
	const buffers = new Map();
	const bufKey = (conv, runId) => String(runId || conv || "global");
	function bufOf(key) {
		let b = buffers.get(key);
		if (!b) buffers.set(key, (b = { events: [], bumps: [] }));
		return b;
	}
	function allPendingBumps() {
		const out = [];
		for (const b of buffers.values()) out.push(...b.bumps);
		return out;
	}
	function ensureDir() {
		try {
			mkdirSync(eventsDir, { recursive: true });
		} catch (err) {
			log("warn", `事件目录不可建：${err instanceof Error ? err.message : String(err)}`);
		}
	}
	function loadStats() {
		try {
			const raw = JSON.parse(readFileSync(statsFile, "utf8"));
			if (raw && typeof raw === "object" && raw.records && typeof raw.records === "object") stats = raw.records;
		} catch {
		}
	}
	function persistStats() {
		if (!dirty) return;
		const tmp = `${statsFile}.tmp`;
		try {
			writeFileSync(tmp, JSON.stringify({ version: 1, updatedAt: now(), records: stats }), "utf8");
			renameSync(tmp, statsFile);
			dirty = false;
			statWrites += 1;
		} catch (err) {
			log("warn", `统计落盘失败：${err instanceof Error ? err.message : String(err)}`);
		}
	}
	function currentFile(at) {
		const base = join(eventsDir, `${dayKey(at)}.jsonl`);
		if (!existsSync(base) || statSync(base).size < maxBytes) return base;
		for (let n = 2; n < 1000; n++) {
			const next = join(eventsDir, `${dayKey(at)}.${n}.jsonl`);
			if (!existsSync(next) || statSync(next).size < maxBytes) return next;
		}
		return base;
	}
	function prune(at) {
		let names = [];
		try {
			names = readdirSync(eventsDir);
		} catch {
			return;
		}
		const cutoff = at - keepDays * DAY_MS;
		for (const name of names) {
			const m = /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.jsonl$/.exec(name);
			if (!m) continue;
			const day = Date.parse(`${m[1]}T00:00:00Z`);
			if (!Number.isFinite(day) || day >= cutoff) continue;
			try {
				unlinkSync(join(eventsDir, name));
			} catch {
			}
		}
	}
	function writeEvents(events) {
		if (!Array.isArray(events) || !events.length) return;
		const lines = events.map((e) => JSON.stringify(e.at ? e : { at: now(), ...e })).join("\n");
		try {
			ensureDir();
			appendFileSync(currentFile(events[events.length - 1].at ?? now()), `${lines}\n`, "utf8");
			eventWrites += 1;
			const before = appends;
			appends += events.length;
			if (Math.floor(appends / pruneEvery) !== Math.floor(before / pruneEvery)) prune(now());
		} catch (err) {
			log("warn", `事件写入失败：${err instanceof Error ? err.message : String(err)}`);
		}
	}
	function bumpNow(id, field, at) {
		if (!id) return;
		const row = (stats[id] = stats[id] ?? {
			hint: 0,
			search: 0,
			read: 0,
			used: 0,
			ignored: 0,
			lastHit: null,
			lastUse: null,
			lastIgnore: null,
		});
		row[field] = (Number(row[field]) || 0) + 1;
		if (field === "hint" || field === "search" || field === "read") row.lastHit = at;
		if (field === "used") row.lastUse = at;
		if (field === "ignored") row.lastIgnore = at;
		dirty = true;
	}
	function eventRecord(evt) {
		return { at: now(), ...evt };
	}
	function emitOne(evt, conv, runId) {
		if (!batch) return writeEvents([eventRecord(evt)]);
		const key = bufKey(conv, runId);
		const b = bufOf(key);
		b.events.push(eventRecord(evt));
		if (b.events.length >= 120) flush(key);
	}
	function bump(id, field, at, conv, runId) {
		if (!id) return;
		if (!batch) return bumpNow(id, field, at);
		const b = bufOf(bufKey(conv, runId));
		b.bumps.push([id, field, at]);
		if (b.bumps.length >= 500) flush(bufKey(conv, runId));
	}
	function flush(runId) {
		if (!batch) return persistStats();
		if (runId !== undefined) {
			const key = String(runId);
			const b = buffers.get(key);
			if (!b) return;
			buffers.delete(key);
			if (b.events.length) writeEvents(b.events);
			for (const [id, field, at] of b.bumps) bumpNow(id, field, at);
			persistStats();
			return;
		}
		const events = [];
		const bumps = [];
		for (const b of buffers.values()) {
			events.push(...b.events);
			bumps.push(...b.bumps);
		}
		buffers.clear();
		if (events.length) writeEvents(events);
		for (const [id, field, at] of bumps) bumpNow(id, field, at);
		persistStats();
	}
	function discard(runId) {
		if (runId !== undefined) buffers.delete(String(runId));
		else buffers.clear();
	}
	loadStats();
	const api = {
		startTurn(conv, runId) {
			const key = conv || "global";
			const turn = (turns.get(key) ?? 0) + 1;
			turns.set(key, turn);
			emitOne({ ev: "turn", conv: key, turn }, conv, runId);
			return turn;
		},
		turnOf(conv) {
			return turns.get(conv || "global") ?? 0;
		},
		call(toolName, conv, runId) {
			emitOne({ ev: "call", n: String(toolName ?? ""), conv: conv || "global", turn: api.turnOf(conv) }, conv, runId);
		},
		search(ids, conv, runId) {
			const turn = api.turnOf(conv);
			for (const id of ids ?? []) {
				emitOne({ ev: "search", id, conv: conv || "global", turn }, conv, runId);
				bump(id, "search", now(), conv, runId);
			}
		},
		hint(ids, conv, runId) {
			const turn = api.turnOf(conv);
			for (const id of ids ?? []) {
				emitOne({ ev: "hint", id, conv: conv || "global", turn }, conv, runId);
				bump(id, "hint", now(), conv, runId);
			}
		},
		read(id, conv, runId) {
			emitOne({ ev: "read", id, conv: conv || "global", turn: api.turnOf(conv) }, conv, runId);
			bump(id, "read", now(), conv, runId);
		},
		use(id, conv, runId) {
			emitOne({ ev: "use", id, conv: conv || "global", turn: api.turnOf(conv) }, conv, runId);
			bump(id, "used", now(), conv, runId);
		},
		ignore(id, conv, runId) {
			emitOne({ ev: "ignore", id, conv: conv || "global", turn: api.turnOf(conv) }, conv, runId);
			bump(id, "ignored", now(), conv, runId);
		},
		lint(summary, runId) {
			emitOne({ ev: "lint", n: String(summary ?? "").slice(0, 120), conv: "global", turn: 0 }, "global", runId);
		},
		emitBatch(events) {
			const list = (events ?? []).map((e) => (e && typeof e === "object" ? e : { ev: String(e ?? "") }));
			writeEvents(list.map((e) => (e.at ? e : { at: now(), ...e })));
			for (const e of list) {
				const field = EV_FIELD[e.ev];
				if (e.id && field) bumpNow(String(e.id), field, Number(e.at) || now());
			}
		},
		flush,
		discard,
		statsFor(id) {
			const base = stats[id];
			const pending = allPendingBumps().filter(([bid]) => bid === id);
			if (!base && !pending.length) return null;
			const row = base ? { ...base } : { hint: 0, search: 0, read: 0, used: 0, ignored: 0, lastHit: null, lastUse: null, lastIgnore: null };
			for (const [, field, at] of pending) {
				row[field] = (Number(row[field]) || 0) + 1;
				if (field === "hint" || field === "search" || field === "read") row.lastHit = at;
				if (field === "used") row.lastUse = at;
				if (field === "ignored") row.lastIgnore = at;
			}
			return row;
		},
		allStats() {
			const pendingAll = allPendingBumps();
			if (!pendingAll.length) return stats;
			const copy = { ...stats };
			const ids = new Set(pendingAll.map(([id]) => id));
			for (const id of ids) {
				const base = copy[id];
				const row = base ? { ...base } : { hint: 0, search: 0, read: 0, used: 0, ignored: 0, lastHit: null, lastUse: null, lastIgnore: null };
				for (const [bid, field, at] of pendingAll) {
					if (bid !== id) continue;
					row[field] = (Number(row[field]) || 0) + 1;
					if (field === "hint" || field === "search" || field === "read") row.lastHit = at;
					if (field === "used") row.lastUse = at;
					if (field === "ignored") row.lastIgnore = at;
				}
				copy[id] = row;
			}
			return copy;
		},
		get writes() {
			return eventWrites + statWrites;
		},
		summarize({ sinceMs = 0 } = {}) {
			let names = [];
			try {
				names = readdirSync(eventsDir).sort();
			} catch {
				names = [];
			}
			const calls = {};
			let turns = 0;
			let hint = 0;
			let use = 0;
			let ignore = 0;
			for (const name of names) {
				const m = /^(\d{4}-\d{2}-\d{2})/.exec(name);
				if (!m) continue;
				if (sinceMs && Date.parse(`${m[1]}T00:00:00Z`) + DAY_MS <= sinceMs) continue;
				let body = "";
				try {
					body = readFileSync(join(eventsDir, name), "utf8");
				} catch {
					continue;
				}
				for (const line of body.split(/\r?\n/)) {
					const s = line.trim();
					if (!s) continue;
					let e;
					try {
						e = JSON.parse(s);
					} catch {
						continue; // 半行（崩溃留下的）直接跳过
					}
					if (e.ev === "turn") turns += 1;
					else if (e.ev === "call") calls[e.n] = (calls[e.n] ?? 0) + 1;
					else if (e.ev === "hint") hint += 1;
					else if (e.ev === "use") use += 1;
					else if (e.ev === "ignore") ignore += 1;
				}
			}
			for (const b of buffers.values()) {
				for (const e of b.events) {
					if (e.ev === "turn") turns += 1;
					else if (e.ev === "call") calls[e.n] = (calls[e.n] ?? 0) + 1;
					else if (e.ev === "hint") hint += 1;
					else if (e.ev === "use") use += 1;
					else if (e.ev === "ignore") ignore += 1;
				}
			}
			const memoryCalls = Object.entries(calls)
				.filter(([n]) => n.startsWith("memory_"))
				.reduce((sum, [, c]) => sum + c, 0);
			return {
				turns,
				calls,
				memoryCalls,
				hint,
				use,
				ignore,
				hintEffectiveness: hint > 0 ? Number((use / hint).toFixed(3)) : null,
				callRate: turns > 0 ? Number((memoryCalls / turns).toFixed(3)) : null,
			};
		},
	};
	return api;
}
