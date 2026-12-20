/** 运行态：模式权限交集、关闭时间窗排除、片段排除、统一运行对象（预算/幂等/临时记忆）。 */
import { createHash } from "node:crypto";
export const MODE_PERMS = {
	standard: { read: true, recommendHistory: true, trace: true, taskWrite: true, formalWrite: true, auto: true, stats: true },
	explore: { read: true, recommendHistory: false, trace: true, taskWrite: "trial", formalWrite: "confirm", auto: false, stats: true },
	readonly: { read: true, recommendHistory: true, trace: true, taskWrite: false, formalWrite: false, auto: false, stats: false },
	off: { read: false, recommendHistory: false, trace: false, taskWrite: false, formalWrite: false, auto: false, stats: false },
};
export const EXPLORE_ALLOWED_NATURES = ["env_fact", "constraint", "glossary", "preference", "fact", "exception"];
const ROLL_BASE1 = 0x9e3779b1;
const ROLL_BASE2 = 0x85ebca6b;
const maskRank = (mode) => ({ standard: 0, explore: 1, readonly: 2, off: 3 })[mode] ?? 0;
const stricterMode = (a, b) => (maskRank(b) > maskRank(a) ? b : a);
export function createRuntimeKit({ C, nowMs, HASH, modes, excludes, getState, audit, exclusionSegments }) {
	let runtimes = new Map();
	const rollPowCache = new Map();
	const hashExact = (text) => createHash("sha256").update(String(text ?? "")).digest("hex").slice(0, 32);
	const rollPow = (base, exp) => {
		const key = `${base}:${exp}`;
		let v = rollPowCache.get(key);
		if (v !== undefined) return v;
		v = 1 >>> 0;
		for (let i = 0; i < exp; i += 1) v = Math.imul(v, base) >>> 0;
		if (rollPowCache.size > 2048) rollPowCache.clear();
		rollPowCache.set(key, v);
		return v;
	};
	const rollHash = (vals, start, len, base) => {
		let h = 0;
		for (let i = 0; i < len; i += 1) h = (Math.imul(h, base) + vals[start + i] + 1) >>> 0;
		return h;
	};
	const codePoints = (text) => [...String(text ?? "")].map((ch) => ch.codePointAt(0) >>> 0);
	function getMode(convId) {
		return C.MODES.includes(modes.modes?.[convId]) ? modes.modes[convId] : "standard";
	}
	function activeModesFor(convId, binding) {
		if (binding?.temporary) return ["off"];
		const cid = convId || binding?.conversationId || "";
		if (Array.isArray(binding?.modesOverride) && binding.modesOverride.length) {
			const set = new Set(binding.modesOverride.filter((m) => C.MODES.includes(m)));
			set.add(getMode(cid));
			return [...set];
		}
		if (binding?.modeOverride && C.MODES.includes(binding.modeOverride)) {
			const set = new Set([binding.modeOverride]);
			set.add(getMode(cid));
			return [...set];
		}
		const out = new Set([getMode(cid)]);
		const runId = binding?.runId || "";
		const rm = modes.runModes?.[convId || binding?.conversationId || ""];
		if (rm && C.MODES.includes(rm.mode) && (rm.pending || (runId && rm.appliedRunId === runId))) out.add(rm.mode);
		const meta = runtimes.get(convId || binding?.conversationId || "");
		if (meta?.modes) for (const m of meta.modes) if (C.MODES.includes(m)) out.add(m);
		return [...out];
	}
	function permissionsFor(convId, binding) {
		const modesList = activeModesFor(convId, binding);
		const out = { modes: modesList, read: true, recommendHistory: true, trace: true, taskWrite: true, formalWrite: true, auto: true, stats: true };
		for (const m of modesList) {
			const q = MODE_PERMS[m] ?? MODE_PERMS.off;
			for (const k of ["read", "recommendHistory", "trace", "auto", "stats"]) out[k] = out[k] && q[k];
			if (q.taskWrite === false || out.taskWrite === false) out.taskWrite = false;
			else if (q.taskWrite === "trial" || out.taskWrite === "trial") out.taskWrite = "trial";
			if (q.formalWrite === false || out.formalWrite === false) out.formalWrite = false;
			else if (q.formalWrite === "confirm" || out.formalWrite === "confirm") out.formalWrite = "confirm";
		}
		return out;
	}
	function effectiveMode(convId, binding) {
		return activeModesFor(convId, binding).reduce((a, b) => stricterMode(a, b), "standard");
	}
	const isProjectOnly = (projectId) => modes.projectOnly?.[projectId] === true;
	const isConversationExcluded = (convId) => !!convId && excludes.conversations.includes(convId);
	function isMessageExcluded(convId, messageId) {
		if (isConversationExcluded(convId)) return true;
		return excludes.messages.some((m) => m.conversationId === convId && m.messageId === messageId);
	}
	function isSourceExcluded(rec) {
		if (!excludes.conversations.length && !excludes.messages.length) return false;
		const conv = rec?.source?.conversationId;
		const msg = rec?.source?.messageId;
		if (conv && isConversationExcluded(conv)) return true;
		if (conv && msg && isMessageExcluded(conv, msg)) return true;
		return false;
	}
	function purgeProvidedFor(ids) {
		const drop = new Set(ids);
		if (!drop.size) return;
		const state = getState();
		for (const k of Object.keys(state.provided ?? {})) {
			for (const entry of state.provided[k] ?? []) { if (Array.isArray(entry?.items)) entry.items = entry.items.filter((it) => !drop.has(it.id)); }
		}
	}
	function isTextExcluded(text) {
		if (!excludes.hashes.length && !(excludes.blocks?.length)) return false;
		const raw = String(text ?? "");
		if (!raw) return false;
		if (excludes.hashes.length && excludes.hashes.includes(HASH(raw))) return true;
		const blocks = excludes.blocks ?? [];
		if (!blocks.length) return false;
		const vals = codePoints(raw);
		const byLen = new Map();
		const legacy = [];
		for (const b of blocks) {
			if (b.h1 !== undefined && b.h2 !== undefined) {
				let set = byLen.get(b.len);
				if (!set) byLen.set(b.len, (set = new Set()));
				set.add(`${b.h1}:${b.h2}`);
			} else if (b.hash && b.len >= 3) legacy.push(b);
		}
		for (const [len, set] of byLen) {
			if (len > vals.length) continue;
			const p1 = rollPow(ROLL_BASE1, len - 1);
			const p2 = rollPow(ROLL_BASE2, len - 1);
			let h1 = rollHash(vals, 0, len, ROLL_BASE1);
			let h2 = rollHash(vals, 0, len, ROLL_BASE2);
			if (set.has(`${h1}:${h2}`)) return true;
			for (let i = 1; i + len <= vals.length; i += 1) {
				h1 = (Math.imul((h1 - Math.imul(vals[i - 1] + 1, p1)) >>> 0, ROLL_BASE1) + vals[i + len - 1] + 1) >>> 0;
				h2 = (Math.imul((h2 - Math.imul(vals[i - 1] + 1, p2)) >>> 0, ROLL_BASE2) + vals[i + len - 1] + 1) >>> 0;
				if (set.has(`${h1}:${h2}`)) return true;
			}
		}
		for (const b of legacy) {
			if (b.len > vals.length) continue;
			for (let i = 0; i + b.len <= vals.length; i += 1) { if (hashExact(vals.slice(i, i + b.len).map((c) => String.fromCodePoint(c)).join("")) === b.hash) return true; }
		}
		for (const seg of raw.split(/[：:，,。.!！？?；;\n]+/)) { if (excludes.hashes.includes(HASH(seg.trim()))) return true; }
		return false;
	}
	function addExclusion({ conversationId, messageId, hash, text }) {
		let changed = false;
		if (messageId && conversationId) {
			if (!isMessageExcluded(conversationId, messageId)) {
				excludes.messages.push({ conversationId, messageId, at: nowMs() });
				changed = true;
			}
		} else if (conversationId && !hash && !text) {
			if (!excludes.conversations.includes(conversationId)) {
				excludes.conversations.push(conversationId);
				changed = true;
			}
		}
		const hashes = [];
		if (hash) hashes.push(hash);
		if (text) {
			hashes.push(HASH(text));
			for (const seg of exclusionSegments(text)) {
				const vals = codePoints(seg);
				const len = vals.length;
				if (len < 3) continue;
				const h1 = rollHash(vals, 0, len, ROLL_BASE1);
				const h2 = rollHash(vals, 0, len, ROLL_BASE2);
				if (!excludes.blocks.some((b) => b.len === len && b.h1 === h1 && b.h2 === h2)) {
					excludes.blocks.push({ len, h1, h2 });
					changed = true;
				}
			}
		}
		for (const h of hashes) {
			if (h && !excludes.hashes.includes(h)) {
				excludes.hashes.push(h);
				changed = true;
			}
		}
		if (changed) {
			excludes.hashes = excludes.hashes.slice(-500);
			excludes.blocks = excludes.blocks.slice(-500);
			excludes.messages = excludes.messages.slice(-2000);
			excludes.conversations = excludes.conversations.slice(-500);
			audit({ op: "exclude-source", conversationId: conversationId ?? undefined, messageId: messageId ?? undefined });
		}
		return changed;
	}
	function createRuntime(convId) {
		return {
			runId: "",
			conversationId: convId || "global",
			projectId: "",
			decision: null,
			permissions: null,
			budget: null,
			budgets: new Map(),
			temporaryMemories: { runId: "", items: [], exceptions: [] },
			returnedIds: new Set(),
			usedIds: new Set(),
			flags: new Map(),
			task: "",
			taskFull: "",
			tools: new Set(),
			startedAt: 0,
			temporary: false,
			subagent: false,
			cwd: "",
			modes: [],
			idem: new Map(),
		};
	}
	function runtimeFor(convId) {
		const key = convId || "global";
		let rt = runtimes.get(key);
		if (!rt) runtimes.set(key, (rt = createRuntime(key)));
		return rt;
	}
	function ensureRunLocal(binding) {
		const rt = runtimeFor(binding?.conversationId);
		const bucket = rt.temporaryMemories;
		if (binding?.runId && bucket.runId && bucket.runId !== binding.runId) rt.temporaryMemories = { runId: binding.runId, items: [], exceptions: [] };
		else if (!bucket.runId && binding?.runId) bucket.runId = binding.runId;
		return rt.temporaryMemories;
	}
	const budgetKeyOf = (binding) => (binding?.runId ? `run:${binding.runId}` : `conv:${binding?.conversationId || "global"}`);
	function budgetOf(binding) {
		const rt = runtimeFor(binding?.conversationId);
		const key = budgetKeyOf(binding);
		let b = rt.budgets.get(key);
		if (!b) {
			b = { detailTokens: 0, exhausted: false, notified: false, tailSent: false, calls: new Map(), seen: new Set(), noNewNotified: false };
			rt.budgets.set(key, b);
			rt.budget = b;
		}
		return b;
	}
	function noteRunModes(convId, modesList) {
		const rt = runtimes.get(convId);
		if (!rt || !Array.isArray(modesList)) return;
		const set = new Set(Array.isArray(rt.modes) ? rt.modes : []);
		for (const m of modesList) if (C.MODES.includes(m)) set.add(m);
		rt.modes = [...set];
	}
	function runBucket(convId) {
		const rt = runtimeFor(convId);
		return { returned: rt.returnedIds, hit: rt.usedIds };
	}
	function recordRunBinding(binding) {
		if (!binding?.conversationId) return;
		const rt = runtimeFor(binding.conversationId);
		if (!rt.runId || (binding.runId && rt.runId !== binding.runId)) {
			const prevRun = rt.runId;
			rt.runId = binding.runId || rt.runId || "";
			rt.projectId = binding.projectId || rt.projectId || "";
			if (prevRun && binding.runId && prevRun !== binding.runId) rt.flags.clear();
		}
		if (!rt.startedAt) rt.startedAt = nowMs();
		if (!rt.cwd) rt.cwd = binding.cwd || "";
		if (binding.projectId) rt.projectId = binding.projectId;
	}
	return {
		runtimes,
		createRuntime,
		runtimeFor,
		ensureRunLocal,
		budgetKeyOf,
		budgetOf,
		noteRunModes,
		runBucket,
		recordRunBinding,
		getMode,
		activeModesFor,
		permissionsFor,
		effectiveMode,
		isProjectOnly,
		isConversationExcluded,
		isMessageExcluded,
		isSourceExcluded,
		purgeProvidedFor,
		isTextExcluded,
		addExclusion,
		MODE_PERMS,
		EXPLORE_ALLOWED_NATURES,
	};
}
