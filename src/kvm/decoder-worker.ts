// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

// Child process entry. It decodes one frame and exits, so the runtime is never torn down.
import {
	newQuickJSWASMModuleFromVariant,
	newVariant,
	type QuickJSContext,
	type QuickJSHandle,
	RELEASE_SYNC,
} from "quickjs-emscripten";
import { type DecodeJob, type DecodeStage, PROCESS_STAGES } from "./decoder.js";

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

// decode_worker.js is a Web Worker script. Its top level sets self.queue and registers a message
// listener, and its error handler posts the stack. These stand-ins reach nothing outside the guest.
// A reported exception fails the frame instead of returning a partly decoded image.
const WORKER_GLOBALS = `
var self = {
 addEventListener: function() {},
 removeEventListener: function() {},
 postMessage: function(message) { if (message && message.cmd === "exception") throw new Error(); }
};
var addEventListener = self.addEventListener;
var removeEventListener = self.removeEventListener;
var postMessage = self.postMessage;
var console = { log: function() {}, info: function() {}, warn: function() {}, error: function() {}, debug: function() {} };
function setTimeout() { return 0; }
function clearTimeout() {}
function importScripts() {}
`;

// A 4,096 x 1,024 frame needs 16 MiB each for input and output, a copy of the output and about
// 31 MB of YUV history in the firmware decoder.
const MEMORY_LIMIT = 160 * 1024 * 1024;
const WASM_PAGE = 64 * 1024;

type Job = Omit<DecodeJob, "compressed"> & { readonly compressed: Uint8Array };

async function readJob(): Promise<Job> {
	const bytes = new Uint8Array(await Bun.stdin.arrayBuffer());
	const length = new DataView(bytes.buffer).getUint32(0, true);
	const header: unknown = JSON.parse(new TextDecoder().decode(bytes.subarray(4, 4 + length)));
	return { ...(header as Omit<DecodeJob, "compressed">), compressed: bytes.subarray(4 + length) };
}

/** No host callbacks, module loader, network, session objects or environment in the guest. */
async function decode({
	source,
	info,
	compressed,
	width,
	height,
	timeoutMs,
}: Job): Promise<Uint8Array | DecodeStage> {
	// Emscripten QuickJS does not count allocation sizes, so the runtime limit below only rejects
	// single large allocations. The bounded linear memory caps the total.
	const wasmMemory = new WebAssembly.Memory({
		initial: 256,
		maximum: MEMORY_LIMIT / WASM_PAGE,
	});
	const wasm = await newQuickJSWASMModuleFromVariant(newVariant(RELEASE_SYNC, { wasmMemory }));
	const vm = wasm.newContext();
	vm.runtime.setMemoryLimit(96 * 1024 * 1024);
	vm.runtime.setMaxStackSize(512 * 1024);
	let deadline = Number.POSITIVE_INFINITY;
	let interrupted = false;
	vm.runtime.setInterruptHandler(() => {
		interrupted ||= performance.now() >= deadline;
		return interrupted;
	});

	const aligned = new Uint8Array(Math.ceil(compressed.byteLength / 4) * 4);
	aligned.set(compressed);
	const input = vm.newArrayBuffer(aligned.buffer);
	const output = vm.newArrayBuffer(new ArrayBuffer(width * height * 4));
	vm.setProp(vm.global, "inputBytes", input);
	vm.setProp(vm.global, "outputBytes", output);

	const fail = (error: QuickJSHandle, stage: DecodeStage): DecodeStage =>
		interrupted ? "interrupted" : outOfMemory(vm, error) ? "memory" : stage;
	deadline = performance.now() + timeoutMs;
	// Prefer the instance the firmware creates for its worker. A second one costs 31 MB.
	const loaded = evaluate(
		vm,
		`
		var decodeFrame = (function() {
			${HELPERS}
			${WORKER_GLOBALS}
			const decoder = (function() {
				${source}
				return typeof dec !== "undefined" && dec instanceof Decoder ? dec : new Decoder();
			})();
			if (typeof decoder.setImageBuffer !== "function" || typeof decoder.decode !== "function")
				throw new Error();
			return function(info) {
				decoder.setImageBuffer(new ImageData(${width}, ${height}, outputBytes));
				decoder.decode(info, new Int32Array(inputBytes));
			};
		})();
		`,
	);
	if (loaded) return fail(loaded, "load");
	const decoded = evaluate(vm, `decodeFrame(${JSON.stringify(info)})`);
	if (decoded) return fail(decoded, "decode");

	try {
		const bytes = vm.getArrayBuffer(output).value;
		return bytes.byteLength === width * height * 4 ? bytes.slice() : "output";
	} catch {
		// The guest detached the buffer, or no memory was left for the copy.
		return "output";
	}
}

/** Returns the thrown handle. Never deserialize a guest-controlled return value or exception. */
function evaluate(vm: QuickJSContext, code: string): QuickJSHandle | undefined {
	const result = vm.evalCode(code, "decode_worker.js", { type: "global" });
	if (result.error) return result.error;
	result.value.dispose();
}

/** Compare the error with QuickJS's fixed message. Reads only a short string. */
function outOfMemory(vm: QuickJSContext, error: QuickJSHandle): boolean {
	try {
		if (vm.typeof(error) !== "object") return false;
		const message = vm.getProp(error, "message");
		return (
			vm.typeof(message) === "string" &&
			vm.getNumber(vm.getProp(message, "length")) === 13 &&
			vm.getString(message) === "out of memory"
		);
	} catch {
		return false;
	}
}

const result = await decode(await readJob()).catch((): DecodeStage => "process");
if (result === "process") process.exit(1);
if (typeof result === "string") process.exit(10 + PROCESS_STAGES.indexOf(result));
await Bun.write(Bun.stdout, result);
process.exit(0);
