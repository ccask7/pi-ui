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
		/* 清理失败不覆盖主错误 */
	}
}

export function createStore({ dir, files, log = () => {}, beforeReplace = () => {}, serializeValue = null } = {}) {
	const txDir = join(dir, TX_DIR);
	const ser = (key, value) => (serializeValue ? serializeValue(key, value) : serialize(kinds[key], value));
	const journalPath = join(txDir, JOURNAL);
	let committedFiles = 0;

	function cleanupTemps() {
		for (const p of Object.values(files)) {
			for (const suffix of [".tmp", ".restore.tmp"]) safeRm(`${p}${suffix}`);
		}
	}

	function cleanupTx() {
		safeRm(txDir);
		cleanupTemps();
	}

	/** 启动恢复：有日志时，若目标文件全部等于提交哈希则清理，否则用备份回滚。 */
	function recover() {
		if (!dir) return { recovered: false, rolledBack: false };
		if (!existsSync(journalPath)) {
			if (existsSync(txDir)) cleanupTx();
			else cleanupTemps();
			return { recovered: false, rolledBack: false };
		}
		let j;
		try {
			j = JSON.parse(readFileSync(journalPath, "utf8"));
		} catch (err) {
			throw new Error(`事务日志损坏，无法恢复：${err instanceof Error ? err.message : String(err)}`);
		}
		if (!j || j.version !== 1 || !Array.isArray(j.files)) {
			throw new Error("事务日志格式无效，无法恢复");
		}
		const allCommitted = j.files.every((f) => {
			if (!f || typeof f.file !== "string") return false;
			const text = readText(f.file);
			return text !== null && sha(text) === f.hash;
		});
		let rolledBack = false;
		if (!allCommitted) {
			for (const f of j.files) {
				if (!f || typeof f.file !== "string") throw new Error("事务文件记录无效");
				if (f.existed) {
					const backup = join(txDir, String(f.backup ?? ""));
					const raw = readText(backup);
					if (raw === null) throw new Error(`事务备份缺失：${f.backup}`);
					const tmp = `${f.file}.restore.tmp`;
					writeFileSync(tmp, raw, "utf8");
					renameSync(tmp, f.file);
				} else {
					safeRm(f.file);
				}
			}
			rolledBack = true;
		}
		cleanupTx();
		if (rolledBack) log("warn", "检测到未完成的记忆写入事务，已按备份恢复");
		return { recovered: true, rolledBack };
	}

	function writeAtomic(file, content) {
		const tmp = `${file}.tmp`;
		writeFileSync(tmp, content, "utf8");
		renameSync(tmp, file);
		committedFiles += 1;
	}

	/** 多文件提交：changed 只放实际变化的 key；失败时保证正式文件回到调用前。 */
	function commit(changed) {
		const entries = [];
		for (const [key, value] of changed) {
			const file = files[key];
			if (!file) throw new Error(`未知数据文件：${key}`);
			const content = ser(key, value);
			entries.push({ key, file, content, hash: sha(content) });
		}
		if (!entries.length) return { committed: 0 };
		try {
			mkdirSync(txDir, { recursive: true });
			// 1) 全部临时文件与备份先写好（此阶段不触碰正式文件）
			const plan = [];
			for (let i = 0; i < entries.length; i += 1) {
				const e = entries[i];
				const existed = existsSync(e.file);
				let backup = null;
				if (existed) {
					backup = `${e.key}.bak`;
					copyFileSync(e.file, join(txDir, backup));
				}
				writeFileSync(`${e.file}.tmp`, e.content, "utf8");
				plan.push({ key: e.key, file: e.file, hash: e.hash, existed, backup });
			}
			// 2) 事务日志落盘后才开始替换正式文件
			writeFileSync(journalPath, JSON.stringify({ version: 1, at: Date.now(), files: plan }), "utf8");
			const replaced = [];
			try {
				for (let i = 0; i < entries.length; i += 1) {
					beforeReplace({ key: entries[i].key, file: entries[i].file, index: i });
					renameSync(`${entries[i].file}.tmp`, entries[i].file);
					committedFiles += 1;
					replaced.push(plan[i]);
				}
			} catch (err) {
				// 回滚已替换的正式文件（及未替换的临时文件）
				for (const p of plan) {
					const backup = p.existed && p.backup ? join(txDir, p.backup) : null;
					try {
						if (p.existed && backup && existsSync(backup)) {
							const raw = readFileSync(backup, "utf8");
							writeAtomic(p.file, raw);
						} else if (!p.existed) {
							safeRm(p.file);
						}
					} catch {
						/* 下面继续清理；上层进入失败，恢复失败由启动恢复兜底 */
					}
				}
				cleanupTx();
				throw err;
			}
			// 3) 全部替换成功：清理事务
			safeRm(txDir);
			cleanupTemps();
			return { committed: entries.length, replaced: replaced.length };
		} catch (err) {
			safeRm(txDir);
			cleanupTemps();
			throw err;
		}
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
	};
}
