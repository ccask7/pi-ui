/**
 * Collaboration persistence: one versioned JSON state file per project under
 * `<dataDir>/collaboration/v1/<projectKey>/state.json`.
 *
 * - Relations (links) and task metadata only; chat bodies stay in SDK JSONL.
 * - Single in-process owner (shared by all clients), per-project write queue,
 *   temp file + atomic rename, revision bump on every change.
 * - Best-effort cross-process lock file: a second process detecting a live
 *   holder refuses to write instead of silently clobbering.
 * - Startup reconciliation marks non-terminal tasks without an executor as
 *   `interrupted` (completed tasks keep their confirmed result reference).
 */
import { createHash, randomUUID } from "node:crypto";
import {
	closeSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type {
	CollabAwait,
	CollabWork,
	CollabHandoff,
	CollabErrorCode,
	CollabLink,
	CollabTaskStatus,
} from "../protocol.js";
import { PI_AGENT_PRESETS, PI_PERMISSION_OPTIONS } from "../tool-manager.js";

export class CollabError extends Error {
	readonly code: CollabErrorCode;
	constructor(code: CollabErrorCode, message: string) {
		super(message);
		this.code = code;
	}
}

export interface StoredLink extends CollabLink {}

export interface StoredTask {
	taskId: string;
	linkId: string;
	parentSessionId: string;
	targetSessionId: string;
	requestKey: string;
	title: string;
	/** Full instruction text is kept in the task's own input entry; we only keep
	 *  a short intent summary here for recovery/reconciliation. */
	instruction?: string;
	status: CollabTaskStatus;
	runIds: string[];
	inputEntryId?: string;
	resultEntryId?: string;
	/** Only tasks created with reporting enabled are eligible. Never replay legacy history. */
	autoReport?: boolean;
	issueOnly?: boolean;
	attention?: "finding" | "review";
	resultIncomplete?: boolean;
	memberName?: string;
	errorCode?: string;
	errorMessage?: string;
	createdAt: number;
	startedAt?: number;
	endedAt?: number;
	stopRequestedAt?: number;
	updatedAt?: number;
	/** Known session file path of the target (cache only, verified on read). */
	targetSessionPath?: string;
}

/** Minimal recovery identity for a just-created member whose session file has
 *  not been written yet (SDK writes it only after the first assistant message). */
export interface PendingMemberMeta {
	sessionId: string;
	title: string;
	cwd: string;
	sessionFile?: string;
	model?: string;
	thinkingLevel?: string;
	createdAt: number;
}

export interface RequestRecord {
	/** Fingerprint of request params (different params with same key rejected). */
	fingerprint: string;
	taskId?: string;
	linkId?: string;
	at: number;
}

/** Persist the remaining objective server-side; snapshots expose only the lightweight summary. */
export interface StoredCollabAwait extends CollabAwait {
	objective: string;
	handoff?: CollabHandoff;
	used?: number;
	selectedLinks?: string[];
	nextTaskId?: string;
}

export interface ProjectState {
	schemaVersion: 1;
	revision: number;
	cwd: string;
	links: StoredLink[];
	tasks: StoredTask[];
	requests: Record<string, RequestRecord>;
	/** Session ids that were collaboration members at some point (tombstone so
	 *  legacy subagent tools never regain control after detach). */
	formerMembers: string[];
	/** Explicitly recorded not-yet-persisted new members (keyed by sessionId). */
	pendingMembers: Record<string, PendingMemberMeta>;
	awaits?: StoredCollabAwait[];
	works?: CollabWork[];
	enabledParentIds?: string[];
}

/** Per-member personal preset snapshot (keyed by stable SDK session id). */
export interface MemberPrefs {
	agentPreset?: string;
	permissionPreset?: string;
	presetLocked?: boolean;
	updatedAt?: number;
}

export class CollabStoreError extends Error {
	readonly code = "STORAGE_ERROR";
	constructor(message: string) {
		super(message);
	}
}

/** Normalize a project workspace path into a canonical project identity.
 *  - Windows-style paths (drive letter): forward slashes, drive upper-cased,
 *    then lower-cased (Windows paths are case-insensitive).
 *  - POSIX paths: trailing slash trimmed, case preserved (case-sensitive
 *    platforms must not collapse distinct directories).
 *  File access always uses the original raw path; this is identity only. */
export function normalizeProjectCwd(cwd: string): string {
	let s = String(cwd ?? "").trim();
	if (!s) return "";
	const winLike = process.platform === "win32" || /^[A-Za-z]:[\\/]/.test(s);
	if (winLike) {
		s = s.replace(/\\/g, "/").replace(/\/+$/, "");
		if (/^[A-Za-z]:/.test(s)) s = s[0].toUpperCase() + s.slice(1);
		return s.toLowerCase();
	}
	s = s.replace(/\/+$/, "");
	return s || "/";
}

export function projectKeyOf(cwd: string): string {
	const norm = normalizeProjectCwd(cwd);
	return createHash("sha256").update(norm).digest("hex").slice(0, 24);
}

function emptyState(cwd: string): ProjectState {
	return {
		schemaVersion: 1,
		revision: 0,
		cwd: normalizeProjectCwd(cwd),
		links: [],
		tasks: [],
		requests: {},
		formerMembers: [],
		pendingMembers: {},
	};
}

function pidAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === "EPERM";
	}
}

export interface CollabStoreOptions {
	dataDir: string;
	now?: () => number;
	log?: (line: string) => void;
}

export class CollabStore {
	private readonly root: string;
	private readonly now: () => number;
	private readonly log: (line: string) => void;
	private readonly cache = new Map<string, ProjectState>();
	private readonly queues = new Map<string, Promise<unknown>>();
	private readonly recovered = new Set<string>();

	constructor(opts: CollabStoreOptions) {
		this.root = join(opts.dataDir, "collaboration", "v1");
		this.now = opts.now ?? (() => Date.now());
		this.log = opts.log ?? ((line) => console.warn(line));
	}

	private projectDir(cwd: string): string {
		return join(this.root, projectKeyOf(cwd));
	}
	stateFile(cwd: string): string {
		return join(this.projectDir(cwd), "state.json");
	}
	private lockFile(cwd: string): string {
		return join(this.projectDir(cwd), "state.lock");
	}

	private prefsFile(cwd: string): string {
		return join(this.projectDir(cwd), "member-prefs.json");
	}

	/** Read saved member personal presets with explicit status so callers can
	 *  distinguish "never configured" (missing) from "cannot be read" (corrupt).
	 *  A corrupt file is preserved untouched (never treated as empty). */
	readMemberPrefsResult(cwd: string): {
		ok: boolean;
		exists: boolean;
		prefs: Record<string, MemberPrefs>;
		error?: string;
	} {
		const file = this.prefsFile(cwd);
		if (!existsSync(file)) return { ok: true, exists: false, prefs: {} };
		try {
			const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
			if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
				return { ok: false, exists: true, prefs: {}, error: "member-prefs.json 格式无效" };
			}
			const out: Record<string, MemberPrefs> = {};
			for (const [sid, raw] of Object.entries(parsed as Record<string, unknown>)) {
				if (!sid || !raw || typeof raw !== "object" || Array.isArray(raw)) {
					return { ok: false, exists: true, prefs: {}, error: `member-prefs.json 条目格式无效（${sid || "?"}）` };
				}
				const o = raw as Record<string, unknown>;
				const has = (k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
				const knownAgentPreset = (v: unknown): boolean =>
					typeof v === "string" && PI_AGENT_PRESETS.some((p) => p.id === v);
				const knownPermissionPreset = (v: unknown): boolean =>
					typeof v === "string" && PI_PERMISSION_OPTIONS.some((p) => p.value === v);
				if (
					(has("agentPreset") && !knownAgentPreset(o.agentPreset)) ||
					(has("permissionPreset") && !knownPermissionPreset(o.permissionPreset)) ||
					(has("presetLocked") && typeof o.presetLocked !== "boolean") ||
					(has("updatedAt") && (typeof o.updatedAt !== "number" || !Number.isFinite(o.updatedAt)))
				) {
					return { ok: false, exists: true, prefs: {}, error: `member-prefs.json 字段类型无效（${sid}）` };
				}
				out[sid] = {
					...(typeof o.agentPreset === "string" && o.agentPreset ? { agentPreset: o.agentPreset } : {}),
					...(typeof o.permissionPreset === "string" && o.permissionPreset
						? { permissionPreset: o.permissionPreset }
						: {}),
					...(o.presetLocked === true ? { presetLocked: true } : {}),
					...(typeof o.updatedAt === "number" ? { updatedAt: o.updatedAt } : {}),
				};
			}
			return { ok: true, exists: true, prefs: out };
		} catch (err) {
			return { ok: false, exists: true, prefs: {}, error: (err as Error).message };
		}
	}

	/** Best-effort prefs read (empty on missing/corrupt; callers that must
	 *  distinguish corruption use readMemberPrefsResult). */
	readMemberPrefs(cwd: string): Record<string, MemberPrefs> {
		return this.readMemberPrefsResult(cwd).prefs;
	}

	/** Persist member personal presets atomically (separate from task state/revision).
	 *  Refuses to overwrite an existing corrupt file so the user can recover it. */
	writeMemberPrefs(cwd: string, prefs: Record<string, MemberPrefs>): boolean {
		const existing = this.readMemberPrefsResult(cwd);
		if (!existing.ok) {
			this.log(`[collab] 成员预设文件损坏，已保留原文件并拒绝覆盖（${this.prefsFile(cwd)}）`);
			return false;
		}
		const file = this.prefsFile(cwd);
		const dir = dirname(file);
		const tmp = join(dir, `member-prefs.json.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
		try {
			mkdirSync(dir, { recursive: true });
			writeSyncToFile(tmp, JSON.stringify(prefs, null, "\t"));
			renameSync(tmp, file);
			return true;
		} catch (err) {
			try {
				rmSync(tmp, { force: true });
			} catch {
				// ignore
			}
			this.log(`[collab] 成员预设写入失败（${file}）：${(err as Error).message}`);
			return false;
		}
	}

	private readDisk(cwd: string): ProjectState {
		const file = this.stateFile(cwd);
		if (!existsSync(file)) return emptyState(cwd);
		let parsed: unknown;
		try {
			parsed = JSON.parse(readFileSync(file, "utf8"));
		} catch (err) {
			throw new CollabStoreError(`协作状态文件无法解析（${file}）：${(err as Error).message}`);
		}
		if (!parsed || typeof parsed !== "object") throw new CollabStoreError(`协作状态文件格式无效（${file}）`);
		const raw = parsed as Partial<ProjectState>;
		const pendingMembers: Record<string, PendingMemberMeta> = {};
		if (raw.pendingMembers && typeof raw.pendingMembers === "object" && !Array.isArray(raw.pendingMembers)) {
			for (const [sid, value] of Object.entries(raw.pendingMembers as Record<string, unknown>)) {
				if (!sid || !value || typeof value !== "object" || Array.isArray(value)) continue;
				const o = value as Record<string, unknown>;
				if (o.sessionId !== sid || typeof o.title !== "string" || typeof o.cwd !== "string") continue;
				pendingMembers[sid] = {
					sessionId: sid,
					title: o.title,
					cwd: o.cwd,
					...(typeof o.sessionFile === "string" && o.sessionFile ? { sessionFile: o.sessionFile } : {}),
					...(typeof o.model === "string" && o.model ? { model: o.model } : {}),
					...(typeof o.thinkingLevel === "string" && o.thinkingLevel ? { thinkingLevel: o.thinkingLevel } : {}),
					createdAt: typeof o.createdAt === "number" && Number.isFinite(o.createdAt) ? o.createdAt : 0,
				};
			}
		}
		const st: ProjectState = {
			schemaVersion: 1,
			revision: Number.isFinite(raw.revision) ? Number(raw.revision) : 0,
			cwd: normalizeProjectCwd(typeof raw.cwd === "string" && raw.cwd ? raw.cwd : cwd),
			links: Array.isArray(raw.links) ? (raw.links as StoredLink[]) : [],
			tasks: Array.isArray(raw.tasks) ? (raw.tasks as StoredTask[]) : [],
			requests: raw.requests && typeof raw.requests === "object" ? (raw.requests as Record<string, RequestRecord>) : {},
			formerMembers: Array.isArray(raw.formerMembers) ? (raw.formerMembers as string[]) : [],
			pendingMembers,
			enabledParentIds: Array.isArray(raw.enabledParentIds)
				? [...new Set(raw.enabledParentIds.filter((id) => typeof id === "string" && !!id))]
				: [],
			works: Array.isArray(raw.works)
				? raw.works.filter(
						(w) =>
							w &&
							typeof w.workId === "string" &&
							typeof w.parentSessionId === "string" &&
							typeof w.title === "string" &&
							Number.isFinite(w.updatedAt) &&
							(w.replyEntryId === undefined || typeof w.replyEntryId === "string") &&
							Array.isArray(w.taskIds) &&
							w.taskIds.every((id) => typeof id === "string"),
					)
				: [],
			awaits: Array.isArray(raw.awaits)
				? raw.awaits
						.filter(
							(w) =>
								w &&
								typeof w.waitId === "string" &&
								typeof w.parentSessionId === "string" &&
								Array.isArray(w.taskIds) &&
								w.taskIds.length > 0 &&
								w.taskIds.every((id) => typeof id === "string") &&
								typeof w.objective === "string" &&
								["waiting", "resuming", "interrupted"].includes(w.status),
						)
						.map((w) => ({
							...w,
							handoff: w.handoff === "readOnly" || w.handoff === "withinScope" ? w.handoff : undefined,
							used: Number.isInteger(w.used) && w.used! >= 0 ? Math.min(2, w.used!) : w.used === undefined ? 0 : 2,
							selectedLinks:
								w.selectedLinks === undefined
									? undefined
									: Array.isArray(w.selectedLinks) && w.selectedLinks.every((x) => typeof x === "string")
										? [...new Set(w.selectedLinks)].sort()
										: [],
							workId: typeof w.workId === "string" ? w.workId : undefined,
						}))
				: [],
		};
		return st;
	}

	private acquireLock(cwd: string): () => void {
		const dir = this.projectDir(cwd);
		mkdirSync(dir, { recursive: true });
		const lock = this.lockFile(cwd);
		for (let attempt = 0; attempt < 2; attempt++) {
			try {
				const fd = openSync(lock, "wx");
				try {
					writeSync(fd, JSON.stringify({ pid: process.pid, at: this.now() }));
				} finally {
					closeSync(fd);
				}
				return () => {
					try {
						rmSync(lock, { force: true });
					} catch {
						// best effort
					}
				};
			} catch (err) {
				const e = err as NodeJS.ErrnoException;
				if (e.code !== "EEXIST") throw new CollabStoreError(`无法写入协作状态锁：${e.message}`);
				// Lock exists: check whether the holder is alive and not us.
				let holder: { pid?: number; at?: number } = {};
				try {
					holder = JSON.parse(readFileSync(lock, "utf8")) as { pid?: number; at?: number };
				} catch {
					holder = {};
				}
				const pid = Number(holder.pid ?? 0);
				const stale = !pidAlive(pid) || (holder.at && this.now() - holder.at > 30_000);
				if (stale && attempt === 0) {
					try {
						rmSync(lock, { force: true });
					} catch {
						// another process may have removed it
					}
					continue;
				}
				throw new CollabStoreError(`协作状态正被另一进程写入（pid=${pid || "?"}），已拒绝覆盖`);
			}
		}
		throw new CollabStoreError("无法获取协作状态写锁");
	}

	private writeDisk(cwd: string, state: ProjectState): void {
		const file = this.stateFile(cwd);
		const dir = dirname(file);
		const release = this.acquireLock(cwd);
		const tmp = join(dir, `state.json.tmp-${process.pid}-${randomUUID().slice(0, 8)}`);
		try {
			mkdirSync(dir, { recursive: true });
			writeSyncToFile(tmp, JSON.stringify(state, null, "\t"));
			renameSync(tmp, file);
		} catch (err) {
			try {
				rmSync(tmp, { force: true });
			} catch {
				// ignore
			}
			throw new CollabStoreError(`协作状态写入失败（${file}）：${(err as Error).message}`);
		} finally {
			release();
		}
	}

	/** Load (and once per process reconcile) a project's state. */
	load(cwd: string): ProjectState {
		const key = projectKeyOf(cwd);
		const cached = this.cache.get(key);
		if (cached) return cached;
		const st = this.readDisk(cwd);
		if (!this.recovered.has(key)) {
			this.recovered.add(key);
			let changed = false;
			for (const t of st.tasks) {
				if (t.status === "starting" || t.status === "running") {
					// No executor can survive a process restart: reconcile to interrupted.
					t.status = "interrupted";
					t.errorCode = t.errorCode ?? "INTERRUPTED";
					t.endedAt = t.endedAt ?? this.now();
					t.updatedAt = this.now();
					changed = true;
				}
			}
			for (const w of st.awaits ?? []) {
				if (w.status !== "resuming") continue;
				w.status = "interrupted";
				w.updatedAt = this.now();
				changed = true;
			}
			if (changed) {
				st.revision += 1;
				try {
					this.writeDisk(cwd, st);
				} catch (err) {
					this.log(`[collab] 启动对账写入失败（${cwd}）：${(err as Error).message}`);
				}
			}
		}
		this.cache.set(key, st);
		return st;
	}

	/** Serialized read-modify-write for one project. The mutator returns
	 *  `{ changed, result }`; on `changed === false` nothing is written and the
	 *  revision stays unchanged. Any throw leaves the persisted state untouched. */
	async mutate<T>(
		cwd: string,
		mutator: (draft: ProjectState) => { changed: boolean; result: T },
	): Promise<{ state: ProjectState; result: T; revision: number; changed: boolean }> {
		const key = projectKeyOf(cwd);
		const prev = this.queues.get(key) ?? Promise.resolve();
		const next = prev
			.catch(() => {})
			.then(async () => {
				const st = this.load(cwd);
				const draft: ProjectState = JSON.parse(JSON.stringify(st)) as ProjectState;
				const { changed, result } = mutator(draft);
				if (!changed) return { state: st, result, revision: st.revision, changed: false };
				draft.revision = st.revision + 1;
				this.writeDisk(cwd, draft);
				this.cache.set(key, draft);
				return { state: draft, result, revision: draft.revision, changed: true };
			});
		this.queues.set(
			key,
			next.catch(() => {}),
		);
		return next;
	}

	/** Enumerate persisted project identities only on a global disable, not on hot paths. */
	projectsWithState(): string[] {
		const projects = new Set(Array.from(this.cache.values(), (s) => s.cwd));
		if (existsSync(this.root)) {
			for (const dir of readdirSync(this.root, { withFileTypes: true })) {
				if (!dir.isDirectory()) continue;
				try {
					const raw = JSON.parse(readFileSync(join(this.root, dir.name, "state.json"), "utf8"));
					if (typeof raw.cwd === "string" && projectKeyOf(raw.cwd) === dir.name) projects.add(raw.cwd);
				} catch {
					/* preserve unreadable state */
				}
			}
		}
		return [...projects];
	}

	/** Wait for all queued writes (shutdown/tests). */
	async flush(): Promise<void> {
		for (const q of Array.from(this.queues.values())) {
			try {
				await q;
			} catch {
				// ignore
			}
		}
	}
}

function writeSyncToFile(path: string, data: string): void {
	const fd = openSync(path, "w");
	try {
		writeSync(fd, data);
	} finally {
		closeSync(fd);
	}
}
