/**
 * memory V3.1 旧数据生命周期迁移与只读盘点（纯逻辑，无 I/O，幂等）。
 *
 * 规则（docs/memory-v3.1-implementation.md §5.1）：
 *   - 旧默认 reviewDays=0 不能当作永久约定；按 nature 重新计算 7/30 天，且不延长原到期时间。
 *   - 缺少可靠核实时间 → 待复核；不把升级当天当成核实日。
 *   - 旧全局记录只有明确确认的稳定个人偏好保留，其余停止跨项目提供（隔离/待处理）。
 *   - 旧任务记录缺少独立 taskId（旧版借用对话 ID）→ 隔离，任何查询不得放行。
 *   - 旧试验/待定退出推荐；已删除/停用/归档/过期保持原状态。
 *   - 幂等：policyVersion=2 的记录不再处理。
 */
import * as C from "../client/core.mjs";

export const POLICY_VERSION = 2;
const DAY_MS = C.DAY_MS;
const TERMINAL = new Set([
	C.STATUS.disabled,
	C.STATUS.archived,
	C.STATUS.superseded,
	C.STATUS.expired,
]);

/** 只读盘点/迁移（返回新数组与不含正文的计数摘要）。 */
export function migrateRecords(input) {
	const now = Date.now();
	const out = [];
	const summary = {
		policyVersion: POLICY_VERSION,
		total: 0,
		legacy: 0,
		changed: 0,
		preservedTerminal: 0,
		experimentRetired: 0,
		methodReclass: 0,
		envFact: 0,
		longTermRetained: 0,
		globalQuarantined: 0,
		taskQuarantined: 0,
		unownedProject: 0,
		missingVerification: 0,
		preferenceRetained: 0,
	};
	for (const raw of input ?? []) {
		summary.total += 1;
		if ((Number(raw.policyVersion) || 0) >= POLICY_VERSION) {
			out.push(raw);
			continue;
		}
		const rec = { ...raw };
		summary.legacy += 1;
		const terminal = TERMINAL.has(rec.status) || rec.invalidated === true;
		if (terminal) summary.preservedTerminal += 1;
		let status = rec.status;
		let quarantined = rec.quarantined === true;
		let quarantineReason = rec.quarantineReason;

		// 1) 内容性质：旧数据没有 nature，按内容/类型保守分类（不默认永久约定）
		let nature = C.NATURES.includes(rec.nature) ? rec.nature : C.classifyNature(rec.content, { type: rec.type });

		// 2) 作用域依据与隔离
		let scopeBasis = rec.scopeBasis;
		if (rec.scope === "global") {
			const confirmedPreference =
				(rec.type === "preference" || nature === "preference") && rec.confirmedBy === "user";
			if (confirmedPreference) {
				scopeBasis = scopeBasis || "legacy-user-preference";
				nature = "preference";
				summary.preferenceRetained += 1;
			} else {
				quarantined = true;
				quarantineReason = quarantineReason || "legacy-global-unverified";
				if (!terminal) status = C.STATUS.needs_review;
				scopeBasis = scopeBasis || "legacy-unverified";
				summary.globalQuarantined += 1;
			}
		} else if (rec.scope === "task") {
			// 新版本地任务 ID 形如 t_xxx；旧版借用对话 ID/缺失归属一律隔离
			const validTaskId = !!rec.taskId && rec.taskId !== "unknown" && String(rec.taskId).startsWith("t_");
			if (!validTaskId) {
				quarantined = true;
				quarantineReason = quarantineReason || "legacy-task-unowned";
				if (!terminal) status = C.STATUS.needs_review;
				scopeBasis = scopeBasis || "legacy-unowned-task";
				summary.taskQuarantined += 1;
			} else {
				scopeBasis = scopeBasis || "legacy-task";
			}
		} else {
			scopeBasis = scopeBasis || "legacy-project";
			if (!rec.scopeKey || rec.scopeKey === "unknown") {
				quarantined = true;
				quarantineReason = quarantineReason || "legacy-unowned-project";
				if (!terminal) status = C.STATUS.needs_review;
				summary.unownedProject += 1;
			}
		}

		// 3) 复核期限：按 nature 从原核实时间计算；不能通过重分类延长原到期时间
		const lastVerified = Number(rec.lastVerifiedAt) || 0;
		if (lastVerified <= 0 || rec.verifiedUnknown === true) {
			rec.verifiedUnknown = true;
			rec.lastVerifiedAt = 0;
			if (!terminal && !quarantined) status = C.STATUS.needs_review;
			summary.missingVerification += 1;
		} else {
			const natureDays = C.REVIEW_DAYS_BY_NATURE[nature];
			const newDays = Number.isFinite(natureDays) && natureDays > 0 ? natureDays : 0;
			const newDue = newDays > 0 ? lastVerified + newDays * DAY_MS : 0;
			const oldTypeDays = C.REVIEW_DAYS[rec.type] ?? 0;
			const oldExplicitDays =
				Number.isFinite(Number(rec.reviewDays)) && Number(rec.reviewDays) > 0
					? Number(rec.reviewDays)
					: oldTypeDays;
			const oldDue =
				Number(rec.reviewAt) > 0
					? Number(rec.reviewAt)
					: oldExplicitDays > 0
						? lastVerified + oldExplicitDays * DAY_MS
						: 0;
			const dues = [oldDue, newDue].filter((x) => x > 0);
			const stricterDue = dues.length ? Math.min(...dues) : 0;
			if (stricterDue > 0) rec.reviewAt = stricterDue;
			if (stricterDue > 0 && stricterDue <= now && !terminal && !quarantined) status = C.STATUS.needs_review;
		}

		if (nature === "experiment" || nature === "tentative") {
			summary.experimentRetired += 1;
			if (!terminal && !quarantined) status = C.STATUS.needs_review; // 退出推荐，仍可追溯
		} else if (nature === "env_fact") {
			summary.envFact += 1;
		} else if (["constraint", "preference", "glossary"].includes(nature)) {
			summary.longTermRetained += 1;
		} else {
			summary.methodReclass += 1;
		}

		rec.nature = nature;
		rec.natureBasis = rec.natureBasis || "v31-migration";
		rec.policyVersion = POLICY_VERSION;
		rec.scopeBasis = scopeBasis;
		rec.status = status;
		rec.quarantined = quarantined;
		rec.quarantineReason = quarantineReason;
		rec.lifetime =
			nature === "experiment" || nature === "tentative" || rec.scope === "task"
				? "task"
				: Number(rec.validUntil) > 0
					? "deadline"
					: "durable";
		summary.changed += 1;
		out.push(rec);
	}
	return { records: out, summary };
}

/** 只读盘点：不修改输入，输出不含正文的迁移摘要。 */
export function previewMigration(input) {
	const r = migrateRecords(input);
	return { changed: r.summary.changed, summary: r.summary };
}
