import { useEffect, useRef, useState } from "react";
import { FiArchive, FiRotateCcw, FiTrash2 } from "react-icons/fi";
import type { SessionSummary } from "../types";
import { useT } from "../i18n";
import { Modal } from "./Modal";
import { ConfirmDialog } from "./ConfirmDialog";

interface ArchivedHistoryModalProps {
	sessions: SessionSummary[];
	loading?: boolean;
	onClose: () => void;
	onOpen: (path: string) => void;
	onRestore: (path: string) => void;
	onDelete: (path: string) => void;
}

export function ArchivedHistoryModal({
	sessions,
	loading = false,
	onClose,
	onOpen,
	onRestore,
	onDelete,
}: ArchivedHistoryModalProps) {
	const t = useT();
	const [deleting, setDeleting] = useState<SessionSummary | null>(null);
	const [pendingRestore, setPendingRestore] = useState<Set<string>>(() => new Set());
	const pendingRestoreRef = useRef<Set<string>>(new Set());
	const pendingRestoreTimersRef = useRef<Map<string, number>>(new Map());
	const clearPendingRestore = (path: string) => {
		pendingRestoreRef.current.delete(path);
		const timer = pendingRestoreTimersRef.current.get(path);
		if (timer !== undefined) {
			window.clearTimeout(timer);
			pendingRestoreTimersRef.current.delete(path);
		}
		setPendingRestore((prev) => {
			if (!prev.has(path)) return prev;
			const next = new Set(prev);
			next.delete(path);
			return next;
		});
	};
	const restoreSession = (path: string) => {
		if (pendingRestoreRef.current.has(path)) return;
		pendingRestoreRef.current.add(path);
		setPendingRestore((prev) => new Set(prev).add(path));
		const timer = window.setTimeout(() => clearPendingRestore(path), 2000);
		pendingRestoreTimersRef.current.set(path, timer);
		onRestore(path);
	};
	useEffect(
		() => () => {
			for (const timer of pendingRestoreTimersRef.current.values()) window.clearTimeout(timer);
			pendingRestoreTimersRef.current.clear();
			pendingRestoreRef.current.clear();
		},
		[],
	);
	return (
		<>
			<Modal title={t("archivedHistory")} icon={<FiArchive />} onClose={onClose} className="archived-history-modal">
				{loading && sessions.length === 0 ? (
					<div className="panel-empty">{t("loading")}</div>
				) : sessions.length === 0 ? (
					<div className="panel-empty">{t("noArchivedSessions")}</div>
				) : (
					<div className="archived-history-list">
						{sessions.map((session) => {
							const name = session.name || session.firstMessage.trim() || t("emptyChat");
							return (
								<div className="archived-history-row" key={session.path}>
									<button type="button" className="archived-history-open" onClick={() => onOpen(session.path)}>
										<span className="archived-history-title">{name}</span>
										<span className="archived-project">{session.cwd || session.path}</span>
									</button>
									<button
										type="button"
										className="btn"
										title={t("unarchiveSession")}
										aria-busy={pendingRestore.has(session.path) || undefined}
										disabled={pendingRestore.has(session.path)}
										onClick={() => restoreSession(session.path)}
									>
										<FiRotateCcw /> {t("unarchiveSession")}
									</button>
									<button
										type="button"
										className="set-icon-btn danger"
										title={t("delete")}
										onClick={() => setDeleting(session)}
									>
										<FiTrash2 />
									</button>
								</div>
							);
						})}
					</div>
				)}
			</Modal>
			{deleting && (
				<ConfirmDialog
					title={t("deleteSessionTitle")}
					confirmLabel={t("delete")}
					danger
					onClose={() => setDeleting(null)}
					onConfirm={() => onDelete(deleting.path)}
				>
					{t("deleteSessionConfirmBody", { name: deleting.name || deleting.firstMessage || deleting.path })}
				</ConfirmDialog>
			)}
		</>
	);
}
