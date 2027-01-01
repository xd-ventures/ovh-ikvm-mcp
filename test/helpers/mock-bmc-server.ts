// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

/**
 * Mock ASRockRack/AMI BMC server for testing.
 *
 * Simulates:
 * 1. HTTP redirect page with QSESSIONID cookie and garc CSRF token
 * 2. /viewer.html endpoint (session activation)
 * 3. /api/kvm/token endpoint (returns KVM auth token)
 * 4. /libs/kvm/ast/decode_worker.js endpoint (AST2500 decoder JS)
 * 5. WebSocket at /kvm with IVTP protocol handshake and AST2500 video frame delivery
 */

import type { Server as BunServerType, ServerWebSocket } from "bun";

type BunServer = BunServerType<undefined>;

/** IVTP constants matching the real AMI firmware. */
const IVTP = {
	HDR_SIZE: 8,
	VIDEO_PACKET_SIZE: 373,
	CMD_RESUME_REDIRECTION: 0x06,
	CMD_GET_FULL_SCREEN: 0x0b,
	CMD_VALIDATE_VIDEO_SESSION: 0x12,
	CMD_VALIDATED_VIDEO_SESSION: 0x13,
	CMD_CONNECTION_ALLOWED: 0x17,
	CMD_VIDEO_PACKETS: 0x19,
	CMD_POWER_STATUS: 0x22,
	CMD_CONNECTION_COMPLETE_PKT: 0x3a,
} as const;

export interface MockBmcServerOptions {
	port?: number;
	/** Session cookie value to set */
	sessionCookie?: string;
	/** CSRF token to embed in page */
	csrfToken?: string;
	/** KVM token returned by /api/kvm/token */
	kvmToken?: string;
	/** Client IP returned by /api/kvm/token */
	clientIp?: string;
	/** Test image dimensions */
	width?: number;
	height?: number;
	/** Fill color [R, G, B] for the test image */
	fillColor?: [number, number, number];
	/** Delay before sending video frame (ms) */
	frameDelay?: number;
	/** If true, embed cookie in JS instead of Set-Cookie header */
	cookieInJs?: boolean;
	/** If true, reject KVM session validation */
	rejectValidation?: boolean;
	/** Simulate a transient firmware login page returned with HTTP 200. */
	invalidFirstDecoder?: boolean;
	/** Serve this decoder source instead of the default fixture. */
	decoder?: string;
	/**
	 * Resume video right after validation, so a frame is in flight when the BMC answers the power
	 * status request. Its first fragment precedes the reply and the rest follows it.
	 */
	videoBeforeFullScreen?: boolean;
}

export class MockBmcServer {
	private server: BunServer | null = null;
	/** Number of decoder downloads served with status 200. */
	decoderRequests = 0;
	private readonly options: MockBmcServerOptions;
	readonly width: number;
	readonly height: number;

	constructor(options: MockBmcServerOptions = {}) {
		this.options = options;
		this.width = options.width ?? 320;
		this.height = options.height ?? 240;
	}

	start(): string {
		const self = this;

		this.server = Bun.serve({
			hostname: "127.0.0.1",
			port: this.options.port ?? 0,
			fetch(req, server) {
				return self.handleRequest(req, server);
			},
			websocket: {
				message(ws: ServerWebSocket, message: string | Buffer) {
					self.handleWsMessage(ws, message);
				},
				open(ws: ServerWebSocket) {
					self.handleWsOpen(ws);
				},
			},
		});

		return `http://localhost:${this.server.port}`;
	}

	stop(): void {
		if (this.server) {
			this.server.stop(true);
			this.server = null;
		}
	}

	get port(): number {
		return this.server?.port ?? 0;
	}

	get baseUrl(): string {
		return `http://localhost:${this.port}`;
	}

	private handleRequest(req: Request, server: BunServerType<undefined>): Response | undefined {
		const url = new URL(req.url);

		if (url.pathname === "/kvm") {
			if (
				req.headers.get("cookie") !==
					`QSESSIONID=${this.options.sessionCookie ?? "test-session-id-12345"}` ||
				req.headers.get("origin") !== url.origin
			)
				return new Response(null, { status: 403 });
			if (server.upgrade(req)) return undefined;
			return new Response("WebSocket upgrade failed", { status: 400 });
		}

		if (url.pathname === "/viewer" || url.pathname === "/") {
			return this.serveRedirectPage();
		}

		if (url.pathname === "/viewer.html") {
			return new Response("<html><body>KVM Viewer</body></html>", {
				headers: { "Content-Type": "text/html" },
			});
		}

		if (url.pathname === "/api/kvm/token") {
			return this.serveKvmToken(req);
		}

		if (url.pathname === "/libs/kvm/ast/decode_worker.js") {
			return this.serveDecoderJs(req);
		}

		return new Response("Not Found", { status: 404 });
	}

	private serveRedirectPage(): Response {
		const cookie = this.options.sessionCookie ?? "test-session-id-12345";
		const csrf = this.options.csrfToken ?? "test-csrf-token-abc";
		const cookieInJs = this.options.cookieInJs ?? false;

		const html = `<!DOCTYPE html>
<html>
<head><title>Redirect</title></head>
<body>
<script>
${cookieInJs ? `document.cookie = "QSESSIONID=${cookie}";` : "// QSESSIONID set via header"}
var garc_token = ["garc", "${csrf}"];
window.location.href = "/viewer.html";
</script>
</body>
</html>`;

		const headers: Record<string, string> = { "Content-Type": "text/html" };
		if (!cookieInJs) {
			headers["Set-Cookie"] = `QSESSIONID=${cookie}; Path=/; HttpOnly`;
		}
		return new Response(html, { headers });
	}

	private serveKvmToken(req: Request): Response {
		const cookieHeader = req.headers.get("cookie") ?? "";
		const expectedCookie = this.options.sessionCookie ?? "test-session-id-12345";
		if (!cookieHeader.includes(`QSESSIONID=${expectedCookie}`)) {
			return new Response("Unauthorized", { status: 401 });
		}
		return Response.json({
			client_ip: this.options.clientIp ?? "127.0.0.1",
			token: this.options.kvmToken ?? "mock-kvm-token-xyz",
			session: "mock-session-id",
		});
	}

	private serveDecoderJs(req: Request): Response {
		const cookieHeader = req.headers.get("cookie") ?? "";
		const expectedCookie = this.options.sessionCookie ?? "test-session-id-12345";
		if (!cookieHeader.includes(`QSESSIONID=${expectedCookie}`)) {
			return new Response("Unauthorized", { status: 401 });
		}
		this.decoderRequests++;
		if (this.options.invalidFirstDecoder && this.decoderRequests === 1) {
			return new Response("<html>Session expired</html>");
		}
		return new Response(this.options.decoder ?? MOCK_DECODER_JS, {
			headers: { "Content-Type": "application/javascript" },
		});
	}

	private handleWsOpen(ws: ServerWebSocket): void {
		const buf = new ArrayBuffer(IVTP.HDR_SIZE);
		const view = new DataView(buf);
		view.setUint16(0, IVTP.CMD_CONNECTION_ALLOWED, true);
		view.setUint32(2, 0, true);
		view.setUint16(6, 0, true);
		ws.send(buf);
	}

	private handleWsMessage(ws: ServerWebSocket, message: string | Buffer): void {
		const data = message instanceof Buffer ? message : Buffer.from(message);
		let offset = 0;

		while (offset + IVTP.HDR_SIZE <= data.length) {
			const view = new DataView(data.buffer, data.byteOffset + offset, IVTP.HDR_SIZE);
			const type = view.getUint16(0, true);
			const pktsize = view.getUint32(2, true);
			offset += IVTP.HDR_SIZE + pktsize;

			switch (type) {
				case IVTP.CMD_CONNECTION_COMPLETE_PKT:
					break;
				case IVTP.CMD_VALIDATE_VIDEO_SESSION: {
					const token = Buffer.from(data.subarray(offset - pktsize + 1, offset - pktsize + 130))
						.toString()
						.split("\0")[0];
					this.sendValidationResponse(
						ws,
						token === (this.options.kvmToken ?? "mock-kvm-token-xyz"),
					);
					break;
				}
				case IVTP.CMD_RESUME_REDIRECTION:
					break;
				case IVTP.CMD_POWER_STATUS:
					this.sendPowerStatus(ws);
					break;
				case IVTP.CMD_GET_FULL_SCREEN:
					this.sendVideoFrame(ws);
					break;
				default:
					break;
			}
		}
	}

	private sendValidationResponse(ws: ServerWebSocket, valid: boolean): void {
		const reject = !valid || this.options.rejectValidation;
		const buf = new ArrayBuffer(IVTP.HDR_SIZE + 2);
		const view = new DataView(buf);
		view.setUint16(0, IVTP.CMD_VALIDATED_VIDEO_SESSION, true);
		view.setUint32(2, 2, true);
		view.setUint16(6, 0, true);
		view.setUint8(8, reject ? 0 : 1);
		view.setUint8(9, 0);
		ws.send(buf);
		if (!reject && this.options.videoBeforeFullScreen)
			ws.send(this.videoMessage(this.buildAst2500VideoPacket([1, 2, 3], 84).subarray(0, 92)));
	}

	private sendPowerStatus(ws: ServerWebSocket): void {
		const buf = new ArrayBuffer(IVTP.HDR_SIZE);
		const view = new DataView(buf);
		view.setUint16(0, IVTP.CMD_POWER_STATUS, true);
		view.setUint32(2, 0, true);
		view.setUint16(6, 1, true);
		ws.send(buf);
		if (this.options.videoBeforeFullScreen) {
			const rest = this.buildAst2500VideoPacket([1, 2, 3], 84).subarray(90);
			rest.set([1, 0]);
			ws.send(this.videoMessage(rest));
		}
	}

	private sendVideoFrame(ws: ServerWebSocket): void {
		const delay = this.options.frameDelay ?? 10;

		setTimeout(() => {
			ws.send(this.videoMessage(this.buildAst2500VideoPacket()));
		}, delay);
	}

	/** Wrap a video fragment in a CMD_VIDEO_PACKETS IVTP message. */
	private videoMessage(videoPacket: Uint8Array): ArrayBuffer {
		const buf = new ArrayBuffer(IVTP.HDR_SIZE + videoPacket.length);
		const view = new DataView(buf);
		view.setUint16(0, IVTP.CMD_VIDEO_PACKETS, true);
		view.setUint32(2, videoPacket.length, true);
		view.setUint16(6, 0, true);
		new Uint8Array(buf, IVTP.HDR_SIZE).set(videoPacket);
		return buf;
	}

	/**
	 * Build a minimal AST2500-format video packet:
	 * fragment(2) + header(86) + compressed_data(8 or more)
	 *
	 * Test payload contains an end marker followed by the expected RGBA color.
	 */
	private buildAst2500VideoPacket(
		color = this.options.fillColor ?? [16, 32, 64],
		compressedSize = 8, // 2 x Int32 minimum for bit reader init
	): Uint8Array {
		const { width, height } = this;
		const HEADER_LEN = 86;
		const FRAG_SIZE = 2;
		const totalSize = FRAG_SIZE + HEADER_LEN + compressedSize;

		const packet = new Uint8Array(totalSize);
		const dv = new DataView(packet.buffer);

		// Fragment number (2 bytes)
		dv.setUint16(0, 0, true);

		// AST2500 video engine header (86 bytes at offset 2)
		const hdrOff = FRAG_SIZE;
		dv.setUint16(hdrOff + 0, 1, true); // iEngineVersion
		dv.setUint16(hdrOff + 2, HEADER_LEN, true); // wHeaderLen
		dv.setUint16(hdrOff + 4, width, true); // SourceModeInfo.X
		dv.setUint16(hdrOff + 6, height, true); // SourceModeInfo.Y
		// SourceModeInfo.ColorDepth, RefreshRate, ModeIndex: zeros
		dv.setUint16(hdrOff + 13, width, true); // DestinationModeInfo.X
		dv.setUint16(hdrOff + 15, height, true); // DestinationModeInfo.Y
		// Other DestinationModeInfo fields: zeros
		dv.setUint8(hdrOff + 42, 3); // CompressionMode
		dv.setUint8(hdrOff + 43, 16); // JPEGScaleFactor
		dv.setUint8(hdrOff + 44, 4); // JPEGTableSelector
		dv.setUint8(hdrOff + 45, 0); // JPEGYUVTableMapping
		dv.setUint8(hdrOff + 47, 7); // AdvanceTableSelector
		const numMB = Math.ceil(width / 8) * Math.ceil(height / 8);
		dv.setUint32(hdrOff + 49, numMB, true); // NumberOfMB
		dv.setUint8(hdrOff + 53, 0); // RC4Enable
		dv.setUint8(hdrOff + 55, 0); // Mode420 (YUV444)
		dv.setUint32(hdrOff + 69, compressedSize, true); // CompressData.CompressSize

		const dataOff = FRAG_SIZE + HEADER_LEN;
		dv.setUint32(dataOff, 0x90000000, true);
		packet.set([...color, 255], dataOff + 4);
		return packet;
	}
}

/**
 * Minimal mock decoder JS that mimics the AMI AST2500 decoder interface.
 *
 * Uses `delete` on a variable to test non-strict mode compatibility
 * (the real decoder does this). The fixture reads color from the received frame.
 * Like the firmware file, it allocates the YUV history, reports errors through
 * postMessage and ends with the scaffolding of a Web Worker.
 */
const MOCK_DECODER_JS = `
var temp = 1;
delete temp;

var Decoder = function() {
	this.imageBuffer = null;
	this.m_decodeBuf = null;
	this.previousYUVData = new Int32Array(4 * 1600 * 1200);
};

Decoder.prototype.setImageBuffer = function(imageBuffer) {
	this.imageBuffer = imageBuffer;
	this.m_decodeBuf = imageBuffer.data;
};

Decoder.prototype.decode = function(header, buffer) {
	try {
		if (header.SourceModeInfo.X !== this.imageBuffer.width || header.CompressData.CompressSize !== 8 ||
		    (buffer[0] >>> 0) !== 0x90000000) throw Error("Invalid test frame");
		new Uint32Array(this.m_decodeBuf.buffer).fill(buffer[1]);
	} catch (e) {
		stack_trace(e);
	}
};

var dec = new Decoder();
self.queue = [];
self.debug = "";
self.decodeTimer = null;
self.addEventListener('message', function(e) {
	self.queue.push({ buffer: e.data.buffer, header: e.data.header });
	if (self.decodeTimer != null) clearTimeout(self.decodeTimer);
	decompress();
});

function decompress() {
	if (self.queue.length) {
		var data = self.queue.shift();
		dec.decode(data.header, data.buffer);
		self.postMessage({ cmd: 'draw', ibuf: dec.imageBuffer });
		self.decodeTimer = setTimeout(decompress, 1);
	}
}

function stack_trace(e) {
	self.postMessage({ cmd: 'exception', ex: e.stack });
}

decompress();
`;
