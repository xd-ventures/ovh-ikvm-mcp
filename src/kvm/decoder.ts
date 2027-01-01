// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { Worker } from "node:worker_threads";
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

/** Transfer the frame to a disposable worker. Only the QuickJS guest runs firmware code. */
export async function decodePixels(job: DecodeJob, signal?: AbortSignal): Promise<Buffer> {
	signal?.throwIfAborted();
	checkDimensions(job.width, job.height);
	const worker = new Worker(new URL("./decoder-worker.ts", import.meta.url), {
		env: {},
		workerData: job,
		transferList: [job.compressed],
	});
	const pending = Promise.withResolvers<Buffer>();
	const abort = () => pending.reject(new ConsoleError("AST2500 decoding cancelled"));
	const fail = () => pending.reject(new ConsoleError("AST2500 decoder failed"));
	// Bound setup and teardown in addition to the interpreter's execution budget.
	const timer = setTimeout(fail, job.timeoutMs + 2000);
	try {
		signal?.addEventListener("abort", abort, { once: true });
		worker.once("error", fail);
		worker.once("exit", fail);
		worker.once("message", (data: unknown) => {
			if (data instanceof Uint8Array && data.byteLength === job.width * job.height * 4)
				pending.resolve(Buffer.from(data));
			else fail();
		});
		return await pending.promise;
	} finally {
		clearTimeout(timer);
		signal?.removeEventListener("abort", abort);
		void worker.terminate();
	}
}
