import { describe, expect, it } from "vitest";
import { COMPOSER_HARD_MAX_H, COMPOSER_MIN_CONTENT_H, composerTextareaCap } from "../../web/src/composer-layout.js";

describe("composerTextareaCap", () => {
	it("clamps a persisted 720px composer so the message pane keeps its minimum height", () => {
		// 600px conversation area, 100px of composer chrome (padding + toolbar), no fixed siblings.
		const cap = composerTextareaCap({
			containerH: 600,
			fixedSiblingsH: 0,
			boxH: 100 + 35,
			textareaH: 35,
		});
		expect(cap).toBe(600 - 100 - COMPOSER_MIN_CONTENT_H);
		expect(cap).toBeLessThan(COMPOSER_HARD_MAX_H);
	});

	it("accounts for fixed siblings (goalbar/header/plan board) and never exceeds the hard max", () => {
		expect(
			composerTextareaCap({
				containerH: 900,
				fixedSiblingsH: 80,
				boxH: 70 + 200,
				textareaH: 200,
			}),
		).toBe(900 - 80 - 70 - 160);
		expect(
			composerTextareaCap({
				containerH: 2000,
				fixedSiblingsH: 0,
				boxH: 70 + 220,
				textareaH: 220,
			}),
		).toBe(COMPOSER_HARD_MAX_H);
	});

	it("falls back to the hard max when the conversation area is hidden", () => {
		expect(composerTextareaCap({ containerH: 0, fixedSiblingsH: 0, boxH: 100, textareaH: 35 })).toBeNull();
	});

	it("never returns less than the minimum textarea height on tiny viewports", () => {
		expect(
			composerTextareaCap({
				containerH: 180,
				fixedSiblingsH: 0,
				boxH: 100 + 35,
				textareaH: 35,
				minTextareaH: 40,
			}),
		).toBe(40);
	});
});
