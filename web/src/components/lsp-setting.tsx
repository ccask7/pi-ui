import { useCallback, useEffect, useRef, useState } from "react";

export type LspAvailabilityStatus = "available" | "missing" | "error";

export interface LspAvailabilityResponse {
	reqId: number;
	cwd: string;
	status: LspAvailabilityStatus;
}

export interface LspSettingInput {
	/** 服务端规范化后的保存值（!disabledAgentTools.includes("lsp")）。 */
	enabled: boolean;
	presetAllowed: boolean;
	/** 当前项目的最近一次有效检测结果；null = 未检测/检测中/已失效。 */
	status: LspAvailabilityStatus | null;
	pending: boolean;
	saveError?: boolean;
	onToggle: (on: boolean) => void;
	onCheck: () => void;
}

export interface LspRowState {
	checked: boolean;
	disabled: boolean;
	subtitle: string;
	tip: string;
	showCheck: boolean;
	checkLabel: string;
}

type TFn = (key: string, vars?: Record<string, string | number>) => string;

/**
 * LSP 行的唯一展示规则（主面板与高级管理共用）：
 *  - 开关 checked 只绑定已保存的配置值，不因缺少依赖或检测中而显示为关闭；
 *  - disabled 只决定能否操作（关且未确认可用时暂不允许开启；被预设限制时只允许关闭）；
 *  - 检测结果只用于说明与引导，绝不回写开关。
 */
export function lspRowState(lsp: LspSettingInput, t: TFn): LspRowState {
	const stateWord = t(lsp.enabled ? "lspStateOn" : "lspStateOff");
	let subtitle: string;
	let showCheck = false;
	let checkLabel = t("lspCheck");
	if (!lsp.presetAllowed) {
		subtitle = `${stateWord} · ${t("lspPresetBlocked")}`;
	} else if (lsp.enabled) {
		if (lsp.status === "available") subtitle = `${stateWord} · ${t("lspAvailable")}`;
		else if (lsp.status === "missing") {
			subtitle = `${stateWord} · ${t("lspMissing")}`;
			showCheck = true;
			checkLabel = t("lspRecheck");
		} else if (lsp.status === "error") {
			subtitle = `${stateWord} · ${t("lspCheckFailed")}`;
			showCheck = true;
			checkLabel = t("lspRecheck");
		} else if (lsp.pending) {
			subtitle = `${stateWord} · ${t("lspChecking")}`;
		} else {
			subtitle = `${stateWord} · ${t("lspNotChecked")}`;
			showCheck = true;
			checkLabel = t("lspCheck");
		}
	} else {
		if (lsp.status === "available") {
			subtitle = `${stateWord} · ${t("lspAvailableCanEnable")}`;
			showCheck = true;
			checkLabel = t("lspRecheck");
		} else if (lsp.status === "missing") {
			subtitle = `${stateWord} · ${t("lspMissing")}`;
			showCheck = true;
			checkLabel = t("lspRecheck");
		} else if (lsp.status === "error") {
			subtitle = `${stateWord} · ${t("lspCheckFailed")}`;
			showCheck = true;
			checkLabel = t("lspRecheck");
		} else if (lsp.pending) {
			subtitle = `${stateWord} · ${t("lspChecking")}`;
		} else {
			subtitle = `${stateWord} · ${t("lspNotChecked")}`;
			showCheck = true;
			checkLabel = t("lspCheck");
		}
	}
	if (lsp.saveError) subtitle = `${subtitle} · ${t("lspSaveFailed")}`;

	let disabled: boolean;
	if (!lsp.presetAllowed)
		disabled = !lsp.enabled; // 已开启仍可关闭；关闭时不允许开启
	else if (lsp.enabled) disabled = false;
	else disabled = lsp.status !== "available";

	const tip = lsp.status === "available" ? t("lspAvailableHint") : t("lspCheckHint");
	return {
		checked: lsp.enabled,
		disabled,
		subtitle,
		tip,
		showCheck: showCheck && !lsp.pending && lsp.presetAllowed,
		checkLabel,
	};
}

/** 写入目标值：关闭只加入 lsp，开启只移除 lsp；其余工具配置原样保留（幂等，不产生重复）。 */
export function toggleLspDisabled(disabled: readonly string[], on: boolean): string[] {
	if (on) return disabled.filter((n) => n !== "lsp");
	return disabled.includes("lsp") ? [...disabled] : [...disabled, "lsp"];
}

export function LspCheckButton({
	label,
	disabled,
	onClick,
}: {
	label: string;
	disabled?: boolean;
	onClick: () => void;
}) {
	return (
		<button type="button" className="tpl-chip lsp-check-btn" disabled={disabled} onClick={onClick}>
			{label}
		</button>
	);
}

/** 跨组件挂载生命周期唯一的请求编号（重新打开设置页也不复用旧编号，避免误配旧响应）。 */
let lspReqSeq = 0;
export function nextLspRequestId(): number {
	lspReqSeq += 1;
	return lspReqSeq;
}

export interface UseLspSettingOptions {
	visible: boolean;
	cwd: string;
	connected: boolean;
	enabled: boolean;
	presetAllowed: boolean;
	response?: LspAvailabilityResponse | null;
	/** 发送 check_lsp_availability（返回是否真的送出；未连接返回 false）。可以是内联回调。 */
	send: (reqId: number) => boolean;
	timeoutMs?: number;
}

/**
 * 工具设置页的 LSP 按需检测控制器：
 *  - 自动检测只在工具页可见、连接就绪、LSP 已启用且预设允许时触发一次；
 *    与手动检测状态分离，组件重渲染/内联 send 变化不会清掉手动检查结果；
 *  - 同一项目不因会话 ID 变化/重渲染/设置推送重复请求；
 *  - 离开页面、关闭开关、切项目、断线时旧请求立即失效，晚到结果被忽略；
 *  - 响应按模块级唯一 reqId + cwd 匹配；已匹配的有效结果不被乱序旧响应覆盖；
 *  - 超过等待上限按失败处理，可手动重试；不缓存完成结果。
 */
export function useLspSetting({
	visible,
	cwd,
	connected,
	enabled,
	presetAllowed,
	response,
	send,
	timeoutMs = 3000,
}: UseLspSettingOptions): {
	status: LspAvailabilityStatus | null;
	pending: boolean;
	requestCheck: () => void;
	invalidate: () => void;
} {
	const autoKeyRef = useRef("");
	const sendRef = useRef(send);
	sendRef.current = send;
	const [req, setReq] = useState<{ reqId: number; cwd: string; timedOut: boolean } | null>(null);
	const [result, setResult] = useState<LspAvailabilityResponse | null>(null);

	// 只吸收与当前请求匹配的响应：乱序到达的旧响应/无关响应不覆盖已匹配结果。
	useEffect(() => {
		if (!response || !req) return;
		if (response.reqId !== req.reqId || response.cwd !== req.cwd) return;
		setResult(response);
	}, [response, req]);

	const matched = !!req && !!result && result.reqId === req.reqId && result.cwd === req.cwd;
	const status: LspAvailabilityStatus | null = req?.timedOut ? "error" : matched ? result!.status : null;
	const pending = !!req && !matched && !req.timedOut;

	// 自动检测：只依赖可见性/连接/开关/预设/项目，不依赖 send 引用；
	// 非自动条件不清理手动检测请求（仅由显式 invalidate 或条件变化清理）。
	useEffect(() => {
		const canAuto = visible && connected && enabled && presetAllowed && !!cwd;
		if (!canAuto) {
			autoKeyRef.current = "";
			setReq(null);
			return;
		}
		if (autoKeyRef.current === cwd) return;
		autoKeyRef.current = cwd;
		const reqId = nextLspRequestId();
		if (sendRef.current(reqId)) setReq({ reqId, cwd, timedOut: false });
		else setReq({ reqId, cwd, timedOut: true });
	}, [visible, connected, enabled, presetAllowed, cwd]);

	useEffect(() => {
		if (!req || req.timedOut || matched) return;
		const reqId = req.reqId;
		const timer = window.setTimeout(() => {
			setReq((cur) => (cur && cur.reqId === reqId && !cur.timedOut ? { ...cur, timedOut: true } : cur));
		}, timeoutMs);
		return () => window.clearTimeout(timer);
	}, [req, matched, timeoutMs]);

	const requestCheck = useCallback(() => {
		if (!cwd || !presetAllowed) return;
		const reqId = nextLspRequestId();
		if (sendRef.current(reqId)) setReq({ reqId, cwd, timedOut: false });
		else setReq({ reqId, cwd, timedOut: true });
	}, [cwd, presetAllowed]);

	// 显式失效：关闭开关等场景立即丢弃进行中的请求，不等文件查询返回。
	const invalidate = useCallback(() => {
		autoKeyRef.current = "";
		setReq(null);
	}, []);

	return { status, pending, requestCheck, invalidate };
}
