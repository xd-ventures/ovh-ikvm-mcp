// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { parentPort, workerData } from "node:worker_threads";
import { getQuickJS } from "quickjs-emscripten";
import type { DecodeJob } from "./decoder.js";

// The firmware expects these browser helpers and non-strict script semantics.
const HELPERS = `
function COLOR_CACHE() { this.Index = new Uint8Array(4); this.Color = new Uint32Array(4); }
function HuffmanTable() { this.m_success = 0; this.m_length = 0; this.m_code = 0; this.m_table = []; this.m_hufVal = 0; }
function RC4State() { this.x = 0; this.y = 0; this.m = new Uint8Array(256); }
function ImageData(width, height, bytes) {
 this.width = width;
 this.height = height;
 this.data = new Uint8ClampedArray(bytes || width * height * 4);
}
`;

/** No host callbacks, module loader, network, session objects or environment in the guest. */
async function decode({
	source,
	info,
	compressed,
	width,
	height,
	timeoutMs,
}: DecodeJob): Promise<Uint8Array> {
	const wasm = await getQuickJS();
	using vm = wasm.newContext();
	vm.runtime.setMemoryLimit(96 * 1024 * 1024);
	vm.runtime.setMaxStackSize(512 * 1024);
	const deadline = performance.now() + timeoutMs;
	vm.runtime.setInterruptHandler(() => performance.now() >= deadline);

	const aligned = new Uint8Array(Math.ceil(compressed.byteLength / 4) * 4);
	aligned.set(new Uint8Array(compressed));
	using input = vm.newArrayBuffer(aligned.buffer);
	using output = vm.newArrayBuffer(new ArrayBuffer(width * height * 4));
	vm.setProp(vm.global, "inputBytes", input);
	vm.setProp(vm.global, "outputBytes", output);
	using result = vm.evalCode(
		`
		(function() {
			${HELPERS}
			const decoder = (function() {
				${source}
				return new Decoder();
			})();
			const pixels = new ImageData(${width}, ${height}, outputBytes);
			decoder.setImageBuffer(pixels);
			decoder.decode(${JSON.stringify(info)}, new Int32Array(inputBytes));
		})()
		`,
		"decode_worker.js",
		{ type: "global" },
	);
	// Never deserialize a guest-controlled return value or exception.
	if (result.error) throw new Error();
	using bytes = vm.getArrayBuffer(output);
	if (bytes.value.byteLength !== width * height * 4) throw new Error();

	return bytes.value.slice();
}

try {
	const pixels = await decode(workerData);
	parentPort?.postMessage(pixels);
} catch {
	parentPort?.postMessage(null);
}
