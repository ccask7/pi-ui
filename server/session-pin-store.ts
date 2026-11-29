import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/** Global UI-only pinned-session order. Transcript files remain untouched. */
export class SessionPinStore {
	private readonly file: string;

	constructor(sessionsRoot: string) {
		this.file = join(sessionsRoot, "ccui-pinned-sessions.json");
	}

	entries(): Map<string, number> {
		try {
			const raw: unknown = JSON.parse(readFileSync(this.file, "utf8"));
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return new Map();
			return new Map(
				Object.entries(raw)
					.filter((entry): entry is [string, number] => typeof entry[1] === "number")
					.map(([path, pinnedAt]) => [resolve(path), pinnedAt]),
			);
		} catch {
			return new Map();
		}
	}

	set(path: string, pinned: boolean): void {
		const key = resolve(path);
		const records = Object.fromEntries(this.entries());
		if (pinned) records[key] = Date.now();
		else delete records[key];
		if (Object.keys(records).length === 0) {
			rmSync(this.file, { force: true });
			return;
		}
		mkdirSync(dirname(this.file), { recursive: true });
		const temp = `${this.file}.${process.pid}.tmp`;
		writeFileSync(temp, `${JSON.stringify(records, null, 2)}\n`, "utf8");
		renameSync(temp, this.file);
	}
}
