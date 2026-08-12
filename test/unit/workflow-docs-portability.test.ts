import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "vitest";

/**
 * Host-portability contract for published workflow examples (#2346).
 *
 * Atomic runs in two hosts: an npm-installed package under Node.js and a
 * standalone binary under Bun. Authored workflows execute inside the active host, so a
 * `Bun.*` global (e.g. `Bun.spawnSync`) is undefined for npm-installed Atomic
 * even when Bun is installed separately. Shared workflow examples must therefore only use
 * APIs supported by both hosts; any intentional `Bun.*` usage must be clearly
 * marked host-specific.
 */
test("published workflow examples use no unmarked Bun.* host-specific globals", () => {
	const source = readFileSync("packages/coding-agent/docs/workflows.md", "utf8");
	const lines = source.split("\n");

	const offenders: Array<{ line: number; text: string }> = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i]!;
		if (!/\bBun\.spawnSync\b|\bBun\.spawn\b|\bBun\.write\b|\bBun\.\$\b/.test(line)) continue;
		// Allow a clearly-marked host-specific example; anything else is a portability bug.
		if (/host-specific|Bun-only|standalone only/i.test(line)) continue;
		offenders.push({ line: i + 1, text: line.trim() });
	}

	assert.deepEqual(
		offenders,
		[],
		`Published workflow examples use unmarked Bun.* host-specific globals (npm-installed Atomic runs under Node):\n` +
			offenders.map((o) => `  line ${o.line}: ${o.text}`).join("\n"),
	);
});
