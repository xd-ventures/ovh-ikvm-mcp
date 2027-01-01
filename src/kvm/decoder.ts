// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { checkDimensions } from "../console/types.js";
import { ConsoleError } from "../shared/errors.js";

export interface DecodeJob {
	readonly source: string;
	readonly info: object;
	readonly compressed: ArrayBuffer;
	readonly width: number;
	readonly height: number;
	readonly timeoutMs: number;
}

/** Failures the decoder process reports by exiting with 10 plus the index. Guest code cannot exit. */
export const PROCESS_STAGES = ["load", "decode", "interrupted", "memory", "output"] as const;

/** Where decoding failed. A fixed value, so guest text never reaches logs or MCP results. */
export type DecodeStage = "process" | (typeof PROCESS_STAGES)[number];

export class DecoderError extends ConsoleError {
	constructor(readonly stage: DecodeStage) {
		super("AST2500 decoder failed");
	}
}

// QuickJS interprets the firmware decoder about 50 times slower than a JIT. On a two-core VM,
// 1920 x 1080 took 9 s with flat JPEG blocks, 14 s with 20 AC terms per block and 30 s with all
// 63. Slower hosts need the margin. Each decode gets one core, see `slots`.
const BASE_BUDGET_MS = 2_000;
const BUDGET_MS_PER_PIXEL = 0.02;
const MAX_BUDGET_MS = 60_000;
/** Process startup and the frame transfer happen before the guest budget starts. */
export const DECODER_STARTUP_MS = 2_000;

/** Execution budget for one frame, about 43 s at 1920 x 1080 and at most 60 s. */
export function decodeBudget(width: number, height: number): number {
	return Math.min(MAX_BUDGET_MS, Math.round(BASE_BUDGET_MS + width * height * BUDGET_MS_PER_PIXEL));
}

/** Limits concurrent decoders to the CPU count, so the wall-clock budget measures decoding work. */
class Slots {
	private readonly waiting: Array<() => void> = [];

	constructor(private free: number) {}

	acquire(signal?: AbortSignal): Promise<void> {
		if (this.free > 0) {
			this.free--;
			return Promise.resolve();
		}
		const { promise, resolve, reject } = Promise.withResolvers<void>();
		const start = (): void => {
			signal?.removeEventListener("abort", cancel);
			resolve();
		};
		const cancel = (): void => {
			this.waiting.splice(this.waiting.indexOf(start), 1);
			reject(new ConsoleError("AST2500 decoding cancelled"));
		};
		this.waiting.push(start);
		signal?.addEventListener("abort", cancel, { once: true });
		return promise;
	}

	release(): void {
		const next = this.waiting.shift();
		if (next) next();
		else this.free++;
	}
}

const slots = new Slots(availableParallelism());
const WORKER = fileURLToPath(new URL("./decoder-worker.ts", import.meta.url));
/** Cancels each running decoder. Bun does not kill child processes when the server exits. */
const running = new Set<() => void>();

/** Kill every running decoder process, for example before the server exits. */
export function stopDecoders(): void {
	for (const cancel of running) cancel();
	running.clear();
}

/**
 * Decode in a disposable child process. Only its QuickJS guest runs firmware code. The process is
 * killed when the budget expires, including during a long native call QuickJS cannot interrupt.
 */
export async function decodePixels(job: DecodeJob, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	checkDimensions(job.width, job.height);
	await slots.acquire(signal);
	const started = performance.now();
	try {
		if (signal?.aborted) throw new ConsoleError("AST2500 decoding cancelled");
		return await runDecoder(job, signal);
	} catch (error) {
		// Any other error means the process could not run, for example because spawning failed.
		const failure = error instanceof ConsoleError ? error : new DecoderError("process");
		if (failure instanceof DecoderError) {
			const elapsed = Math.round(performance.now() - started);
			console.error(
				`AST2500 decoder failed: stage=${failure.stage} frame=${job.width}x${job.height} elapsed=${elapsed}ms budget=${job.timeoutMs}ms`,
			);
		}
		throw failure;
	} finally {
		slots.release();
	}
}

async function runDecoder(
	{ source, info, compressed, width, height, timeoutMs }: DecodeJob,
	signal?: AbortSignal,
): Promise<Buffer> {
	const header = Buffer.from(JSON.stringify({ source, info, width, height, timeoutMs }));
	const length = Buffer.alloc(4);
	length.writeUInt32LE(header.length);
	// No environment, so no credentials or .env files reach the process that runs BMC code.
	const child = Bun.spawn([process.execPath, "--no-env-file", WORKER], {
		env: {},
		stdin: new Blob([length, header, compressed]),
		stdout: "pipe",
		stderr: "ignore",
	});
	let stopped: "cancelled" | "interrupted" | undefined;
	const stop = (reason: "cancelled" | "interrupted"): void => {
		stopped ??= reason;
		child.kill("SIGKILL");
	};
	const cancel = (): void => stop("cancelled");
	const timer = setTimeout(() => stop("interrupted"), timeoutMs + DECODER_STARTUP_MS);
	signal?.addEventListener("abort", cancel, { once: true });
	running.add(cancel);
	try {
		const [pixels, code] = await Promise.all([
			readPixels(child.stdout, width * height * 4),
			child.exited,
		]);
		if (stopped === "cancelled") throw new ConsoleError("AST2500 decoding cancelled");
		if (stopped) throw new DecoderError(stopped);
		if (code === 0 && pixels) return pixels;
		throw new DecoderError(stageOf(code));
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", cancel);
		running.delete(cancel);
		// Release the slot only after the process is gone.
		child.kill("SIGKILL");
		await child.exited;
	}
}

/** Accept exactly one frame. Anything else is an output failure. */
async function readPixels(
	stream: ReadableStream<Uint8Array>,
	size: number,
): Promise<Buffer | undefined> {
	const pixels = Buffer.allocUnsafe(size);
	let offset = 0;
	for await (const chunk of stream) {
		if (offset + chunk.byteLength > size) return undefined;
		pixels.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return offset === size ? pixels : undefined;
}

function stageOf(code: number): DecodeStage {
	if (code === 0) return "output";
	return PROCESS_STAGES.find((_, index) => index + 10 === code) ?? "process";
}
