import { LuCircleAlert, LuCircleHelp, LuClock, LuLoaderCircle } from "react-icons/lu";
import { useT } from "../i18n";
import type { ResolvedSessionStatus } from "../collab-status";

/** Shared four-icon status widget for left rows and top chat tabs. */
export function CollabStatusIcon({ status, className = "" }: { status: ResolvedSessionStatus; className?: string }) {
	const t = useT();
	if (status.kind === "none") return null;
	type TKey = Parameters<ReturnType<typeof useT>>[0];
	const label = t(status.labelKey as TKey);
	const Icon =
		status.kind === "executing"
			? LuLoaderCircle
			: status.kind === "waiting"
				? LuClock
				: status.kind === "question"
					? LuCircleHelp
					: LuCircleAlert;
	return (
		<span
			className={`${className ? `${className} ` : ""}collab-status-icon ${status.kind}`}
			role="img"
			aria-label={label}
			title={label}
		>
			<Icon size={14} aria-hidden="true" />
		</span>
	);
}
