/**
 * 目录浏览共享纯函数（ProjectPicker 与 FooterBar 共用）：
 * 机器根字面量、父目录计算、目录补全查询拼接保持单一实现。
 * 不依赖 React 或组件，避免引入组件循环依赖。
 */

/** 机器根（此电脑/盘符列表）wire 字面量 —— 与 server/files-service.ts 的 MACHINE_ROOT 同值。 */
export const MACHINE_ROOT = "@root";

/** 比较目录是否相同：统一 "/"、去掉末尾斜杠，Windows 盘符路径折大小写。 */
export function normalizePathForCompare(p: string): string {
	const f = p.replace(/\\/g, "/").replace(/\/+$/, "");
	return /^[A-Za-z]:/.test(f) ? f.toLowerCase() : f;
}

/** Browse query with trailing separator so the server lists the WHOLE dir. */
export function browseQuery(p: string): string {
	return p.endsWith("/") ? p : p + "/";
}

/** Parent of an absolute "/"-separated path; null at the filesystem root.
 *  Windows 盘符根（"C:"）的父级是机器根 @root（盘符列表）；posix "/" 无父级。 */
export function parentOf(p: string): string | null {
	let s = p.endsWith("/") && p !== "/" ? p.slice(0, -1) : p;
	if (s === MACHINE_ROOT || s === "/") return null;
	const i = s.lastIndexOf("/");
	if (i < 0) {
		// "/"、盘符根 "C:" 或裸名
		return /^[A-Za-z]:$/.test(s) ? MACHINE_ROOT : null;
	}
	if (i === 0) return "/"; // posix "/foo" → "/"
	const parent = s.slice(0, i);
	// Windows drive root resolves weirdly without the trailing slash.
	return /^[A-Za-z]:$/.test(parent) ? parent + "/" : parent;
}
