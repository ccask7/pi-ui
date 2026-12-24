import { useEffect, useRef, useState, type CSSProperties } from "react";
import { FiLoader, FiRefreshCw } from "react-icons/fi";
import type { UiImageBlock } from "../types";
import { useImageResource, type ImagePriority } from "../image-store";
import { useT } from "../i18n";

export type OnDemandImageVariant = "message" | "attachment" | "tool" | "editor";

function placeholderStyle(
	width: number | undefined,
	height: number | undefined,
	variant: OnDemandImageVariant,
): CSSProperties {
	if (!width || !height) {
		const fallback = variant === "tool" ? 160 : variant === "editor" ? 64 : 240;
		return { width: `${fallback}px`, aspectRatio: variant === "tool" ? "16 / 10" : "4 / 3", maxWidth: "100%" };
	}
	const maxW =
		variant === "tool" ? 280 : variant === "editor" ? 64 : variant === "message" ? 420 : Number.POSITIVE_INFINITY;
	const maxH = variant === "tool" ? 160 : variant === "editor" ? 64 : variant === "message" ? 420 : 320;
	const scale = Math.min(1, maxW / width, maxH / height);
	const w = Math.max(1, Math.round(width * scale));
	const h = Math.max(1, Math.round(height * scale));
	return { width: `${w}px`, aspectRatio: `${w} / ${h}`, maxWidth: "100%" };
}

/**
 * Shared image surface for user messages, attachment cards, tool results and
 * edit chips. Legacy dataUrl renders directly; reference blocks load only
 * after entering the viewport (or when an explicit consumer enables them).
 */
export function OnDemandImage({
	image,
	alt,
	variant = "message",
	priority = "visible",
	className = "",
	title,
	onLoad,
}: {
	image: UiImageBlock;
	alt: string;
	variant?: OnDemandImageVariant;
	priority?: ImagePriority;
	className?: string;
	title?: string;
	onLoad?: () => void;
}) {
	const t = useT();
	const ref = typeof image.imageRef === "string" ? image.imageRef : undefined;
	const staticSrc = typeof image.dataUrl === "string" && image.dataUrl.length > 0 ? image.dataUrl : undefined;
	const holderRef = useRef<HTMLSpanElement>(null);
	const [inView, setInView] = useState(!ref || !!staticSrc);

	useEffect(() => {
		if (!ref || staticSrc) {
			setInView(true);
			return;
		}
		setInView(false);
		const el = holderRef.current;
		if (!el) return;
		if (typeof IntersectionObserver === "undefined") {
			setInView(true);
			return;
		}
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) {
					setInView(true);
					observer.disconnect();
				}
			},
			{ root: null, rootMargin: "0px", threshold: 0.01 },
		);
		observer.observe(el);
		return () => observer.disconnect();
	}, [ref, staticSrc]);

	const resource = useImageResource(ref, { active: inView && !staticSrc, priority });
	const src = staticSrc ?? (resource.status === "loaded" ? resource.url : undefined);
	const width = image.width ?? resource.width;
	const height = image.height ?? resource.height;
	const pending = !!ref && !src;
	const style = src ? undefined : placeholderStyle(width, height, variant);

	useEffect(() => {
		if (src && onLoad) onLoad();
	}, [src, onLoad]);

	let body;
	if (src) {
		body = <img src={src} alt={alt} width={width} height={height} loading="lazy" decoding="async" draggable={false} />;
	} else if (resource.status === "error") {
		body = (
			<button
				type="button"
				className="img-ondemand-retry"
				title={t("imageLoadFailed", { name: alt })}
				aria-label={`${t("imageLoadFailed", { name: alt })} · ${t("retryNow")}`}
				onClick={(e) => {
					e.preventDefault();
					e.stopPropagation();
					resource.retry?.();
				}}
			>
				<FiRefreshCw />
				<span>{t("retryNow")}</span>
			</button>
		);
	} else {
		body = (
			<span className="img-ondemand-loading" role="status" aria-label={t("loading")}>
				<FiLoader />
			</span>
		);
	}

	return (
		<span
			ref={holderRef}
			className={`img-ondemand img-ondemand-${variant}${className ? ` ${className}` : ""}`}
			style={style}
			title={title}
			data-image-ref={ref}
			data-image-pending={pending ? "true" : undefined}
		>
			{body}
		</span>
	);
}
