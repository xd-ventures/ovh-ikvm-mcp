// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { describe, expect, it } from "bun:test";
import { decodePixels } from "../../src/kvm/decoder.js";

const decoder = `
var temp = 1;
delete temp;
function Decoder() {}
Decoder.prototype.setImageBuffer = function(image) { this.image = image; };
Decoder.prototype.decode = function(info, words) {
 if (typeof process !== "undefined" || typeof Bun !== "undefined" ||
     typeof fetch !== "undefined" || typeof require !== "undefined" ||
     typeof WebSocket !== "undefined") throw Error("host globals");
 if (globalThis.used) throw Error("shared state");
 globalThis.used = true;
 this.image.data.set([info.color, words[0], this.image.width, 255]);
};
`;

const job = { source: decoder, info: {}, width: 1, height: 1, timeoutMs: 1000 };

describe("isolated AST2500 decoder", () => {
	it("can cancel a busy decoder without blocking HTTP on the main thread", async () => {
		const controller = new AbortController();
		const task = decodePixels(
			{ ...job, source: "while(true) {}", compressed: new ArrayBuffer(4) },
			controller.signal,
		);
		const cancel = setTimeout(() => controller.abort(), 30);
		try {
			await expect(task).rejects.toThrow("cancelled");
		} finally {
			clearTimeout(cancel);
		}
	});

	it("passes only frame data and runs each non-strict decoder in a fresh context", async () => {
		for (const color of [20, 40]) {
			const pixels = await decodePixels({
				...job,
				info: { color },
				compressed: new Uint8Array([33]).buffer,
			});
			expect([...pixels]).toEqual([color, 33, 1, 255]);
		}
	});

	it.each([
		"var NotADecoder = 0",
		"not {{ valid",
		'throw Error("private diagnostic")',
		`${decoder}\nnew ArrayBuffer(256 * 1024 * 1024)`,
		`${decoder}\nwhile(true) {}`,
	])(
		"rejects broken or over-budget code without forwarding guest errors (case %#)",
		async (source) => {
			await expect(
				decodePixels({ ...job, source, compressed: new ArrayBuffer(4), timeoutMs: 50 }),
			).rejects.toThrow(/^AST2500 decoder failed$/);
		},
	);
});
