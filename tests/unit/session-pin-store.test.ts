import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SessionPinStore } from "../../server/session-pin-store.js";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe("SessionPinStore", () => {
	it("persists global pin order without changing the transcript", async () => {
		const root = await mkdtemp(join(tmpdir(), "ccui-pin-"));
		roots.push(root);
		const transcript = join(root, "project", "one.jsonl");
		await mkdir(join(root, "project"), { recursive: true });
		await writeFile(transcript, "transcript", "utf8");
		const store = new SessionPinStore(root);
		store.set(transcript, true);
		expect(store.entries().has(resolve(transcript))).toBe(true);
		expect(await readFile(transcript, "utf8")).toBe("transcript");
		store.set(transcript, false);
		expect(store.entries().size).toBe(0);
	});

	it("ignores malformed metadata", async () => {
		const root = await mkdtemp(join(tmpdir(), "ccui-pin-"));
		roots.push(root);
		await writeFile(join(root, "ccui-pinned-sessions.json"), "not json", "utf8");
		expect(new SessionPinStore(root).entries().size).toBe(0);
	});
});
