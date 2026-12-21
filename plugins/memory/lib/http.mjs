/** 管理界面 HTTP 路由（/store /metrics /message /provided /op /migration /export）。 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
export function createHttp(ctx) {
	const {
		C, nowMs, HASH, INVALIDATE, TRASH_TTL_MS, host, obs, store,
		resolveBinding, activeConversationId, projectKey, isProjectOnly, effectiveMode, getMode,
		listHandoffs, taskAccessible, writeGate, mutate, forgetMemory, restoreMemory, setStatus,
		verifyMemory, updateMemory, undoAction, writeMemory, redactAll, audit, auditFile, backupDir,
		noteRunModes, activeModesFor, markClosedWindow, updateModeBadge, purgeFromTrash, pruneBackups, runtimes,
		permissionsFor, isTimeWindowExcluded, persistState, handoffView, saveHandoff, archiveHandoff,
		previewMigration, rebuild, purgeProvidedFor, addExclusion, isSourceExcluded, isTextExcluded, housekeep,
		isConversationExcluded, isMessageExcluded,
	} = ctx;
	const getRecords = ctx.getRecords, getTrash = ctx.getTrash, getState = ctx.getState, getModes = ctx.getModes;
	const getBlacklist = ctx.getBlacklist, getHandoffs = ctx.getHandoffs, getExcludes = ctx.getExcludes, getReadonly = ctx.getReadonly;
		function requestClientId(req) {
			const headers = req?.headers ?? {};
			const raw =
				headers["x-pi-client-id"] ?? headers["X-Pi-Client-Id"] ?? req?.query?.clientId ?? req?.body?.clientId ?? "";
			return Array.isArray(raw) ? String(raw[0] ?? "").trim() : String(raw ?? "").trim();
		}
		host.route("GET", "/store", (req, res) => {
			const now = nowMs();
			const cid = requestClientId(req);
			const binding = resolveBinding(cid ? { clientId: cid } : null);
			const convId = binding?.conversationId || activeConversationId();
			const projectId = binding?.projectId ?? projectKey();
			const isTemporary = binding?.temporary === true || !binding;
			const visible = (rec) => {
				if (isTemporary) return false; // 临时/无身份：不读插件侧任何内容
				if (rec.scope === "global") return !isProjectOnly(projectId);
				if (rec.scope === "task" && !taskAccessible(rec, binding) && !rec.quarantined) return false; // 其他任务的现行记录不在本任务显示；隔离/待处理仍可管理
				if (rec.scopeKey === projectId) return true;
				return projectId === "unknown" && (rec.scopeKey === "unknown" || rec.scopeKey === "global");
			};
			const recs = isTemporary
				? []
				: getRecords().filter(visible).map((r) => {
						const st = C.statusOf(r, now);
						return {
							...r,
							nature: C.natureOf(r),
							reviewDays: C.reviewDaysOf(r),
							lifetime: r.lifetime ?? (r.scope === "task" ? "task" : r.validUntil ? "deadline" : "durable"),
							computedStatus: r.quarantined ? "pending" : st,
							reviewDueAt: C.reviewDueAt(r),
							scopeKind: C.scopeKind(r),
							invalidated: st !== C.STATUS.active,
							effStrength: st === C.STATUS.active ? 1 : 0,
						};
					});
			const visibleTrash = isTemporary
				? []
				: getTrash().filter((t) => {
						if (t.scope === "global") return true;
						if (t.scopeKey === projectId) return true;
						if (!t.scopeKey && projectId === "unknown") return true;
						return projectId === "unknown" && (t.scopeKey === "unknown" || t.scopeKey === "global");
					});
			const visibleIds = new Set([...recs.map((r) => r.id), ...visibleTrash.map((t) => t.id)]);
			const tasks = {};
			if (!isTemporary) {
				for (const [k, v] of Object.entries(getState().tasks ?? {})) {
					if (v && v.projectId && v.projectId === projectId) tasks[k] = v;
				}
			}
			res.json({
				ok: true,
				now,
				readonly: getReadonly(),
				conversationId: convId,
				projectId,
				mode: convId ? effectiveMode(convId, binding) : "standard",
				conversationMode: convId ? getMode(convId) : "standard",
				runMode: getModes().runModes?.[convId] ?? null,
				projectOnly: isProjectOnly(projectId),
				temporary: isTemporary,
				activeHandoff: binding ? getModes().activeHandoff?.[convId] ?? null : null,
				modeOnly: getModes().modes ?? {},
				records: recs,
				handoffs: isTemporary ? [] : listHandoffs(binding),
				provided: isTemporary ? [] : (getState().provided?.[convId] ?? []).slice(-5),
				tasks,
				blacklistCount: isTemporary ? 0 : getBlacklist().filter((b) => !b?.scopeKey || b.scopeKey === projectId || b.scopeKey === "global").length,
				excludes: { conversations: getExcludes().conversations.length, messages: getExcludes().messages.length },
				trash: visibleTrash.map((t) => ({ ...t, expiresAt: (Number(t.deletedAt) || 0) + TRASH_TTL_MS })),
				cost: getState().cost ?? {},
				undo: isTemporary
					? []
					: (getState().undo ?? [])
							.filter((u) => visibleIds.has(u.id))
							.map((u) => ({ token: u.token, kind: u.kind, id: u.id, at: u.at })),
				backups: listBackups(),
				settings: host.getSettings() ?? {},
				reviewPolicy: C.REVIEW_DAYS,
				pendingCount: recs.filter((r) => r.computedStatus === "pending" || r.computedStatus === "needs_review").length,
			});
		});
		function listBackups() {
			try {
				return readdirSync(backupDir)
					.filter((n) => n.endsWith(".jsonl"))
					.map((n) => ({ name: n, at: statSync(join(backupDir, n)).mtimeMs }))
					.sort((a, b) => b.at - a.at)
					.slice(0, 10);
			} catch {
				return [];
			}
		}
		host.route("GET", "/metrics", (req, res) => {
			const sinceMs = Number(req?.query?.since ?? 0) || 0;
			let adds = 0;
			let kills = 0;
			let rejects = 0;
			try {
				const body = readFileSync(auditFile, "utf8");
				for (const line of body.split("\n")) {
					const t = line.trim();
					if (!t) continue;
					let e;
					try {
						e = JSON.parse(t);
					} catch {
						continue;
					}
					if (sinceMs && Number(e.at) < sinceMs) continue;
					if (e.op === "add" || e.op === "auto-recover") adds += 1;
					else if (e.op === "delete" || e.op === "disable" || e.op === "invalidate" || e.op === "bulk") kills += 1;
					else if (e.op === "reject-secret" || e.op === "reject-excluded" || e.op === "reject-blacklist") rejects += 1;
				}
			} catch {
			}
			res.json({
				ok: true,
				now: nowMs(),
				since: sinceMs,
				events: obs.summarize({ sinceMs }),
				audit: { adds, kills, rejects, misrecordRate: adds > 0 ? Number((kills / adds).toFixed(3)) : null },
				cost: getState().cost ?? {},
				perRecord: obs.allStats(),
				writes: { files: store.committedFiles, observer: obs.writes },
			});
		});
		host.route("GET", "/message", (req, res) => {
			const id = String(req?.query?.messageId ?? req?.query?.id ?? "").trim();
			const cid = requestClientId(req);
			const convId = String(req?.query?.conversationId ?? "").trim();
			if (!cid || !convId || !id) {
				res.json({ ok: false, text: "缺少消息定位信息（clientId / conversationId / messageId）。" });
				return;
			}
			const binding = resolveBinding({ conversationId: convId, clientId: cid });
			if (!binding || binding.conversationId !== convId) {
				res.json({ ok: false, text: "找不到该对话或无权读取。" });
				return;
			}
			if (binding.temporary) {
				res.json({ ok: false, text: "临时对话不读取插件记忆，也不保存。" });
				return;
			}
			try {
				const msg =
					typeof host.getConversationMessage === "function"
						? host.getConversationMessage(convId, id, cid)
						: null;
				if (!msg || msg.conversationId !== convId || msg.messageId !== id) {
					res.json({ ok: false, text: "找不到该消息（可能仍在生成、已切换对话或已删除）。" });
					return;
				}
				res.json({
					ok: true,
					conversationId: msg.conversationId,
					messageId: msg.messageId,
					role: msg.role,
					text: String(msg.text ?? "").slice(0, 4000),
				});
			} catch {
				res.json({ ok: false, text: "读取消息失败。" });
			}
		});
		host.route("GET", "/provided", (req, res) => {
			const cid = requestClientId(req);
			const binding = resolveBinding(cid ? { clientId: cid } : null);
			if (!binding || binding.temporary) {
				res.json({ ok: true, conversationId: "", provided: [] });
				return;
			}
			const convId = binding.conversationId;
			const qConv = String(req?.query?.conversationId ?? "");
			if (qConv && qConv !== convId) {
				const qBind = resolveBinding({ conversationId: qConv });
				if (!qBind || qBind.projectId !== binding.projectId) {
					res.json({ ok: false, conversationId: qConv, provided: [], text: "拒绝：该对话属于其他项目或身份不明。" });
					return;
				}
			}
			const provided = (getState().provided?.[convId] ?? []).slice(-5);
			res.json({ ok: true, conversationId: convId, provided });
		});
		host.route("POST", "/op", (req, res) => {
			const body = req.body && typeof req.body === "object" ? req.body : {};
			const op = String(body.op ?? "");
			const id = String(body.id ?? "");
			const cid = requestClientId(req);
			const activeBinding = resolveBinding(cid ? { clientId: cid } : null);
			const requested = body.conversationId
				? resolveBinding({ conversationId: String(body.conversationId), ...(cid ? { clientId: cid } : {}) })
				: null;
			if (body.conversationId && activeBinding && (!requested || requested.projectId !== activeBinding.projectId)) {
				res.json({ ok: false, text: "拒绝：目标对话属于其他项目或身份不明。" });
				return;
			}
			const binding = body.conversationId ? requested : activeBinding;
			const bad = (r) => res.json({ ok: false, ...r, text: r?.text ?? r?.error ?? "操作失败" });
			const missing = (r) => res.json({ ok: r?.ok !== false, ...r, text: r?.text ?? "" });
			const gate = () => writeGate(binding, { sourceKind: "user", explicitUser: true, scopeConfirmed: true });
			const gateOk = () => { const g = gate(); if (!g.ok) missing(g); return g.ok; };
			if (op === "invalidate" || op === "disable") {
				void mutate(() => forgetMemory(id, INVALIDATE, { binding })).then(missing);
				return;
			}
			if (op === "delete") {
				void mutate(() => {
					const target = getRecords().find((r) => r.id === id);
					const out = forgetMemory(id, "delete", { binding, sourceKind: "user", explicitUser: true });
					if (out.ok && body.excludeSource === true && target) {
						addExclusion({ conversationId: target.source?.conversationId, messageId: target.source?.messageId });
						for (const r of getRecords()) {
							if (r.id !== id && isSourceExcluded(r)) {
								r.status = C.STATUS.disabled;
								r.updatedAt = nowMs();
							}
						}
						purgeProvidedFor(getRecords().filter(isSourceExcluded).map((r) => r.id));
					}
					return out;
				}).then(missing);
				return;
			}
			if (op === "restore") {
				void mutate(() => restoreMemory(id, { binding })).then(missing);
				return;
			}
			if (op === "enable" || op === "activate") {
				void mutate(() => restoreMemory(id, { binding })).then(missing);
				return;
			}
			if (op === "archive") {
				void mutate(() => setStatus(id, C.STATUS.archived, { binding })).then(missing);
				return;
			}
			if (op === "unarchive") {
				void mutate(() => setStatus(id, C.STATUS.active, { binding })).then(missing);
				return;
			}
			if (op === "verify") {
				void mutate(() =>
					verifyMemory(id, {
						binding,
						expectedVersion: body.expectedVersion ?? body.expected_version,
						expectedUpdatedAt: body.expectedUpdatedAt ?? body.expected_updated_at,
					}),
				).then(missing);
				return;
			}
			if (op === "confirm") {
				void mutate(() =>
					updateMemory(
						id,
						{
							confirm: true,
							expectedVersion: body.expectedVersion ?? body.expected_version,
							expectedUpdatedAt: body.expectedUpdatedAt ?? body.expected_updated_at,
						},
						{ sourceKind: "user", binding, explicitUser: true },
					),
				).then(missing);
				return;
			}
			if (op === "ignore-pending") {
				void mutate(() => forgetMemory(id, "delete", { binding })).then(missing);
				return;
			}
			if (op === "undo") {
				void mutate(() => undoAction(String(body.token ?? ""), { binding })).then(missing);
				return;
			}
			if (op === "exclude-source") {
				if (!gateOk()) return;
				void mutate(() => {
					const target = body.id ? getRecords().find((r) => r.id === id) : null;
					if (target) {
						if (binding && target.scope !== "global" && target.scopeKey !== binding.projectId) {
							return { ok: false, text: "拒绝：这条记忆属于其他项目。" };
						}
						addExclusion({ conversationId: target.source?.conversationId, messageId: target.source?.messageId });
						for (const r of getRecords()) {
							if (isSourceExcluded(r)) {
								r.status = C.STATUS.disabled;
								r.updatedAt = nowMs();
							}
						}
						purgeProvidedFor(getRecords().filter(isSourceExcluded).map((r) => r.id));
						return { ok: true, text: "已排除来源：相关派生记忆已退出推荐，后续不再从此来源学习。" };
					}
					addExclusion({
						conversationId: body.sourceConversationId,
						messageId: body.sourceMessageId,
					});
					return { ok: true, text: "已排除指定来源。" };
				}).then(missing);
				return;
			}
			if (op === "write" || op === "save") {
				const payload = body.record && typeof body.record === "object" ? body.record : body;
				const explicit = op === "save" || body.explicit !== false;
				void mutate(() =>
					writeMemory(
						{
							...payload,
							scope: payload.scope ?? "project",
							scopeExplicit: payload.scope === "global" || payload.scopeExplicit === true,
							source: {
								kind: "user",
								conversationId: payload.source?.conversationId ?? payload.conversationId ?? binding?.conversationId,
								messageId: payload.source?.messageId ?? payload.messageId,
								quote: payload.source?.quote ?? payload.quote,
								file: payload.source?.file,
							},
						},
						{
							sourceKind: "user",
							binding,
							explicitUser: explicit,
							scopeConfirmed: true,
							scopeExplicit: payload.scope === "global" || payload.scopeExplicit === true,
						},
					),
				).then((r) => res.json({ ok: r.ok !== false, ...r }));
				return;
			}
			if (op === "update") {
				const payload = body.record && typeof body.record === "object" ? body.record : body;
				void mutate(() =>
					updateMemory(String(payload.id ?? id), payload, {
						sourceKind: "user",
						binding,
						explicitUser: true,
					}),
				).then((r) => res.json({ ok: r.ok !== false, ...r }));
				return;
			}
			if (op === "set-mode") {
				void mutate(() => {
					const convId = String(body.conversationId ?? binding?.conversationId ?? "");
					if (!convId) return { ok: false, text: "缺少会话身份，无法设置模式。" };
					const mode = C.MODES.includes(body.mode) ? body.mode : "standard";
					const scope = body.scope === "run" ? "run" : "conversation";
					const prevConvMode = getMode(convId);
					if (scope === "run") {
						const currentRun = runtimes.get(convId)?.runId || "";
						getModes().runModes[convId] = currentRun
							? { mode, appliedRunId: currentRun, pending: false, at: nowMs() }
							: { mode, appliedRunId: "", pending: true, at: nowMs() };
						if (mode === "off" && prevConvMode !== "off") { if (currentRun) markClosedWindow(convId, true); }
					} else {
						getModes().modes[convId] = mode;
						delete getModes().runModes[convId];
						if (mode === "off" && prevConvMode !== "off") markClosedWindow(convId, true);
						else if (mode !== "off" && prevConvMode === "off") markClosedWindow(convId, false);
					}
					if (runtimes.has(convId)) {
						const runId = runtimes.get(convId)?.runId || "";
						noteRunModes(convId, activeModesFor(convId, { conversationId: convId, runId }));
					}
					audit({ op: "set-mode", conversationId: convId, mode, scope });
					updateModeBadge(convId);
					return { ok: true, mode, scope, text: `记忆模式已设为「${C.MODE_LABEL[mode]}」（${scope === "run" ? "仅本轮" : "本对话"}）` };
				}).then(missing);
				return;
			}
			if (op === "set-project-only") {
				void mutate(() => {
					const pid = String(body.projectId ?? binding?.projectId ?? "");
					if (!pid || pid === "unknown") return { ok: false, text: "缺少项目身份。" };
					if (binding && pid !== binding.projectId) return { ok: false, text: "拒绝：不能修改其他项目的设置。" };
					getModes().projectOnly[pid] = body.on === true;
					audit({ op: "set-project-only", projectId: pid, on: body.on === true });
					return { ok: true, on: body.on === true, text: body.on === true ? "已开启仅本项目：个人记忆不参与，也禁止向个人范围提升。" : "已关闭仅本项目。" };
				}).then(missing);
				return;
			}
			if (op === "set-exception") {
				void mutate(() => {
					const text = String(body.text ?? "").slice(0, 400);
					if (!text) return { ok: false, text: "内容为空。" };
					if (!binding) return { ok: false, text: "无法确定当前项目/对话身份。" };
					const res = writeMemory(
						{
							type: body.type && C.TYPES.includes(body.type) ? body.type : C.guessType(text),
							nature: "exception",
							content: text,
							scope: "project",
							scopeExplicit: true,
							status: C.STATUS.active,
							source: { kind: "user" },
						},
						{ sourceKind: "user", binding, explicitUser: true, scopeConfirmed: true },
					);
					if (res.ok) audit({ op: "exception", id: res.id, scopeKey: binding.projectId });
					return res;
				}).then(missing);
				return;
			}
			if (op === "import") {
				if (!gateOk()) return;
				const list = Array.isArray(body.records) ? body.records : [];
				void mutate(() => {
					let added = 0;
					let skipped = 0;
					const seenIds = new Set(getRecords().map((r) => r.id));
					const myProject = binding.projectId || projectKey();
					for (const raw of list.slice(0, 500)) {
						if (!raw || typeof raw !== "object") {
							skipped += 1;
							continue;
						}
						const rec = C.normalizeRecord(raw, nowMs());
						if (!rec.id || !rec.content || seenIds.has(rec.id)) {
							skipped += 1;
							continue;
						}
						const secret = redactAll([rec.content, rec.excerpt, rec.rationale, rec.conditions, rec.source?.quote]);
						if (secret.hit) {
							audit({ op: "reject-secret", rule: secret.hit, where: "import" });
							skipped += 1;
							continue;
						}
						if (
							getExcludes().hashes.includes(HASH(rec.content)) ||
							isTextExcluded(rec.content) ||
							getBlacklist().some((b) => b.hash === HASH(rec.content)) ||
							C.hitsBlacklist(rec, getBlacklist())
						) {
							skipped += 1;
							continue;
						}
						if (rec.scope === "global" && isProjectOnly(myProject)) {
							skipped += 1;
							continue;
						}
						if (rec.scope !== "global" && rec.scopeKey && rec.scopeKey !== "unknown" && rec.scopeKey !== myProject) {
							skipped += 1;
							continue;
						}
						rec.nature = C.NATURES.includes(rec.nature) ? rec.nature : C.classifyNature(rec.content, { type: rec.type });
						rec.policyVersion = 2;
						if (raw.schema !== 3 || !Number(raw.lastVerifiedAt)) {
							rec.verifiedUnknown = true;
							rec.lastVerifiedAt = 0;
							if (rec.status === C.STATUS.active) rec.status = C.STATUS.needs_review;
						}
						rec.scopeKey = rec.scope === "global" ? "global" : myProject;
						if (rec.scope !== "global" && raw.scopeKey === "unknown") {
							rec.quarantined = true;
							rec.quarantineReason = "import-unowned";
						}
						getRecords().push(rec);
						seenIds.add(rec.id);
						added += 1;
					}
					rebuild();
					audit({ op: "import", added, skipped });
					return { ok: true, added, skipped, text: `已导入 ${added} 条（跳过 ${skipped} 条：重复/无效/敏感/已删除）` };
				}).then(missing);
				return;
			}
			if (op === "quarantine" || op === "unquarantine" || op === "promote") {
				if (!gateOk()) return;
				void mutate(() => {
					const rec = getRecords().find((r) => r.id === id);
					if (!rec) return { ok: false, text: "找不到" };
					if (binding && rec.scope !== "global" && rec.scopeKey !== binding.projectId) return { ok: false, text: "拒绝：属于其他项目。" };
					const on = op === "quarantine" ? body.on !== false : false;
					rec.quarantined = on;
					if (!on) {
						rec.status = C.STATUS.active;
						rec.confirmedBy = "user";
						rec.author = "user";
						rec.lastVerifiedAt = nowMs();
						rec.verifiedUnknown = false;
						rec.reviewAt = 0;
						rec.quarantineReason = undefined;
						if (rec.nature === "experiment" || rec.nature === "tentative") {
							const formal = C.classifyNature(rec.content, { type: rec.type });
							rec.nature = ["experiment", "tentative"].includes(formal) ? "unknown" : formal;
						}
						rec.policyVersion = 2;
					} else {
						rec.status = C.STATUS.needs_review;
					}
					rec.updatedAt = nowMs();
					audit({ op: "quarantine", id, on });
					return { ok: true, text: rec.quarantined ? `已放进待确认 [${id}]` : `已确认 [${id}]` };
				}).then(missing);
				return;
			}
			if (op === "bulk") {
				const ids = Array.isArray(body.ids) ? body.ids.map(String).slice(0, 500) : [];
				const action = String(body.action ?? "");
				const allowed = ["invalidate", "delete", "restore", "pin", "unpin", "quarantine", "unquarantine", "archive", "unarchive"];
				if (!ids.length) {
					res.status(400).json({ ok: false, error: "ids 为空" });
					return;
				}
				if (!allowed.includes(action)) {
					res.status(400).json({ ok: false, error: `未知的批量动作：${action || "(空)"}` });
					return;
				}
				if (!gateOk()) return;
				void mutate(() => {
					let n = 0;
					for (const one of ids) {
						const rec = getRecords().find((r) => r.id === one);
						if (!rec) continue;
						if (binding && rec.scope !== "global" && rec.scopeKey !== binding.projectId) continue; // 只作用于当前项目可见条目
						if (action === "invalidate") {
							if (forgetMemory(one, INVALIDATE, { binding }).ok) n += 1;
						} else if (action === "delete") {
							if (forgetMemory(one, "delete", { binding }).ok) n += 1;
						} else if (action === "restore") {
							if (restoreMemory(one, { binding }).ok) n += 1;
						} else if (action === "pin" || action === "unpin") {
							rec.pinned = action === "pin";
							rec.updatedAt = nowMs();
							n += 1;
						} else if (action === "archive" || action === "unarchive") {
							rec.status = action === "archive" ? C.STATUS.archived : C.STATUS.active;
							rec.updatedAt = nowMs();
							n += 1;
						} else if (action === "quarantine" || action === "unquarantine") {
							rec.quarantined = action === "quarantine";
							if (action === "quarantine") rec.status = C.STATUS.needs_review;
							rec.updatedAt = nowMs();
							n += 1;
						}
					}
					audit({ op: "bulk", action, count: n });
					const label =
						{ invalidate: "停用", delete: "删除", restore: "恢复", pin: "星标", unpin: "取消星标", archive: "归档", unarchive: "取消归档", quarantine: "放进待确认", unquarantine: "确认" }[action] ?? action;
					return { ok: true, count: n, text: `已${label} ${n} 条` };
				}).then(missing);
				return;
			}
			if (op === "housekeep") {
				if (!gateOk()) return;
				void mutate(() => {
					const r = housekeep();
					return {
						ok: true,
						text: `整理完成：清理回收站 ${r.prunedTrash} 条${r.stale ? `，${r.stale} 条绑定文件已变化（转为待复核）` : ""}`,
					};
				}).then(missing);
				return;
			}
			if (op === "purge") {
				void mutate(() => purgeFromTrash(id, { binding })).then(missing);
				return;
			}
			if (op === "empty-trash") {
				void mutate(() => purgeFromTrash("", { binding })).then(missing);
				return;
			}
			if (op === "clean-backups") {
				if (!gateOk()) return;
				pruneBackups();
				res.json({ ok: true, backups: listBackups(), text: "已按保留策略清理旧快照（最多 5 份、30 天）。" });
				return;
			}
			if (op === "feedback") {
				if (!gateOk()) return;
				const kind = body.kind === "neg" ? "neg" : "pos";
				void mutate(() => {
					const rec = getRecords().find((r) => r.id === id);
					if (!rec) return { ok: false, text: "找不到" };
					if (binding && rec.scope !== "global" && rec.scopeKey !== binding.projectId) {
						return { ok: false, text: "拒绝：这条记忆属于其他项目。" };
					}
					rec.feedback = rec.feedback ?? { pos: 0, neg: 0 };
					rec.feedback[kind] = (Number(rec.feedback[kind]) || 0) + 1;
					rec.lastUsedAt = nowMs();
					if (kind === "neg") {
						rec.status = C.STATUS.disabled;
						rec.invalidated = true;
					}
					return { ok: true, text: kind === "pos" ? "已记为有用" : "已记为不相关并停用该条" };
				}).then(missing);
				return;
			}
			if (op === "history-search") {
				const query = String(body.query ?? "").trim();
				if (!query) {
					bad({ text: "请输入关键词。" });
					return;
				}
				if (!binding) {
					bad({ text: "无法确定当前会话/项目身份，已停止历史检索。" });
					return;
				}
				const mode = effectiveMode(binding.conversationId, binding);
				const startPerm = permissionsFor(binding.conversationId, binding);
				if (binding.temporary || mode === "off" || !startPerm.read || !startPerm.trace) {
					bad({ text: "当前对话已关闭记忆（或为临时对话），无法检索历史。" });
					return;
				}
				const convId = binding.conversationId;
				const opts = {
					requesterConversationId: convId,
					limit: C.clampInt(body.limit, 1, 20, 8),
					conversationId: body.sourceConversationId || undefined,
					fromMs: Number(body.fromMs) || 0,
					toMs: Number(body.toMs) || 0,
				};
				const run = async () => {
					let hits = [];
					try {
						hits = (await host.conversations?.searchMessages?.(query, opts)) ?? [];
					} catch {
						hits = [];
					}
					const permNow = permissionsFor(convId, binding);
					if (!permNow.read || !permNow.trace || effectiveMode(convId, binding) === "off") {
						return { ok: false, hits: [], text: "记忆权限已变更或已关闭，未返回历史内容。" };
					}
					hits = hits.filter(
						(h) =>
							!isConversationExcluded(h.conversationId) &&
							!isMessageExcluded(h.conversationId, h.messageId) &&
							!isTimeWindowExcluded(h) &&
							!isTextExcluded(h.excerpt ?? "") &&
							!isTextExcluded(query),
					);
					if (permNow.stats && !getReadonly() && convId) {
						const entry = {
							at: nowMs(),
							mode: "history-user",
							tokens: hits.reduce((n, h) => n + C.estimateTokens(h.excerpt ?? ""), 0),
							items: [],
							history: hits.length,
							query: "",
						};
						getState().provided[convId] = [...(getState().provided[convId] ?? []).slice(-4), entry];
						getState().cost = getState().cost ?? {};
						getState().cost.historyReads = (Number(getState().cost.historyReads) || 0) + 1;
						persistState();
					}
					return { ok: true, hits, text: hits.length ? `找到 ${hits.length} 段相关历史` : "未找到相关历史。" };
				};
				void run().then((r) => res.json(r));
				return;
			}
			if (op === "handoff-list") {
				res.json({ ok: true, handoffs: listHandoffs(binding) });
				return;
			}
			if (op === "handoff-continue") {
				if (!gateOk()) return;
				const h = getHandoffs().find((x) => x.id === id);
				if (!h) {
					bad({ text: "找不到交接卡。" });
					return;
				}
				if (h.projectId !== binding.projectId) {
					bad({ text: "拒绝：交接卡属于其他项目。" });
					return;
				}
				void mutate(() => {
					getModes().activeHandoff[binding.conversationId] = h.id;
					h.status = h.status === "archived" ? "paused" : h.status;
					audit({ op: "handoff-bind", id: h.id, conversationId: binding.conversationId });
					return {
						ok: true,
						handoff: handoffView(h),
						text: h.needsCheck
							? "已绑定当前对话并载入交接卡；环境或时间已变化，请先核对当前状态。"
							: "已绑定当前对话并载入交接卡。",
					};
				}).then((r) => res.json(r));
				return;
			}
			if (op === "handoff-save") {
				void mutate(() => saveHandoff(body, binding)).then(missing);
				return;
			}
			if (op === "handoff-archive" || op === "handoff-unarchive") {
				void mutate(() => {
					const out = archiveHandoff(id, op === "handoff-archive", binding);
					if (out.ok && op === "handoff-archive" && binding) {
						for (const [cid, hid] of Object.entries(getModes().activeHandoff ?? {})) {
							if (hid === id) delete getModes().activeHandoff[cid];
						}
					}
					return out;
				}).then(missing);
				return;
			}
			if (op === "migration-preview") {
				const fresh = previewMigration(getRecords()).summary;
				res.json({
					ok: true,
					preview: fresh,
					lastApplied: getState().lastMigration ?? null,
					inventory: {
						records: getRecords().length,
						trash: getTrash().length,
						blacklist: getBlacklist().length,
						handoffs: getHandoffs().length,
					},
					text: "已生成只读盘点结果（不含正文）；V3.1 迁移按策略版本幂等执行。",
				});
				return;
			}
			if (op === "export" || op === "export-now") {
				res.json({ ok: true, url: "export" });
				return;
			}
			bad({ error: `未知 op：${op}`, text: `未知 op：${op}` });
		});
		host.route("GET", "/migration/preview", (_req, res) => {
			const fresh = previewMigration(getRecords()).summary;
			res.json({
				ok: true,
				preview: fresh,
				lastApplied: getState().lastMigration ?? null,
				inventory: { records: getRecords().length, trash: getTrash().length, blacklist: getBlacklist().length, handoffs: getHandoffs().length },
			});
		});
		host.route("GET", "/export", (req, res) => {
			const cid = requestClientId(req);
			const binding = resolveBinding(cid ? { clientId: cid } : null);
			if (!binding || binding.temporary || effectiveMode(binding.conversationId, binding) === "off") {
				res.status(403).json({ ok: false, error: "身份缺失、临时对话或记忆已关闭，不能导出记忆。" });
				return;
			}
			const projectId = binding.projectId || projectKey();
			const outRecords = getRecords().filter(
				(r) => r.scope === "global" || r.scopeKey === projectId || (projectId === "unknown" && r.scopeKey === "unknown"),
			);
			const outHandoffs = getHandoffs().filter((h) => h.projectId === projectId);
			const outBlacklist = getBlacklist().filter(
				(b) => !b?.scopeKey || b.scopeKey === projectId || b.scopeKey === "global",
			);
			res.setHeader("Content-Type", "application/json; charset=utf-8");
			res.setHeader(
				"Content-Disposition",
				`attachment; filename="ccui-memory-${new Date().toISOString().slice(0, 10)}.json"`,
			);
			res.end(
				JSON.stringify(
					{ version: 3, exportedAt: nowMs(), projectId, records: outRecords, handoffs: outHandoffs, blacklist: outBlacklist },
					null,
					2,
				),
			);
		});
}
