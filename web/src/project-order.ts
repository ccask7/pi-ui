import type { ProjectSummary } from "./types";

/**
 * 项目拖拽排序的纯函数工具（不依赖 DOM/React，单测可直接覆盖）：
 *  - reorderProjectPaths：把被拖动项目从原顺序取出，插入到剩余项目中的 targetIndex；
 *  - applyProjectOrder：按给定路径顺序重排展示列表，未列出的项目保持原相对顺序追加；
 *  - sameProjectOrder：比较本地乐观顺序与服务端 projects 回传是否一致。
 */
export function reorderProjectPaths(paths: readonly string[], draggedPath: string, targetIndex: number): string[] {
	const remaining = paths.filter((p) => p !== draggedPath);
	const clamped = Math.max(0, Math.min(Math.trunc(targetIndex), remaining.length));
	remaining.splice(clamped, 0, draggedPath);
	return remaining;
}

export function applyProjectOrder<T extends { path: string }>(projects: readonly T[], paths: readonly string[]): T[] {
	const byPath = new Map<string, T>();
	for (const p of projects) byPath.set(p.path, p);
	const seen = new Set<string>();
	const out: T[] = [];
	for (const path of paths) {
		if (seen.has(path)) continue;
		const item = byPath.get(path);
		if (!item) continue;
		seen.add(path);
		out.push(item);
	}
	for (const item of projects) {
		if (seen.has(item.path)) continue;
		seen.add(item.path);
		out.push(item);
	}
	return out;
}

export function sameProjectOrder(projects: readonly ProjectSummary[], expectedPaths: readonly string[]): boolean {
	if (projects.length !== expectedPaths.length) return false;
	for (let i = 0; i < projects.length; i++) {
		if (projects[i].path !== expectedPaths[i]) return false;
	}
	return true;
}
