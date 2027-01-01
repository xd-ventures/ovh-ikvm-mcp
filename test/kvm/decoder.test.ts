// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import {
	type DecodeJob,
	DecoderError,
	type DecodeStage,
	decodeBudget,
	decodePixels,
	stopDecoders,
} from "../../src/kvm/decoder.js";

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

/**
 * Has the shape of the firmware's decode_worker.js, a Web Worker script. Its top level creates a
 * decoder and a message queue, and its error handler posts the stack.
 */
const firmware = `
var instances = 0;
var Decoder = function() {
 instances++;
 this.previousYUVData = new Int32Array(4 * 1600 * 1200);
};
Decoder.prototype = {
 setImageBuffer: function(imageBuffer) {
  this.imageBuffer = imageBuffer;
  this.m_decodeBuf = imageBuffer.data;
 },
 decode: function(videoEngineInfo, recvBuffer) {
  try {
   if (videoEngineInfo.corrupt) throw new Error("corrupt frame");
   console.log("decoding");
   this.m_decodeBuf.set([instances, recvBuffer[0], self.queue.length, 255]);
  } catch (e) {
   stack_trace(e);
  }
 }
};
var dec = new Decoder();
self.queue = [];
self.decodeTimer = null;
self.addEventListener('message', function(event) {
 self.queue.push(event.data);
 clearTimeout(self.decodeTimer);
 decompress();
});
function decompress() {
 while (self.queue.length) dec.decode(self.queue[0].header, self.queue.shift().buffer);
 self.postMessage({ cmd: 'draw' });
 self.decodeTimer = setTimeout(decompress, 1);
}
function stack_trace(e) { self.postMessage({ cmd: 'exception', ex: e.stack }); }
decompress();
`;

const job = { source: decoder, info: {}, width: 1, height: 1, timeoutMs: 1000 };

async function stageOf(failing: DecodeJob): Promise<DecodeStage> {
	const error = await decodePixels(failing).then(
		() => new Error("decoded"),
		(reason: unknown) => reason,
	);
	expect(error).toBeInstanceOf(DecoderError);
	expect((error as Error).message).toBe("AST2500 decoder failed");
	return (error as DecoderError).stage;
}

const WORKER = fileURLToPath(new URL("../../src/kvm/decoder-worker.ts", import.meta.url));

/**
 * Decoder processes of this test run that are still alive. Only Linux exposes /proc. Other
 * processes that mention the worker, such as an editor or another test run, do not count.
 */
function decoderProcesses(): string[] {
	if (process.platform !== "linux") return [];
	return readdirSync("/proc").filter((pid) => {
		try {
			return (
				/^\d+$/.test(pid) &&
				readFileSync(`/proc/${pid}/status`, "utf8").includes(`\nPPid:\t${process.pid}\n`) &&
				readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").includes(WORKER)
			);
		} catch {
			return false;
		}
	});
}

describe("isolated AST2500 decoder", () => {
	afterEach(() => {
		expect(decoderProcesses()).toEqual([]);
	});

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

	it("runs the firmware's worker scaffolding and reuses the decoder it creates", async () => {
		const pixels = await decodePixels({
			...job,
			source: firmware,
			compressed: new Uint8Array([7]).buffer,
		});
		expect([...pixels]).toEqual([1, 7, 0, 255]);
	});

	it("fails instead of returning a partial image when the firmware reports an exception", async () => {
		const log = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(
				await stageOf({
					...job,
					source: firmware,
					info: { corrupt: true },
					compressed: new ArrayBuffer(4),
				}),
			).toBe("decode");
		} finally {
			log.mockRestore();
		}
	});

	it.each([
		["var NotADecoder = 0", "load"],
		["not {{ valid", "load"],
		['throw Error("private diagnostic")', "load"],
		["function Decoder() {}", "load"],
		[`${decoder}\nnew ArrayBuffer(256 * 1024 * 1024)`, "memory"],
		[
			`${decoder}\nvar hoard = [];\nfor (var i = 0; i < 200; i++) hoard.push(new ArrayBuffer(1024 * 1024));`,
			"memory",
		],
		[`${decoder}\nwhile(true) {}`, "interrupted"],
		[`${decoder}\nDecoder.prototype.decode = function() { throw Error("private"); };`, "decode"],
		[`${decoder}\nDecoder.prototype.decode = function() { outputBytes.transfer(); };`, "output"],
	] as const)(
		"reports a fixed stage without forwarding guest errors (case %#)",
		async (source, stage) => {
			const log = spyOn(console, "error").mockImplementation(() => {});
			try {
				expect(
					await stageOf({ ...job, source, compressed: new ArrayBuffer(4), timeoutMs: 1000 }),
				).toBe(stage);
				expect(log).toHaveBeenCalledTimes(1);
				expect(String(log.mock.calls[0]?.[0])).toContain(`stage=${stage}`);
				expect(String(log.mock.calls[0]?.[0])).not.toContain("private");
			} finally {
				log.mockRestore();
			}
		},
	);

	it("kills a decoder stuck in a single native call that the interpreter cannot interrupt", async () => {
		const log = spyOn(console, "error").mockImplementation(() => {});
		try {
			const source = 'var h = "a".repeat(4e6); h.indexOf("a".repeat(2e6) + "b");';
			expect(
				await stageOf({ ...job, source, compressed: new ArrayBuffer(4), timeoutMs: 100 }),
			).toBe("interrupted");
			// A surviving decoder process would keep a core busy for many minutes. Only Linux exposes it.
			expect(decoderProcesses()).toEqual([]);
		} finally {
			log.mockRestore();
		}
	}, 10_000);

	it("kills running decoder processes on shutdown", async () => {
		const task = decodePixels({
			...job,
			source: "while(true) {}",
			compressed: new ArrayBuffer(4),
			timeoutMs: 30_000,
		});
		const started = performance.now();
		do await Bun.sleep(10);
		while (process.platform === "linux" && decoderProcesses().length === 0);
		stopDecoders();
		await expect(task).rejects.toThrow("cancelled");
		expect(decoderProcesses()).toEqual([]);
		expect(performance.now() - started).toBeLessThan(5_000);
	});

	it("runs one decoder per CPU core and cancels a decode that is still waiting", async () => {
		const busy = new AbortController();
		const running = Array.from({ length: availableParallelism() }, () =>
			decodePixels(
				{ ...job, source: "while(true) {}", compressed: new ArrayBuffer(4), timeoutMs: 30_000 },
				busy.signal,
			).catch((error: unknown) => error),
		);
		const waiting = new AbortController();
		const queued = decodePixels({ ...job, compressed: new ArrayBuffer(4) }, waiting.signal);
		const state = await Promise.race([
			queued.then(
				() => "settled",
				() => "settled",
			),
			Bun.sleep(500).then(() => "waiting"),
		]);
		expect(state).toBe("waiting");
		waiting.abort();
		await expect(queued).rejects.toThrow("cancelled");

		const next = decodePixels({
			...job,
			info: { color: 5 },
			compressed: new Uint8Array([33]).buffer,
		});
		busy.abort();
		expect([...(await next)]).toEqual([5, 33, 1, 255]);
		for (const error of await Promise.all(running)) expect(String(error)).toContain("cancelled");
	});

	it("reports a process failure when the decoder cannot start", async () => {
		const spawn = spyOn(Bun, "spawn").mockImplementation(() => {
			throw new Error("spawn failed");
		});
		const log = spyOn(console, "error").mockImplementation(() => {});
		try {
			expect(await stageOf({ ...job, compressed: new ArrayBuffer(4) })).toBe("process");
		} finally {
			spawn.mockRestore();
			log.mockRestore();
		}
	});
});

describe("decode budget", () => {
	it("grows with the frame size up to a fixed cap", () => {
		expect(decodeBudget(800, 600)).toBeGreaterThan(10_000);
		expect(decodeBudget(1280, 1024)).toBeGreaterThan(decodeBudget(1024, 768));
		// The firmware needed 30 s for a 1080p frame with every AC coefficient set.
		expect(decodeBudget(1920, 1080)).toBeGreaterThanOrEqual(40_000);
		expect(decodeBudget(1920, 1200)).toBeGreaterThan(decodeBudget(1920, 1080));
		expect(decodeBudget(4096, 1024)).toBe(60_000);
	});
});
