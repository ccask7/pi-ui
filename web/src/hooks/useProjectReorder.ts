import { useEffect, useRef, useState, type RefObject } from "react";
import type { ProjectSummary } from "../types";
import { reorderProjectPaths } from "../project-order";

/** 拖动浮层：只含目录图标与项目名（由 LeftPanel portal 渲染，样式复用现有目录行）。 */
export interface ProjectDragOverlay {
	path: string;
	name: string;
	/** 初始位置（拖拽中的实时位移由 hook 直接写 transform，避免每帧触发 React 重渲染）。 */
	x: number;
	y: number;
}

interface DragSession {
	pointerId: number;
	path: string;
	row: HTMLElement;
	startX: number;
	startY: number;
	offsetX: number;
	offsetY: number;
	x: number;
	y: number;
	active: boolean;
	dropPaths: string[] | null;
	raf: number | null;
	indicator: HTMLDivElement | null;
}

export interface UseProjectReorderOptions {
	listRef: RefObject<HTMLDivElement | null>;
	projects: readonly ProjectSummary[];
	onReorder: (paths: string[]) => boolean | void;
}

/**
 * 左侧项目目录拖拽排序（原生 Pointer Events，无额外依赖）：
 * - 按住目录行移动超过 5px 才开始拖拽；未超过阈值时正常响应点击；
 * - 拖动浮层只显示目录图标 + 名称，原目录行降低透明度；
 * - 插入指示线只出现在项目之间（展开项目以下属会话区归属该项目整体）；
 * - 靠近列表顶部/底部自动滚动；rAF 合并高频位置更新；
 * - 松开有效区域且顺序有变化才提交一次 reorder_projects；
 * - 松开无效区域 / pointercancel / 窗口失焦 / 卸载均不提交。
 */
export function useProjectReorder({ listRef, projects, onReorder }: UseProjectReorderOptions) {
	const projectsRef = useRef(projects);
	projectsRef.current = projects;
	const onReorderRef = useRef(onReorder);
	onReorderRef.current = onReorder;
	const [overlay, setOverlay] = useState<ProjectDragOverlay | null>(null);
	const overlayRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		const list = listRef.current;
		if (!list) return;
		let session: DragSession | null = null;
		let activeBlockerCleanup: (() => void) | null = null;

		const clearClickBlocker = () => {
			if (activeBlockerCleanup) {
				activeBlockerCleanup();
				activeBlockerCleanup = null;
			}
		};

		const installClickBlocker = () => {
			clearClickBlocker();
			const blocker = (ev: MouseEvent) => {
				ev.preventDefault();
				ev.stopPropagation();
				ev.stopImmediatePropagation();
				clearClickBlocker();
			};
			let timer: number | null = null;
			const cleanup = () => {
				window.removeEventListener("click", blocker, true);
				if (timer !== null) {
					window.clearTimeout(timer);
					timer = null;
				}
				if (activeBlockerCleanup === cleanup) activeBlockerCleanup = null;
			};
			window.addEventListener("click", blocker, true);
			timer = window.setTimeout(cleanup, 80);
			activeBlockerCleanup = cleanup;
		};

		const finishDrag = (s: DragSession, suppressClick: boolean, notify = true) => {
			if (session === s) session = null;
			if (s.raf !== null) {
				cancelAnimationFrame(s.raf);
				s.raf = null;
			}
			s.row.classList.remove("lp-project-dragging");
			try {
				if (s.row.hasPointerCapture?.(s.pointerId)) s.row.releasePointerCapture(s.pointerId);
			} catch {
				/* jsdom / 已释放指针 */
			}
			window.removeEventListener("pointermove", onPointerMove);
			window.removeEventListener("pointerup", onPointerUp);
			window.removeEventListener("pointercancel", onPointerCancel);
			window.removeEventListener("blur", onWindowBlur);
			if (s.indicator) {
				s.indicator.remove();
				s.indicator = null;
			}
			if (s.active) {
				s.active = false;
				if (notify) setOverlay(null);
			}
			if (suppressClick) installClickBlocker();
		};

		const updateDropIndicator = (currentList: HTMLDivElement, s: DragSession) => {
			const els = Array.from(currentList.querySelectorAll<HTMLElement>(".lp-tree-project")).filter(
				(el) => el.dataset.projectPath !== s.path,
			);
			let target = els.length;
			for (let i = 0; i < els.length; i++) {
				const row =
					els[i].querySelector<HTMLElement>(":scope > .lp-tree-project-row") ??
					els[i].querySelector<HTMLElement>(".lp-tree-project-row");
				if (!row) continue;
				const headerBottom = row.getBoundingClientRect().bottom;
				// 目录行及上方 → 插到该项目前；进入下属会话区域（目录行下方）→ 视作已越过整个项目。
				if (s.y < headerBottom) {
					target = i;
					break;
				}
			}
			const allPaths = projectsRef.current.map((p) => p.path);
			const nextPaths = reorderProjectPaths(allPaths, s.path, target);
			const changed = nextPaths.length !== allPaths.length || nextPaths.some((path, index) => path !== allPaths[index]);
			if (!changed) {
				s.dropPaths = null;
				if (s.indicator) s.indicator.style.display = "none";
				return;
			}
			s.dropPaths = nextPaths;
			const indicator = s.indicator;
			if (!indicator) return;
			const listRect = currentList.getBoundingClientRect();
			const scrollTop = currentList.scrollTop;
			let top: number;
			if (els.length === 0) {
				top = scrollTop;
			} else if (target < els.length) {
				const rect = els[target].getBoundingClientRect();
				top = rect.top - listRect.top + scrollTop - 4;
			} else {
				const rect = els[els.length - 1].getBoundingClientRect();
				top = rect.bottom - listRect.top + scrollTop + 2;
			}
			top = Math.max(0, Math.min(top, Math.max(0, currentList.scrollHeight - 2)));
			indicator.style.display = "block";
			indicator.style.top = `${Math.round(top)}px`;
		};

		const autoScroll = (currentList: HTMLDivElement, s: DragSession) => {
			const rect = currentList.getBoundingClientRect();
			if (rect.height <= 0) return;
			const maxScroll = currentList.scrollHeight - currentList.clientHeight;
			if (maxScroll <= 0) return;
			if (s.x < rect.left - 48 || s.x > rect.right + 48) return;
			const edge = 32;
			const distTop = s.y - rect.top;
			const distBottom = rect.bottom - s.y;
			if (distTop < edge && currentList.scrollTop > 0) {
				const ratio = Math.max(0, Math.min(1, (edge - distTop) / edge));
				const step = Math.max(2, Math.round(ratio * 16));
				currentList.scrollTop = Math.max(0, currentList.scrollTop - step);
			} else if (distBottom < edge && currentList.scrollTop < maxScroll) {
				const ratio = Math.max(0, Math.min(1, (edge - distBottom) / edge));
				const step = Math.max(2, Math.round(ratio * 16));
				currentList.scrollTop = Math.min(maxScroll, currentList.scrollTop + step);
			}
		};

		const tick = () => {
			const s = session;
			if (!s || !s.active) return;
			s.raf = null;
			const currentList = listRef.current;
			if (!currentList) {
				finishDrag(s, false);
				return;
			}
			autoScroll(currentList, s);
			const overlayEl = overlayRef.current;
			if (overlayEl) {
				overlayEl.style.transform = `translate3d(${Math.round(s.x - s.offsetX)}px, ${Math.round(s.y - s.offsetY)}px, 0)`;
			}
			updateDropIndicator(currentList, s);
			if (session === s && s.active) s.raf = requestAnimationFrame(tick);
		};

		const startDrag = (s: DragSession) => {
			s.active = true;
			// 仅真正进入拖拽后才捕获指针：pointerdown 就捕获会让普通单击的 click
			// 目标变成 .lp-tree-project-row（而非内部 .project-item 按钮），导致单击失效。
			try {
				s.row.setPointerCapture(s.pointerId);
			} catch {
				/* jsdom / 不支持 capture 的环境 */
			}
			s.row.classList.add("lp-project-dragging");
			const indicator = document.createElement("div");
			indicator.className = "lp-project-drop-indicator";
			indicator.setAttribute("aria-hidden", "true");
			indicator.style.display = "none";
			list.appendChild(indicator);
			s.indicator = indicator;
			const name = s.path.split(/[\\/]/).pop() || s.path;
			setOverlay({
				path: s.path,
				name,
				x: Math.round(s.x - s.offsetX),
				y: Math.round(s.y - s.offsetY),
			});
			if (s.raf === null) s.raf = requestAnimationFrame(tick);
		};

		const onPointerDown = (e: PointerEvent) => {
			if (e.button !== 0 || e.pointerType === "touch") return;
			if (session) return;
			const target = e.target instanceof Element ? e.target : null;
			if (!target) return;
			const row = target.closest<HTMLElement>(".lp-tree-project-row");
			if (!row || !list.contains(row)) return;
			// 展开箭头 / 新建 / 删除等操作按钮：保持原有功能，不触发拖拽。
			if (
				target.closest(
					".lp-tree-toggle, .lp-del, .lp-project-new-chat, button:not(.project-item), a, input, textarea, select",
				)
			)
				return;
			const wrapper = row.closest<HTMLElement>(".lp-tree-project");
			const path = wrapper?.dataset.projectPath;
			if (!path) return;
			if (projectsRef.current.length < 2) return;
			const rowRect = row.getBoundingClientRect();
			const s: DragSession = {
				pointerId: e.pointerId,
				path,
				row,
				startX: e.clientX,
				startY: e.clientY,
				offsetX: Math.min(Math.max(0, e.clientX - rowRect.left), 80),
				offsetY: Math.max(0, e.clientY - rowRect.top),
				x: e.clientX,
				y: e.clientY,
				active: false,
				dropPaths: null,
				raf: null,
				indicator: null,
			};
			session = s;
			clearClickBlocker();
			window.addEventListener("pointermove", onPointerMove, { passive: false });
			window.addEventListener("pointerup", onPointerUp);
			window.addEventListener("pointercancel", onPointerCancel);
			window.addEventListener("blur", onWindowBlur);
		};

		const onPointerMove = (ev: PointerEvent) => {
			const s = session;
			if (!s || ev.pointerId !== s.pointerId) return;
			s.x = ev.clientX;
			s.y = ev.clientY;
			if (!s.active) {
				const dx = s.x - s.startX;
				const dy = s.y - s.startY;
				if (dx * dx + dy * dy <= 25) return;
				startDrag(s);
			}
			ev.preventDefault();
		};

		const onPointerUp = (ev: PointerEvent) => {
			const s = session;
			if (!s || ev.pointerId !== s.pointerId) return;
			s.x = ev.clientX;
			s.y = ev.clientY;
			if (!s.active) {
				finishDrag(s, false);
				return;
			}
			const currentList = listRef.current;
			const rect = currentList?.getBoundingClientRect();
			const inside =
				!!currentList &&
				!!rect &&
				ev.clientX >= rect.left &&
				ev.clientX <= rect.right &&
				ev.clientY >= rect.top &&
				ev.clientY <= rect.bottom;
			if (inside && currentList) updateDropIndicator(currentList, s);
			const paths = inside ? s.dropPaths : null;
			finishDrag(s, true);
			if (paths && paths.length > 0) onReorderRef.current(paths);
		};

		const onPointerCancel = (ev: PointerEvent) => {
			const s = session;
			if (!s || ev.pointerId !== s.pointerId) return;
			finishDrag(s, s.active);
		};

		const onWindowBlur = () => {
			if (session) finishDrag(session, false);
		};

		const onDragStart = (ev: DragEvent) => {
			const target = ev.target instanceof Element ? ev.target : null;
			if (target?.closest(".lp-tree-project-row")) ev.preventDefault();
		};

		list.addEventListener("pointerdown", onPointerDown);
		list.addEventListener("dragstart", onDragStart);
		return () => {
			list.removeEventListener("pointerdown", onPointerDown);
			list.removeEventListener("dragstart", onDragStart);
			if (session) finishDrag(session, false, false);
			clearClickBlocker();
		};
		// eslint-disable-next-line react-hooks/exhaustive-deps -- 原生事件只绑一次，最新 props 走 ref
	}, [listRef]);

	return { overlay, overlayRef };
}
