import { useEffect, useRef, useState } from "react";
import { LuArrowUpRight, LuCheck, LuChevronDown, LuChevronRight, LuPlus, LuUsers, LuX } from "react-icons/lu";
import { useT } from "../i18n";
import type { CollabCommand, CollabTaskSummary, ModelInfo } from "../types";
import { THINKING_VALUES } from "../thinking-levels";
import {
	canSteerTask,
	isActiveTask,
	needsReply,
	type CollabRequest,
	type Member,
	type useCollabWorkspace,
} from "../collab-workspace";
import { CollabStatusIcon } from "./CollabStatusIcon";
import { resolveSessionStatus } from "../collab-status";

type Workspace = ReturnType<typeof useCollabWorkspace>;
export function CollaborationButton({ workspace, back }: { workspace: Workspace; back: () => void }) {
	const t = useT();
	if (!workspace.available) return null;
	const { members, parentLink, open } = workspace;
	const pending = members.some((m) => needsReply(m.tasks[0]));
	const running = members.filter((m) => isActiveTask(m.tasks[0])).length;
	return (
		<button
			type="button"
			className={"coop-launch" + (open ? " selected" : "") + (pending ? " pending" : "")}
			aria-expanded={parentLink ? undefined : open}
			title={
				parentLink
					? t("collabBackToParent")
					: pending
						? t("collabPendingLabel")
						: running
							? t("collabMemberRunningCount", { n: running })
							: t("collabWorkspace")
			}
			onClick={parentLink ? back : workspace.toggle}
		>
			<LuUsers />
			{parentLink ? t("collabBackToParent") : t("collabWorkspace")}
			{!parentLink && members.length > 0 && (
				<span className={running ? "active" : ""}>{pending ? "?" : members.length}</span>
			)}
		</button>
	);
}

function TaskDetail({ task, cwd, request }: { task: CollabTaskSummary; cwd: string; request: CollabRequest }) {
	const t = useT();
	const [instruction, setInstruction] = useState("");
	const [body, setBody] = useState("");
	const [truncated, setTruncated] = useState(false);
	const active = isActiveTask(task);
	useEffect(() => {
		let gone = false;
		void request({ kind: "task", taskId: task.taskId, projectCwd: cwd }).then((r) => {
			if (!gone)
				setInstruction(r.ok ? r.result?.instruction || task.title : r.error || t("collabTaskDetailUnavailable"));
		});
		return () => {
			gone = true;
		};
	}, [task.taskId, task.title, cwd, request, t]);
	useEffect(() => {
		let gone = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		setBody("");
		setTruncated(false);
		if (!active && task.status !== "succeeded") return;
		const load = async () => {
			const res = await request({ kind: active ? "progress" : "result", taskId: task.taskId, projectCwd: cwd });
			if (gone) return;
			setBody(
				res.ok
					? res.result?.text || (active ? t("collabAwaitingOutput") : t("collabTaskDetailUnavailable"))
					: res.error || t("collabRequestFailed"),
			);
			setTruncated(!!res.result?.truncated);
			if (active && res.ok) timer = setTimeout(load, 2500);
		};
		void load();
		return () => {
			gone = true;
			clearTimeout(timer);
		};
	}, [task.taskId, task.status, cwd, request, active, t]);
	return (
		<div className="coop-detail">
			<div>{t("collabTaskInstruction")}</div>
			<pre>{instruction || t("loading")}</pre>
			{(active || task.status === "succeeded") && (
				<>
					<div>{active ? t("collabProgress") : t("collabTaskResult")}</div>
					<pre>{body || t("loading")}</pre>
					{truncated && <small>{t("collabTruncated")}</small>}
				</>
			)}
		</div>
	);
}

type Form = { kind: "create" } | { kind: "dispatch" | "steer" | "detach"; linkId: string; taskId?: string };
const statusKeys = {
	starting: "collabTaskStarting",
	running: "collabTaskRunning",
	succeeded: "collabTaskSucceeded",
	failed: "collabTaskFailed",
	stopped: "collabTaskStopped",
	interrupted: "collabTaskInterrupted",
} as const;

export function CollaborationPanel({
	workspace: w,
	cwd,
	parent,
	models,
	parentLevels,
	request,
	navigate,
	disabled,
}: {
	workspace: Workspace;
	cwd: string;
	parent: string;
	models: ModelInfo[];
	parentLevels?: string[];
	request: CollabRequest;
	navigate: (id: string) => void;
	disabled: boolean;
}) {
	const t = useT();
	const [form, setForm] = useState<Form | null>(null);
	const [name, setName] = useState("");
	const [model, setModel] = useState("");
	const [thinkingLevel, setThinkingLevel] = useState("");
	const selectedModel = model ? models.find((m) => m.id === model) : undefined;
	const levels =
		!model && parentLevels?.length ? THINKING_VALUES.filter((v) => parentLevels.includes(v)) : THINKING_VALUES;
	const fixedOff = selectedModel?.reasoning === false || (levels.length === 1 && levels[0] === "off");
	const [instruction, setInstruction] = useState("");
	const [expanded, setExpanded] = useState("");
	const [selection, setSelection] = useState<Record<string, string>>({});
	const [busy, setBusy] = useState(false);
	const scroller = useRef<HTMLDivElement>(null);
	const [error, setError] = useState("");
	const block = busy || disabled;
	function begin(f: Form | null) {
		if (f && scroller.current) scroller.current.scrollTop = 0;
		setForm(f);
		setName("");
		setModel("");
		setThinkingLevel("");
		setInstruction("");
		setError("");
	}
	const run = async (command: CollabCommand) => {
		if (block) return;
		setBusy(true);
		setError("");
		try {
			const ack = await request(command);
			if (!ack.ok) {
				setError(ack.error || t("collabRequestFailed"));
				return;
			}
			if (command.kind === "dispatch") {
				const link = w.members.find((m) => m.link.childSessionId === command.childSessionId)?.link;
				if (link) setSelection((old) => ({ ...old, [link.linkId]: "" }));
			}
			if (command.kind !== "stop") begin(null);
		} finally {
			setBusy(false);
		}
	};
	const editing = form && form.kind !== "create" ? w.members.find((m) => m.link.linkId === form.linkId) : undefined;
	useEffect(() => {
		if (form && form.kind !== "create" && !editing) {
			setForm(null);
			setError(t("collabExpired"));
		}
	}, [form, editing, t]);
	function submit() {
		if (!form || block) return;
		const text = instruction.trim();
		if (form.kind === "create") {
			if (text && name.trim() && (!model || selectedModel))
				void run({
					kind: "create",
					name: name.trim(),
					instruction: text,
					projectCwd: cwd,
					parentSessionId: parent,
					...(model ? { model } : {}),
					...(thinkingLevel && !fixedOff ? { thinkingLevel } : {}),
				});
		} else if (editing) {
			if (form.kind === "detach")
				void run({ kind: "detach", projectCwd: cwd, linkId: form.linkId, expectedRevision: w.revision });
			if (form.kind === "dispatch" && text)
				void run({
					kind: "dispatch",
					projectCwd: cwd,
					parentSessionId: parent,
					childSessionId: editing.link.childSessionId,
					linkId: editing.link.linkId,
					instruction: text,
				});
			if (form.kind === "steer" && text && form.taskId)
				void run({ kind: "steer", projectCwd: cwd, taskId: form.taskId, instruction: text });
		}
	}
	function card(member: Member) {
		const { link, tasks, live } = member;
		const latest = tasks[0];
		const task = tasks.find((item) => item.taskId === selection[link.linkId]) ?? latest;
		const active = isActiveTask(latest);
		const pending = needsReply(latest);
		const icon = resolveSessionStatus({ task: latest, conv: live });
		const selected = !!task && w.choices.some((c) => c.id === task.taskId);
		const show = !!task && expanded === task.taskId;
		const status =
			latest?.pending === "question"
				? t("collabPendingQuestion")
				: latest?.pending === "approval"
					? t("collabPendingApproval")
					: latest?.pending === "retry"
						? t("collabPendingRetry")
						: latest
							? t(statusKeys[latest.status])
							: t("collabIdle");
		return (
			<article
				className={"coop-card" + (pending ? " pending" : "")}
				key={link.linkId}
				data-member-id={link.childSessionId}
			>
				<div className="coop-line">
					<button
						className="coop-name"
						title={member.name}
						onClick={() => navigate(link.childSessionId)}
						disabled={disabled}
					>
						{member.name}
						<LuArrowUpRight />
					</button>
					<span className="coop-status" aria-live="polite">
						{icon.kind === "none" && latest?.status === "succeeded" ? <LuCheck /> : <CollabStatusIcon status={icon} />}
						{status}
					</span>
				</div>
				{tasks.length > 1 && (
					<select
						aria-label={t("collabHistory")}
						value={task.taskId}
						onChange={(e) => {
							setSelection((prev) => ({ ...prev, [link.linkId]: e.target.value }));
							setExpanded(e.target.value);
						}}
					>
						{tasks.map((item, i) => (
							<option key={item.taskId} value={item.taskId}>
								{i === 0 ? t("collabLatest") : new Date(item.createdAt).toLocaleString()} · {item.title} ·{" "}
								{t(statusKeys[item.status])}
							</option>
						))}
					</select>
				)}
				{task && (
					<button
						type="button"
						className="coop-summary"
						aria-expanded={show}
						onClick={() => {
							setSelection((old) => ({ ...old, [link.linkId]: task.taskId }));
							setExpanded(show ? "" : task.taskId);
						}}
					>
						{show ? <LuChevronDown /> : <LuChevronRight />}
						{show ? t("collapseSection") : task.title === member.name ? t("collabViewTask") : task.title}
					</button>
				)}
				{task?.errorMessage && <div className="coop-warning">{task.errorMessage}</div>}
				{show && <TaskDetail key={task.taskId} task={task} cwd={cwd} request={request} />}
				<div className="coop-actions">
					{pending && (
						<button className="accent" disabled={disabled} onClick={() => navigate(link.childSessionId)}>
							{t("collabRespond")}
						</button>
					)}
					{task?.status === "succeeded" && (
						<button
							className="accent"
							disabled={block || selected}
							title={t("collabBringHint")}
							onClick={() =>
								w.add({
									kind: "result",
									id: task.taskId,
									name: member.name + (tasks.length > 1 ? " · #" + (tasks.length - tasks.indexOf(task)) : ""),
								})
							}
						>
							{selected ? t("collabAdded") : t("collabBring")}
						</button>
					)}
					{w.enabled && (!active || canSteerTask(latest)) && (
						<button
							disabled={block}
							onClick={() =>
								begin({ kind: active ? "steer" : "dispatch", linkId: link.linkId, taskId: latest?.taskId })
							}
						>
							{active ? t("collabSteer") : t("collabContinue")}
						</button>
					)}
					{active ? (
						<button disabled={block} onClick={() => void run({ kind: "stop", taskId: latest.taskId, projectCwd: cwd })}>
							{t("collabStop")}
						</button>
					) : (
						<button disabled={block} onClick={() => begin({ kind: "detach", linkId: link.linkId })}>
							{t("collabDetach")}
						</button>
					)}
					{show && (
						<button disabled={disabled} onClick={() => navigate(link.childSessionId)}>
							{t("collabFull")}
						</button>
					)}
				</div>
			</article>
		);
	}
	return (
		<aside className="panel coop-panel" aria-label={t("collabWorkspace")}>
			<header>
				<LuUsers />
				<strong>{t("collabWorkspace")}</strong>
				<button type="button" aria-label={t("close")} onClick={w.toggle}>
					<LuX />
				</button>
			</header>
			{error && (
				<div className="coop-warning" role="alert">
					{error}
				</div>
			)}
			<div className="coop-scroll" ref={scroller}>
				{form && (form.kind === "create" || editing) && (
					<form
						className="coop-card coop-form"
						onSubmit={(e) => {
							e.preventDefault();
							submit();
						}}
					>
						<strong>{form.kind === "create" ? t("collabNew") : editing?.name}</strong>
						{form.kind === "create" && (
							<input
								autoFocus
								placeholder={t("collabNameLabel")}
								aria-label={t("collabNameLabel")}
								value={name}
								onChange={(e) => setName(e.target.value)}
								disabled={busy}
							/>
						)}
						{form.kind === "detach" ? (
							<p>{t("collabConfirmDetachBody")}</p>
						) : (
							<textarea
								rows={4}
								autoFocus={form.kind !== "create"}
								aria-label={t("collabInstructionLabel")}
								placeholder={form.kind === "steer" ? t("collabSteerTitle") : t("collabInstructionHint")}
								value={instruction}
								onChange={(e) => setInstruction(e.target.value)}
								disabled={busy}
							/>
						)}
						{form.kind === "create" && (
							<div className="coop-model-options">
								<label>
									{t("collabMemberModel")}
									<select
										value={model}
										disabled={busy}
										onChange={(e) => {
											setModel(e.target.value);
											setThinkingLevel("");
										}}
									>
										<option value="">{t("collabInherit")}</option>
										{model && !selectedModel && <option value={model}>{t("collabModelMissing")}</option>}
										{models.map((m) => (
											<option key={m.id} value={m.id}>
												{m.id}
											</option>
										))}
									</select>
								</label>
								<label title={t("collabLevelHint")}>
									{t("thinkingLevel")}
									<select
										value={fixedOff ? "" : thinkingLevel}
										disabled={busy || fixedOff}
										onChange={(e) => setThinkingLevel(e.target.value)}
									>
										<option value="">{fixedOff ? t("thinking.off") : t("collabInherit")}</option>
										{!fixedOff &&
											levels.map((v) => (
												<option key={v} value={v}>
													{t(`thinking.${v}`)}
												</option>
											))}
									</select>
								</label>
							</div>
						)}
						<div className="coop-actions">
							<button
								className="primary"
								disabled={
									block ||
									(form.kind !== "detach" && (!instruction.trim() || !w.enabled)) ||
									(form.kind === "create" && (!name.trim() || (!!model && !selectedModel)))
								}
							>
								{form.kind === "detach"
									? t("collabDetach")
									: form.kind === "steer"
										? t("collabSteer")
										: t("collabDispatch")}
							</button>
							<button type="button" disabled={busy} onClick={() => begin(null)}>
								{t("collabDialogCancel")}
							</button>
						</div>
					</form>
				)}
				{!form && !w.members.length && <p className="coop-empty">{t("collabIntro")}</p>}
				{w.members.map(card)}
			</div>
			{w.enabled && (
				<button className="coop-create" disabled={block || !!form} onClick={() => begin({ kind: "create" })}>
					<LuPlus />
					{t("collabNew")}
				</button>
			)}
		</aside>
	);
}
