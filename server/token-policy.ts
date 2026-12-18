import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import type { TaskUsage, TokenPolicy } from "./protocol.js";
import {
	trimDistantToolOutputs,
	estimateMessagesTotalTokens,
	DEFAULT_PRUNE_WATERMARK,
	type AgentMessage,
} from "./context-budget.js";

const deferred =
	/^(?:subagent_(?:spawn|get_result|steer|list|stop|wait_all|templates|handoff)|delegate_task|schedule_(?:task|list|cancel)|browser_page|conversation_read|claim_files|present_files)$/;
const advanced =
	/子代理|子任务|协作|派发|并行|定时|提醒|浏览器|页面|对话|会话|交付|上传|全功能|subagent|delegat|parallel|schedul|remind|browser|page|conversation|session|present|upload|full tools/i;

// Conservative opt-in. Only subtract known built-ins from the already authorized set.
export function codingTools(prompt: string, tools: string[]) {
	if (
		!/代码|编译|构建|单测|测试|重构|修复|\b(code|compile|build|tests?|refactor|fix)\b/i.test(prompt) ||
		advanced.test(prompt)
	)
		return tools;
	return tools.filter((n) => !deferred.test(n));
}

function newUsage(): TaskUsage {
	return {
		calls: 0,
		retries: 0,
		input: 0,
		cacheRead: 0,
		cacheWrite: 0,
		output: 0,
		cost: 0,
		toolChars: Object.create(null),
		promptChars: 0,
		schemaChars: 0,
		savedChars: 0,
		paused: false,
	};
}

function eligible(m: AgentMessage) {
	return (
		m.role === "toolResult" &&
		!m.isError &&
		(m.toolName === "bash" || m.toolName === "read") &&
		m.content.length === 1 &&
		m.content[0].type === "text"
	);
}

// Use a single full anchor, never a chain of deltas. Preserve the entire result
// when rows move, many change, or a patch would be almost as long as the input.
function changedLines(prior: { id: string; raw: string }, raw: string) {
	const before = prior.raw.split("\n"),
		after = raw.split("\n");
	if (before.length !== after.length || before.length < 20) return raw;
	const changes: string[] = [];
	for (let i = 0; i < after.length; i++) {
		if (before[i] !== after[i]) changes.push(`${i + 1}: ${after[i]}`);
		if (changes.length > 20) return raw;
	}
	const delta = `[Relative to result ${prior.id}, replace these 1-based output lines only. All other lines unchanged.]\n${changes.join("\n")}`;
	return delta.length < raw.length / 2 ? delta : raw;
}

const diagnostic = /\b(error|fail(?:ed|ure)?|exception|warning|fatal|panic|traceback)\b|错误|失败|异常|警告/i;
function summarizeLog(text: string) {
	if (text.length <= 6000) return text;
	const lines = text.split("\n");
	if (lines.length < 50) return text;
	const middle = lines.slice(12, -25);
	const issues = middle.filter((line) => diagnostic.test(line));
	const omitted = middle.length - issues.length;
	if (omitted < 10) return text;
	const out = [
		...lines.slice(0, 12),
		`[Omitted ${omitted} lines of successful command output. Request narrower output if needed.]`,
		...issues,
		...lines.slice(-25),
	].join("\n");
	return out.length < text.length ? out : text;
}

// Projections never replace session messages. Each duplicate points to an earlier
// result still present in THIS request, even after a branch switch or compaction.
export function projectHistory(messages: AgentMessage[], policy: TokenPolicy, cap: number) {
	if (!policy.pruneHistory && !policy.compactOutput) return { messages, savedChars: 0 };
	let projected = messages;
	if (policy.pruneHistory && cap > 0 && estimateMessagesTotalTokens(messages) >= cap * DEFAULT_PRUNE_WATERMARK) {
		projected = trimDistantToolOutputs(messages, {
			eligible,
			minBytes: 6000,
			minLines: 160,
			headLines: 8,
			tailLines: 12,
		}).messages;
	}
	let savedChars = 0;
	const seen = new Map<string, { id: string; raw: string }>();
	const args = new Map<string, string>();
	const result = projected.map((m, i) => {
		if (m.role === "user") {
			seen.clear();
			args.clear();
		}
		if (policy.compactOutput && m.role === "assistant") {
			for (const c of m.content)
				if (c.type === "toolCall" && (c.name === "bash" || c.name === "read"))
					args.set(c.id, JSON.stringify(c.arguments));
		}
		const original = messages[i];
		if (
			m.role !== "toolResult" ||
			!eligible(m) ||
			m.content[0].type !== "text" ||
			original.role !== "toolResult" ||
			original.content[0].type !== "text"
		)
			return m;
		const raw = m.content[0].text;
		if (m !== original) {
			savedChars += original.content[0].text.length - raw.length;
			return m;
		}
		if (!policy.compactOutput || raw.length < 1000) return m;
		let text = raw;
		const input = args.get(m.toolCallId);
		if (input) {
			const key = m.toolName + " " + input;
			const prior = seen.get(key);
			if (prior?.raw === raw) text = `[Same successful result as tool call ${prior.id} above.]`;
			else if (prior && m.toolName === "read") text = changedLines(prior, raw);
			if (text === raw) seen.set(key, { id: m.toolCallId, raw });
		}
		if (text === raw && m.toolName === "bash") text = summarizeLog(raw);
		if (text === raw) return m;
		savedChars += raw.length - text.length;
		return { ...m, content: [{ ...m.content[0], text }] };
	});
	return { messages: savedChars ? result : messages, savedChars };
}

export const meters = new WeakMap<AgentSession, TaskMeter>();

export function addExtra(
	task: TaskUsage | undefined,
	kind: keyof NonNullable<TaskUsage["extra"]>,
	usage?: { totalTokens: number; cost: { total: number } },
) {
	if (!task || !usage) return;
	const extra = (task.extra ??= {});
	const bucket = (extra[kind] ??= { tokens: 0, cost: 0 });
	bucket.tokens += usage.totalTokens ?? 0;
	bucket.cost += usage.cost?.total ?? 0;
}

// Capture the initiating task, so late events can't leak into its successor.
export function trackExtra(task: TaskUsage | undefined, session: AgentSession, kind: "review" | "subagent") {
	if (!task) return () => {};
	return session.subscribe((e) => {
		if (e.type === "message_end" && e.message.role === "assistant") addExtra(task, kind, e.message.usage);
	});
}

export class TaskMeter {
	usage = newUsage();
	private last = "";
	private streak = 0;
	private warned = false;
	private started = false;
	observe(m: AgentMessage, session: AgentSession) {
		if (m.role === "user") {
			this.usage = newUsage();
			this.started = true;
			this.last = "";
			this.streak = 0;
			this.warned = false;
			return;
		}
		if (!this.started) return;
		const u = this.usage;
		if (m.role === "assistant") {
			if (!u.calls) {
				u.promptChars = session.systemPrompt?.length ?? 0;
				try {
					u.schemaChars = JSON.stringify(
						(session.agent.state.tools ?? []).map(({ name, description, parameters }) => ({
							name,
							description,
							parameters,
						})),
					).length;
				} catch {
					/* extension-defined schemas */
				}
			}
			u.calls++;
			if (m.usage?.reasoning) u.reasoning = (u.reasoning ?? 0) + m.usage.reasoning;
			for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) u[k] += m.usage?.[k] ?? 0;
			u.cost += m.usage?.cost?.total ?? 0;
		}
		if (m.role === "toolResult") {
			const text = m.content
				.filter((b) => b.type === "text")
				.map((b) => b.text)
				.join("");
			u.toolChars[m.toolName] = (u.toolChars[m.toolName] ?? 0) + text.length;
			if (this.warned || (!m.isError && (text.length < 100 || !["read", "bash"].includes(m.toolName)))) {
				this.last = "";
				this.streak = 0;
				return;
			}
			const key = createHash("sha256").update(m.toolName).update(String(m.isError)).update(text).digest("hex");
			this.streak = key === this.last ? this.streak + 1 : 1;
			this.last = key;
			if (this.streak === 3) {
				this.warned = true;
				return true;
			}
		}
	}
	overBudget(limit = 0) {
		const u = this.usage;
		return limit > 0 && u.input + u.output + u.cacheWrite >= limit;
	}
}
