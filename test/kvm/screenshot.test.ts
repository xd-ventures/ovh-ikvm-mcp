// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { afterAll, afterEach, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { PNG } from "pngjs";
import { decodeBudget } from "../../src/kvm/decoder.js";
import { clearDecoderCache } from "../../src/kvm/decoder-fetcher.js";
import { captureKvmScreenshot } from "../../src/kvm/screenshot.js";
import { MockBmcServer } from "../helpers/mock-bmc-server.js";

/**
 * Does the work of the firmware decoder for every 8x8 block of a flat JPEG frame: it clears the
 * coefficient buffer per data unit, reads Huffman symbols through method calls, runs an integer
 * IDCT on three components and converts colours through tables. On a two-core VM it took as long
 * as the firmware, about 6 s at 1280 x 1024. Detailed screens cost up to three times more.
 */
const COSTLY_DECODER = `
var Decoder = function() {
 this.previousYUVData = new Int32Array(4 * 1600 * 1200);
 this.coefficients = new Int16Array(384);
 this.workspace = new Int32Array(64);
 this.tile = new Uint8Array(192);
 this.quant = new Int32Array(64);
 this.lengths = new Uint8Array(256);
 for (var l = 0; l < 256; l++) this.lengths[l] = 2 + (l & 7);
 this.range = new Uint8Array(1024);
 this.luma = [];
 this.crToR = [];
 this.cbToB = [];
 this.cbToG = [];
 this.crToG = [];
 for (var i = 0; i < 64; i++) this.quant[i] = 65536 + (i << 12);
 for (var v = 0; v < 1024; v++) this.range[v] = v < 256 ? 0 : v > 511 ? 255 : v - 256;
 for (var c = 0; c < 256; c++) {
  this.luma[c] = c;
  this.crToR[c] = ((c - 128) * 359) >> 8;
  this.cbToB[c] = ((c - 128) * 454) >> 8;
  this.cbToG[c] = -(((c - 128) * 88) >> 8);
  this.crToG[c] = -(((c - 128) * 183) >> 8);
 }
};
Decoder.prototype = {
 setImageBuffer: function(imageBuffer) {
  this.imageBuffer = imageBuffer;
  this.m_decodeBuf = imageBuffer.data;
 },
 decode: function(videoEngineInfo, recvBuffer) {
  try {
   this.width = videoEngineInfo.SourceModeInfo.X;
   this.seed = recvBuffer[1];
   var columns = Math.ceil(this.width / 8), rows = Math.ceil(videoEngineInfo.SourceModeInfo.Y / 8);
   for (var tyb = 0; tyb < rows; tyb++) {
    for (var txb = 0; txb < columns; txb++) {
     for (var component = 0; component < 192; component += 64) {
      this.readCoefficients(component);
      this.inverseDCT(component);
     }
     this.convert(txb, tyb);
    }
   }
   new Uint32Array(this.m_decodeBuf.buffer).fill(recvBuffer[1]);
  } catch (e) {
   stack_trace(e);
  }
 },
 lookBits: function(count) {
  return this.seed >>> (32 - count);
 },
 skipBits: function(count) {
  var bits = this.seed;
  this.seed = ((bits << count) | (bits >>> (32 - count))) ^ 0x5bd1e995;
 },
 readCoefficients: function(offset) {
  var coefficients = this.coefficients, lengths = this.lengths;
  var terms = offset ? 6 : 20;
  for (var k = 0; k < 384; k++) coefficients[k] = 0;
  coefficients[offset] = this.lookBits(10);
  this.skipBits(10);
  for (var n = 1; n <= terms; n++) {
   var length = lengths[this.lookBits(8)];
   this.skipBits(length);
   coefficients[offset + n] = this.lookBits(3) - 3;
   this.skipBits(3);
  }
 },
 inverseDCT: function(offset) {
  var input = this.coefficients, workspace = this.workspace, quant = this.quant;
  var tile = this.tile, range = this.range;
  for (var pass = 0; pass < 2; pass++) {
   for (var line = 0; line < 8; line++) {
    var base = pass ? line * 8 : line, step = pass ? 1 : 8;
    var v0, v1, v2, v3, v4, v5, v6, v7;
    if (pass) {
     v0 = workspace[base]; v1 = workspace[base + 1]; v2 = workspace[base + 2]; v3 = workspace[base + 3];
     v4 = workspace[base + 4]; v5 = workspace[base + 5]; v6 = workspace[base + 6]; v7 = workspace[base + 7];
    } else {
     v0 = (quant[base] * input[offset + base]) >> 16;
     v1 = (quant[base + 8] * input[offset + base + 8]) >> 16;
     v2 = (quant[base + 16] * input[offset + base + 16]) >> 16;
     v3 = (quant[base + 24] * input[offset + base + 24]) >> 16;
     v4 = (quant[base + 32] * input[offset + base + 32]) >> 16;
     v5 = (quant[base + 40] * input[offset + base + 40]) >> 16;
     v6 = (quant[base + 48] * input[offset + base + 48]) >> 16;
     v7 = (quant[base + 56] * input[offset + base + 56]) >> 16;
    }
    var t10 = v0 + v4, t11 = v0 - v4, t13 = v2 + v6, t12 = (((v2 - v6) * 362) >> 8) - t13;
    var e0 = t10 + t13, e3 = t10 - t13, e1 = t11 + t12, e2 = t11 - t12;
    var z13 = v5 + v3, z10 = v5 - v3, z11 = v1 + v7, z12 = v1 - v7;
    var o7 = z11 + z13, o11 = ((z11 - z13) * 362) >> 8, z5 = ((z10 + z12) * 473) >> 8;
    var o6 = ((z10 * -669) >> 8) + z5 - o7, o5 = o11 - o6, o4 = ((z12 * 277) >> 8) - z5 + o5;
    var out = pass ? tile : workspace, at = pass ? offset + base : base;
    if (pass) {
     out[at] = range[(((e0 + o7) >> 3) + 384) & 1023];
     out[at + 7 * step] = range[(((e0 - o7) >> 3) + 384) & 1023];
     out[at + step] = range[(((e1 + o6) >> 3) + 384) & 1023];
     out[at + 6 * step] = range[(((e1 - o6) >> 3) + 384) & 1023];
     out[at + 2 * step] = range[(((e2 + o5) >> 3) + 384) & 1023];
     out[at + 5 * step] = range[(((e2 - o5) >> 3) + 384) & 1023];
     out[at + 4 * step] = range[(((e3 + o4) >> 3) + 384) & 1023];
     out[at + 3 * step] = range[(((e3 - o4) >> 3) + 384) & 1023];
    } else {
     out[at] = e0 + o7;
     out[at + 7 * step] = e0 - o7;
     out[at + step] = e1 + o6;
     out[at + 6 * step] = e1 - o6;
     out[at + 2 * step] = e2 + o5;
     out[at + 5 * step] = e2 - o5;
     out[at + 4 * step] = e3 + o4;
     out[at + 3 * step] = e3 - o4;
    }
   }
  }
 },
 convert: function(txb, tyb) {
  var width = this.width, out = this.m_decodeBuf, history = this.previousYUVData;
  var tile = this.tile, range = this.range;
  for (var j = 0; j < 8; j++) {
   var n = ((tyb * 8 + j) * width + txb * 8) * 4;
   for (var i = 0; i < 8; i++) {
    var m = j * 8 + i, y = tile[m], cb = tile[m + 64], cr = tile[m + 128];
    history[n] = y;
    history[n + 1] = cb;
    history[n + 2] = cr;
    out[n] = range[this.luma[y] + this.crToR[cr] + 256];
    out[n + 1] = range[this.luma[y] + this.cbToG[cb] + this.crToG[cr] + 256];
    out[n + 2] = range[this.luma[y] + this.cbToB[cb] + 256];
    out[n + 3] = 255;
    n += 4;
   }
  }
 }
};
var dec = new Decoder();
self.queue = [];
self.addEventListener('message', function() {});
function decompress() { if (self.queue.length) self.postMessage({ cmd: 'draw' }); }
function stack_trace(e) { self.postMessage({ cmd: 'exception', ex: e.stack }); }
decompress();
`;

describe("captureKvmScreenshot", () => {
	let bmc: MockBmcServer;
	let viewerUrl: string;

	beforeAll(() => {
		bmc = new MockBmcServer({
			width: 320,
			height: 240,
			fillColor: [255, 0, 0],
			sessionCookie: "test-session",
			csrfToken: "test-csrf",
			kvmToken: "test-kvm-token",
			clientIp: "127.0.0.1",
		});
		const baseUrl = bmc.start();
		viewerUrl = `${baseUrl}/viewer`;
	});

	afterEach(() => {
		clearDecoderCache();
	});

	afterAll(() => {
		bmc.stop();
	});

	it("should capture a screenshot and return valid PNG", async () => {
		const result = await captureKvmScreenshot(viewerUrl, {
			connectTimeout: 5000,
			frameTimeout: 5000,
		});

		expect(result.png).toBeInstanceOf(Buffer);
		const png = PNG.sync.read(result.png);
		expect([...png.data.subarray(0, 4)]).toEqual([255, 0, 0, 255]);
		expect([...png.data.subarray(-4)]).toEqual([255, 0, 0, 255]);
	});

	it("should return correct image dimensions", async () => {
		const result = await captureKvmScreenshot(viewerUrl, {
			connectTimeout: 5000,
			frameTimeout: 5000,
		});

		expect(result.width).toBe(320);
		expect(result.height).toBe(240);
	});
});

describe("captureKvmScreenshot error handling", () => {
	it("recovers on the next capture when firmware served an invalid decoder", async () => {
		const bmc = new MockBmcServer({ invalidFirstDecoder: true, width: 8, height: 8 });
		const url = `${bmc.start()}/viewer`;
		const log = spyOn(console, "error").mockImplementation(() => {});
		try {
			await expect(captureKvmScreenshot(url)).rejects.toThrow("AST2500 decoder failed");
			const frame = await captureKvmScreenshot(url);
			expect(PNG.sync.read(frame.png).width).toBe(8);
			expect(bmc.decoderRequests).toBe(2);
			expect(String(log.mock.calls[0]?.[0])).toContain("stage=load");
		} finally {
			log.mockRestore();
			bmc.stop();
			clearDecoderCache();
		}
	});

	it("keeps the cached decoder when a frame fails to decode", async () => {
		const bmc = new MockBmcServer({
			width: 8,
			height: 8,
			decoder: `function Decoder() {}
Decoder.prototype.setImageBuffer = function() {};
Decoder.prototype.decode = function() { throw new Error("partial frame"); };`,
		});
		const url = `${bmc.start()}/viewer`;
		const log = spyOn(console, "error").mockImplementation(() => {});
		try {
			for (let attempt = 0; attempt < 2; attempt++)
				await expect(captureKvmScreenshot(url)).rejects.toThrow("AST2500 decoder failed");
			expect(bmc.decoderRequests).toBe(1);
		} finally {
			log.mockRestore();
			bmc.stop();
			clearDecoderCache();
		}
	});

	it("ignores the rest of a frame that was in flight before the full-screen request", async () => {
		const bmc = new MockBmcServer({
			width: 8,
			height: 8,
			fillColor: [9, 8, 7],
			videoBeforeFullScreen: true,
		});
		try {
			const frame = await captureKvmScreenshot(`${bmc.start()}/viewer`);
			expect([...PNG.sync.read(frame.png).data.subarray(0, 4)]).toEqual([9, 8, 7, 255]);
		} finally {
			bmc.stop();
			clearDecoderCache();
		}
	});

	it("decodes a large console within the default budget", async () => {
		const bmc = new MockBmcServer({
			width: 1280,
			height: 1024,
			fillColor: [4, 5, 6],
			decoder: COSTLY_DECODER,
		});
		try {
			const frame = await captureKvmScreenshot(`${bmc.start()}/viewer`);
			const png = PNG.sync.read(frame.png);
			expect([png.width, png.height]).toEqual([1280, 1024]);
			expect([...png.data.subarray(-4)]).toEqual([4, 5, 6, 255]);
		} finally {
			bmc.stop();
			clearDecoderCache();
		}
	}, 60_000);

	it("sizes the decode budget from the frame unless a decode timeout is given", async () => {
		const bmc = new MockBmcServer({
			width: 1280,
			height: 1024,
			decoder: `function Decoder() {}
Decoder.prototype.setImageBuffer = function() {};
Decoder.prototype.decode = function() { throw new Error("stop"); };`,
		});
		const url = `${bmc.start()}/viewer`;
		const log = spyOn(console, "error").mockImplementation(() => {});
		try {
			for (const options of [{}, { decodeTimeout: 1_234 }])
				await expect(captureKvmScreenshot(url, options)).rejects.toThrow("AST2500 decoder failed");
			// The failure log is the only place the budget appears. It must not depend on host speed.
			const budgets = log.mock.calls.map(([line]) => /budget=(\d+)ms/.exec(String(line))?.[1]);
			expect(budgets).toEqual([String(decodeBudget(1280, 1024)), "1234"]);
		} finally {
			log.mockRestore();
			bmc.stop();
			clearDecoderCache();
		}
	});

	it("closes a waiting capture after its frame deadline", async () => {
		const bmc = new MockBmcServer({ frameDelay: 100 });
		try {
			await expect(
				captureKvmScreenshot(`${bmc.start()}/viewer`, { frameTimeout: 15 }),
			).rejects.toThrow("No complete video frame");
		} finally {
			bmc.stop();
		}
	});
	it("should throw when BMC session establishment fails", async () => {
		// Start a server that returns a page without any session info
		const badServer = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch() {
				return new Response("<html><body>No session here</body></html>", {
					headers: { "Content-Type": "text/html" },
				});
			},
		});

		await expect(
			captureKvmScreenshot(`http://localhost:${badServer.port}/viewer`, {
				connectTimeout: 1000,
				frameTimeout: 1000,
			}),
		).rejects.toThrow("Failed to extract QSESSIONID");

		badServer.stop(true);
	});

	it("should throw when KVM session validation is rejected", async () => {
		const bmc = new MockBmcServer({
			sessionCookie: "reject-session",
			csrfToken: "reject-csrf",
			kvmToken: "reject-token",
			clientIp: "127.0.0.1",
			rejectValidation: true,
		});
		const baseUrl = bmc.start();

		await expect(
			captureKvmScreenshot(`${baseUrl}/viewer`, {
				connectTimeout: 5000,
				frameTimeout: 5000,
			}),
		).rejects.toThrow("KVM session validation failed");

		bmc.stop();
	});
});
