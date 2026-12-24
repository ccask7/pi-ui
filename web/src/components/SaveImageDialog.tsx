import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { FiCheckCircle, FiCopy, FiLoader, FiX } from "react-icons/fi";
import { useT } from "../i18n";
import { closeExportImage, setExportImageIncludes, useExportImage } from "../export-image-state";
import { imageStore, MAX_INFLIGHT_IMAGE_REQUESTS } from "../image-store";
import {
	isLightColor,
	parseCssColor,
	pickExportPixelRatio,
	rasterizeElementToPngBlob,
	resolveExportBackdrop,
	snapshotMessageForExport,
} from "../message-image";

function cssEscape(id: string): string {
	if (typeof CSS !== "undefined" && typeof CSS.escape === "function") return CSS.escape(id);
	return id.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function queryMsgEl(id: string): HTMLElement | null {
	return (
		document.querySelector<HTMLElement>(`.msg[data-msg-id="${cssEscape(id)}"]`) ??
		document.querySelector<HTMLElement>(`[data-msg-id="${cssEscape(id)}"]`)
	);
}

/**
 * 右侧停靠的保存为图片面板。预览卡就是导出源。
 * 不用全屏 backdrop，以便对话里的勾选框还能点。
 */
export function SaveImageDialog(): ReactNode {
	const t = useT();
	const exp = useExportImage();
	const [title, setTitle] = useState("");
	const [border, setBorder] = useState(false);
	const [watermark, setWatermark] = useState(false);
	const [watermarkText, setWatermarkText] = useState("ccui");
	const [busy, setBusy] = useState(false);
	const [previewBusy, setPreviewBusy] = useState(false);
	const [previewReady, setPreviewReady] = useState(false);
	const [copied, setCopied] = useState(false);
	const [error, setError] = useState("");
	const cardRef = useRef<HTMLDivElement | null>(null);
	const bodyRef = useRef<HTMLDivElement | null>(null);
	const backdropRef = useRef("#ffffff");

	useEffect(() => {
		if (!exp.open) return;
		setBusy(false);
		setCopied(false);
	}, [exp.open]);

	useEffect(() => {
		if (!exp.open) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") closeExportImage();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [exp.open]);

	useLayoutEffect(() => {
		if (!exp.open) return;
		let cancelled = false;
		let attempts = 0;
		let imageAttempts = 0;
		setPreviewBusy(true);
		setPreviewReady(false);
		setError("");
		const refImageFailure = () => {
			if (cancelled) return;
			bodyRef.current?.replaceChildren();
			setPreviewReady(false);
			setError(t("imageLoadFailed", { name: "image" }));
			setPreviewBusy(false);
		};
		const paint = (): void => {
			if (cancelled || !bodyRef.current) return;
			const els: HTMLElement[] = [];
			let missing = false;
			for (const id of exp.selectedIds) {
				const el = queryMsgEl(id);
				if (!el) missing = true;
				else els.push(el);
			}
			const waitingBody =
				(exp.includeThinking &&
					els.some((el) => el.querySelector(".thinking") && !el.querySelector(".thinking-body"))) ||
				(exp.includeTools && els.some((el) => el.querySelector(".toolcall") && !el.querySelector(".toolcall-body")));
			if ((missing || waitingBody) && attempts < 12) {
				attempts += 1;
				requestAnimationFrame(paint);
				return;
			}
			// On-demand image references must be fetched in bounded batches before
			// snapshotting the DOM; never let a placeholder/ref leak into the export.
			const pendingRefs = new Set<string>();
			for (const el of els) {
				for (const node of el.querySelectorAll<HTMLElement>('[data-image-pending="true"][data-image-ref]')) {
					const ref = node.getAttribute("data-image-ref");
					if (ref) pendingRefs.add(ref);
				}
			}
			if (pendingRefs.size > 0) {
				if (imageAttempts > 12) {
					refImageFailure();
					return;
				}
				imageAttempts += 1;
				const refs = [...pendingRefs];
				void (async () => {
					try {
						for (let i = 0; i < refs.length; i += MAX_INFLIGHT_IMAGE_REQUESTS) {
							await Promise.all(
								refs
									.slice(i, i + MAX_INFLIGHT_IMAGE_REQUESTS)
									.map((ref) => imageStore.ensure(ref, { priority: "user", retry: true })),
							);
						}
					} catch {
						refImageFailure();
						return;
					}
					if (cancelled) return;
					requestAnimationFrame(() => requestAnimationFrame(paint));
				})();
				return;
			}
			const imgs = els.flatMap((el) => Array.from(el.querySelectorAll<HTMLImageElement>("img")));
			const incomplete = imgs.filter((img) => !img.complete);
			if (incomplete.length > 0 && imageAttempts <= 12) {
				imageAttempts += 1;
				void Promise.all(
					incomplete.map(
						(img) =>
							new Promise<void>((resolve) => {
								let done = false;
								const finish = () => {
									if (done) return;
									done = true;
									resolve();
								};
								img.addEventListener("load", finish, { once: true });
								img.addEventListener("error", finish, { once: true });
								setTimeout(finish, 1000);
							}),
					),
				).then(() => {
					if (!cancelled) requestAnimationFrame(paint);
				});
				return;
			}
			const failedImg = imgs.some((img) => img.complete && img.naturalWidth === 0);
			if (failedImg) {
				refImageFailure();
				return;
			}
			const first = els[0];
			const backdrop = resolveExportBackdrop(first ?? undefined);
			backdropRef.current = backdrop;
			const frag = document.createDocumentFragment();
			for (const el of els) {
				frag.appendChild(
					snapshotMessageForExport(el, backdrop, {
						includeThinking: exp.includeThinking,
						includeTools: exp.includeTools,
					}),
				);
			}
			bodyRef.current.replaceChildren(frag);
			setPreviewReady(true);
			const card = cardRef.current;
			if (card) {
				card.style.backgroundColor = backdrop;
				const parsed = parseCssColor(backdrop);
				card.style.colorScheme = parsed && !isLightColor(parsed) ? "dark" : "light";
				if (first) {
					const text = getComputedStyle(first).color;
					if (text) card.style.color = text;
				}
			}
			setPreviewBusy(false);
		};
		const raf = requestAnimationFrame(() => requestAnimationFrame(paint));
		return () => {
			cancelled = true;
			cancelAnimationFrame(raf);
			bodyRef.current?.replaceChildren();
		};
	}, [exp.open, exp.selectedIds, exp.includeThinking, exp.includeTools, t]);

	if (!exp.open) return null;

	const copy = async (): Promise<void> => {
		const card = cardRef.current;
		if (!card || busy || !previewReady || exp.selectedIds.length === 0) return;
		setBusy(true);
		setError("");
		try {
			const ratio = pickExportPixelRatio(card.scrollHeight, card.scrollWidth);
			if (ratio === 0) {
				setError(t("exportTooLong"));
				return;
			}
			const blob = await rasterizeElementToPngBlob(card, {
				backgroundColor: backdropRef.current,
				pixelRatio: ratio,
			});
			await navigator.clipboard.write([new ClipboardItem({ "image/png": blob })]);
			setCopied(true);
			window.setTimeout(() => setCopied(false), 1500);
		} catch (err) {
			const detail = err instanceof Error ? err.message : String(err);
			setError(`${t("copyFailed")}: ${detail}`);
		} finally {
			setBusy(false);
		}
	};

	return (
		<aside className="saveimg-dock" role="dialog" aria-label={t("saveAsImage")}>
			<div className="saveimg-head">
				<span className="saveimg-title">{t("saveAsImage")}</span>
				<button
					type="button"
					className="btn"
					title={t("close")}
					aria-label={t("close")}
					onClick={() => closeExportImage()}
				>
					<FiX />
				</button>
			</div>
			<p className="saveimg-hint">{t("exportSelectHint")}</p>
			<div className="saveimg-body">
				<div className="saveimg-preview">
					<div ref={cardRef} className={`saveimg-card${border ? " saveimg-card--border" : ""}`}>
						{title.trim() ? <div className="saveimg-card-title">{title.trim()}</div> : null}
						<div ref={bodyRef} className="saveimg-card-md" />
						{watermark && watermarkText.trim() ? <div className="saveimg-card-wm">{watermarkText.trim()}</div> : null}
					</div>
				</div>
				<div className="saveimg-options">
					<label className="saveimg-opt saveimg-opt--toggle">
						<input
							type="checkbox"
							checked={exp.includeTools}
							onChange={(e) => setExportImageIncludes({ includeTools: e.target.checked })}
						/>
						<span>{t("exportIncludeTools")}</span>
					</label>
					<label className="saveimg-opt saveimg-opt--toggle">
						<input
							type="checkbox"
							checked={exp.includeThinking}
							onChange={(e) => setExportImageIncludes({ includeThinking: e.target.checked })}
						/>
						<span>{t("exportIncludeThinking")}</span>
					</label>
					<label className="saveimg-opt">
						<span>{t("imageTitle")}</span>
						<input
							type="text"
							className="dialog-input saveimg-input"
							value={title}
							onChange={(e) => setTitle(e.target.value)}
							placeholder={t("imageTitlePlaceholder")}
						/>
					</label>
					<label className="saveimg-opt saveimg-opt--toggle">
						<input type="checkbox" checked={border} onChange={(e) => setBorder(e.target.checked)} />
						<span>{t("imageBorder")}</span>
					</label>
					<label className="saveimg-opt saveimg-opt--toggle">
						<input type="checkbox" checked={watermark} onChange={(e) => setWatermark(e.target.checked)} />
						<span>{t("imageWatermark")}</span>
					</label>
					<input
						type="text"
						className="dialog-input saveimg-input"
						value={watermarkText}
						disabled={!watermark}
						onChange={(e) => setWatermarkText(e.target.value)}
						placeholder={t("imageWatermarkPlaceholder")}
					/>
					<div className="saveimg-copy-row">
						<span className="saveimg-count">{t("exportSelectedCount", { n: exp.selectedIds.length })}</span>
						<button
							type="button"
							className="btn primary saveimg-copy"
							onClick={() => void copy()}
							disabled={busy || previewBusy || !previewReady || exp.selectedIds.length === 0}
							title={t("copyImageBtn")}
						>
							{busy || previewBusy ? <FiLoader className="saveimg-spin" /> : copied ? <FiCheckCircle /> : <FiCopy />}
							<span>{busy || previewBusy ? t("savingImage") : copied ? t("copied") : t("copyImageBtn")}</span>
						</button>
					</div>
				</div>
				{error ? <div className="saveimg-error">{error}</div> : null}
			</div>
		</aside>
	);
}
