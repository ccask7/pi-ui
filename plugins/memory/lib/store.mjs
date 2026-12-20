/**
 * 轻量文件存储与多文件事务：所有被修改的数据文件先写临时文件，再写事务日志，
 * 最后逐项替换；启动时按日志哈希判断已提交或回滚未完成事务。
 */
import { createHash } from "node:crypto";
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readFileSync,
	readdirSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
const TX_DIR = ".tx";
const JOURNAL = "journal.json";
const sha = (text) => createHash("sha256").update(text).digest("hex");
export const kinds = {
	records: "jsonl",
	trash: "jsonl",
	handoffs: "jsonl",
	blacklist: "json",
	modes: "json",
	excludes: "json",
	state: "json",
};
export function serialize(kind, value) {
	if (kind === "jsonl") {
		const body = (Array.isArray(value) ? value : []).map((r) => JSON.stringify(r)).join("\n");
		return body ? `${body}\n` : "";
	}
	return JSON.stringify(value ?? null);
}
function readText(p) {
	try {
		return readFileSync(p, "utf8");
	} catch {
		return null;
	}
}
function safeRm(p) {
	try {
		rmSync(p, { recursive: true, force: true });
	} catch {
	}
}
export function createStore({ dir, files, log = () => {}, beforeReplace = () => {}, beforeRestore = () => {}, serializeValue = null } = {}) {
	const txDir = join(dir, TX_DIR);
	const ser = (key, value) => (serializeValue ? serializeValue(key, value) : serialize(kinds[key], value));
	const journalPath = join(txDir, JOURNAL);
	let committedFiles = 0;
	let protectedMode = false;
	const recoveryError = (msg, cause) => {
		const err = new Error(msg);
		err.recoveryRequired = true;
		if (cause) err.cause = cause;
		return err;
	};
	const assertWritable = () => {
		if (protectedMode) throw recoveryError("记忆存储处于只读保护状态，等待事务恢复");
	};
	function cleanupTemps() {
		for (const p of Object.values(files)) {
			for (const suffix of [".tmp", ".restore.tmp"]) safeRm(`${p}${suffix}`);
		}
	}
	function cleanupTx() {
		safeRm(txDir);
		cleanupTemps();
	}
	function restoreEntry(f, hook) {
		if (hook) beforeRestore({ key: f.key, file: f.file });
		if (f.existed) {
			const backup = join(txDir, String(f.backup ?? ""));
			const raw = readText(backup);
			if (raw === null) throw new Error(`事务备份缺失：${f.backup}`);
			const tmp = `${f.file}.restore.tmp`;
			writeFileSync(tmp, raw, "utf8");
			renameSync(tmp, f.file);
			if (readText(f.file) !== raw) throw new Error(`恢复校验失败：${f.key}`);
		} else {
			if (existsSync(f.file)) rmSync(f.file, { recursive: true, force: true });
			if (existsSync(f.file)) throw new Error(`恢复清理失败：${f.key}`);
		}
	}
	function rollbackPlan(plan, useHook = true) {
		let ok = true;
		for (const f of plan) {
			try {
				restoreEntry(f, useHook);
			} catch (err) {
				ok = false;
				log("error", `事务回滚文件 ${f?.key ?? "?"} 失败：${err instanceof Error ? err.message : String(err)}`);
			}
		}
		return ok;
	}
	function recover() {
		if (!dir) return { recovered: false, rolledBack: false };
		if (!existsSync(journalPath)) {
			if (existsSync(txDir)) cleanupTx();
			else cleanupTemps();
			protectedMode = false;
			return { recovered: false, rolledBack: false };
		}
		let j;
		try {
			j = JSON.parse(readFileSync(journalPath, "utf8"));
		} catch (err) {
			protectedMode = true;
			throw recoveryError(`事务日志损坏，无法恢复：${err instanceof Error ? err.message : String(err)}`, err);
		}
		if (!j || j.version !== 1 || !Array.isArray(j.files)) {
			protectedMode = true;
			throw recoveryError("事务日志格式无效，无法恢复");
		}
		const allCommitted = j.files.every((f) => {
			if (!f || typeof f.file !== "string") return false;
			const text = readText(f.file);
			return text !== null && sha(text) === f.hash;
		});
		let rolledBack = false;
		if (!allCommitted) {
			if (!rollbackPlan(j.files, false)) {
				protectedMode = true;
				throw recoveryError("未完成事务回滚失败，已进入只读保护并保留恢复资料");
			}
			rolledBack = true;
		}
		cleanupTx();
		protectedMode = false;
		if (rolledBack) log("warn", "检测到未完成的记忆写入事务，已按备份恢复");
		return { recovered: true, rolledBack };
	}
	function writeAtomic(file, content) {
		assertWritable();
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, content, "utf8");
		renameSync(tmp, file);
		committedFiles += 1;
	}
	function commit(changed) {
		assertWritable();
		const entries = [];
		for (const [key, value] of changed) {
			const file = files[key];
			if (!file) throw new Error(`未知数据文件：${key}`);
			const content = ser(key, value);
			entries.push({ key, file, content, hash: sha(content) });
		}
		if (!entries.length) return { committed: 0 };
		let plan;
		try {
			mkdirSync(txDir, { recursive: true });
			plan = [];
			for (const e of entries) {
				const existed = existsSync(e.file);
				let backup = null;
				if (existed) {
					backup = `${e.key}.bak`;
					copyFileSync(e.file, join(txDir, backup));
				}
				writeFileSync(`${e.file}.tmp`, e.content, "utf8");
				plan.push({ key: e.key, file: e.file, hash: e.hash, existed, backup });
			}
			writeFileSync(journalPath, JSON.stringify({ version: 1, at: Date.now(), files: plan }), "utf8");
		} catch (err) {
			cleanupTx();
			throw err;
		}
		const replaced = [];
		try {
			for (let i = 0; i < entries.length; i += 1) {
				beforeReplace({ key: entries[i].key, file: entries[i].file, index: i });
				renameSync(`${entries[i].file}.tmp`, entries[i].file);
				committedFiles += 1;
				replaced.push(plan[i]);
			}
		} catch (err) {
			if (rollbackPlan(plan, true)) {
				cleanupTx();
				throw err;
			}
			protectedMode = true;
			throw recoveryError(`写入失败且回滚失败，已进入只读保护并保留事务恢复资料：${err instanceof Error ? err.message : String(err)}`, err);
		}
		cleanupTx();
		protectedMode = false;
		return { committed: entries.length, replaced: replaced.length };
	}
	return {
		recover,
		commit,
		writeAtomic,
		cleanupTemps,
		cleanupTx,
		get committedFiles() {
			return committedFiles;
		},
		get protectedMode() {
			return protectedMode;
		},
	};
}
