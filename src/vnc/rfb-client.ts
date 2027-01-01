// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

/**
 * Minimal RFB (VNC) protocol client for screenshot capture.
 * Connects via WebSocket, performs handshake, and captures framebuffer.
 */

import { createCipheriv } from "node:crypto";
import { checkDimensions, MAX_PIXELS } from "../console/types.js";
import { ConsoleError } from "../shared/errors.js";
import { decodeCopyRect, decodeRaw } from "./encodings.js";
import {
	ClientMessageType,
	EncodingType,
	type Framebuffer,
	PIXEL_FORMAT_RGBA,
	type PixelFormat,
	type RfbClientOptions,
	type RfbVersion,
	SecurityType,
	type ServerInit,
	ServerMessageType,
} from "./types.js";

const MAX_BUFFER_BYTES = MAX_PIXELS * 4 + 65536;
const DEFAULT_CONNECT_TIMEOUT = 10_000;
const DEFAULT_READ_TIMEOUT = 15_000;
// Reads drain messages as they arrive, so this only limits messages nobody is reading yet.
const MAX_PENDING_MESSAGES = 4096;

export class RfbClient {
	private ws: WebSocket | null = null;
	private serverInit: ServerInit | null = null;
	private framebuffer: Uint8Array | null = null;
	private readonly wsUrl: string;
	private readonly options: RfbClientOptions;

	private readonly chunks: Uint8Array[] = [];
	private buffered = 0;
	private wake?: () => void;
	private failure?: Error;

	constructor(wsUrl: string, options: RfbClientOptions = {}) {
		this.wsUrl = wsUrl;
		this.options = options;
	}

	async connect(): Promise<ServerInit> {
		const { signal } = this.options;
		signal?.throwIfAborted();
		const url = URL.parse(this.wsUrl);
		const local =
			url?.protocol === "ws:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
		if (!url || url.username || url.password || (!local && url.protocol !== "wss:"))
			throw new ConsoleError("Invalid VNC WebSocket URL");
		if (this.ws) throw new ConsoleError("VNC client already connected");
		this.failure = undefined;
		const ws = new WebSocket(url, ["binary"]);
		this.ws = ws;
		ws.binaryType = "arraybuffer";
		signal?.addEventListener("abort", this.abort, { once: true });
		ws.onerror = () => this.fail(new ConsoleError("VNC WebSocket error"));
		ws.onclose = () => this.fail(new ConsoleError("VNC WebSocket closed"));
		ws.onmessage = ({ data }) => {
			if (
				!(data instanceof ArrayBuffer) ||
				this.buffered + data.byteLength > MAX_BUFFER_BYTES ||
				this.chunks.length >= MAX_PENDING_MESSAGES
			) {
				this.fail(new ConsoleError("Invalid VNC message or buffer limit exceeded"));
				return;
			}
			if (!data.byteLength) return;
			this.chunks.push(new Uint8Array(data));
			this.buffered += data.byteLength;
			this.wake?.();
		};
		try {
			// RFB is server-first. The connection deadline includes the banner.
			return await this.handshake();
		} catch (error) {
			this.disconnect();
			throw error;
		}
	}

	/** Request and receive a full framebuffer update. */
	async capture(): Promise<Framebuffer> {
		if (!this.serverInit) {
			throw new ConsoleError("Not connected — call connect() first");
		}

		this.sendSetPixelFormat(PIXEL_FORMAT_RGBA);
		this.sendSetEncodings([EncodingType.Raw, EncodingType.CopyRect]);
		this.sendFramebufferUpdateRequest(false, 0, 0, this.serverInit.width, this.serverInit.height);

		await this.receiveFramebufferUpdate();

		if (!this.framebuffer) {
			throw new ConsoleError("Framebuffer not initialized");
		}

		return {
			width: this.serverInit.width,
			height: this.serverInit.height,
			pixels: this.framebuffer,
		};
	}

	private readonly abort = (): void => this.fail(new ConsoleError("VNC capture aborted"));

	private fail(error: Error): void {
		this.failure ??= error;
		this.disconnect();
	}

	disconnect(): void {
		this.options.signal?.removeEventListener("abort", this.abort);
		if (this.ws) {
			this.ws.onclose = null;
			this.ws.onmessage = null;
			this.ws.onerror = null;
			this.ws.close();
			this.ws = null;
		}
		this.chunks.length = 0;
		this.buffered = 0;
		this.serverInit = null;
		this.framebuffer = null;
		this.wake?.();
	}

	/**
	 * One pending reader. It copies each message as it arrives, so a large Raw rectangle does not
	 * keep thousands of messages queued. Each wait clears its own timer, including on disconnect.
	 */
	private async readBytes(
		n: number,
		timeout = this.options.readTimeout ?? DEFAULT_READ_TIMEOUT,
	): Promise<Uint8Array> {
		if (n > MAX_BUFFER_BYTES) throw new ConsoleError("Invalid VNC read size");
		const deadline = performance.now() + timeout;
		const bytes = new Uint8Array(n);
		let offset = this.take(bytes, 0);
		while (offset < n) {
			if (!this.ws) throw this.failure ?? new ConsoleError("VNC client disconnected");
			const remaining = deadline - performance.now();
			if (remaining <= 0) throw new ConsoleError("VNC read timeout");
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, remaining);
				this.wake = () => {
					clearTimeout(timer);
					resolve();
				};
			});
			this.wake = undefined;
			offset = this.take(bytes, offset);
		}
		return bytes;
	}

	/** Move queued bytes into a read and return the new offset. */
	private take(bytes: Uint8Array, offset: number): number {
		while (offset < bytes.length && this.chunks.length) {
			const chunk = this.chunks[0];
			const count = Math.min(chunk.length, bytes.length - offset);
			bytes.set(chunk.subarray(0, count), offset);
			if (count === chunk.length) this.chunks.shift();
			else this.chunks[0] = chunk.subarray(count);
			this.buffered -= count;
			offset += count;
		}
		return offset;
	}

	private send(data: Uint8Array): void {
		if (!this.ws) throw new ConsoleError("VNC client disconnected");
		this.ws.send(data);
	}

	private async handshake(): Promise<ServerInit> {
		const banner = await this.readBytes(12, this.options.connectTimeout ?? DEFAULT_CONNECT_TIMEOUT);
		const version = negotiateVersion(new TextDecoder().decode(banner));
		this.send(new TextEncoder().encode(`RFB 003.00${version.slice(2)}\n`));
		await this.negotiateSecurity(version);
		this.send(new Uint8Array([1])); // shared ClientInit
		const init = await this.readServerInit();
		this.serverInit = init;
		this.framebuffer = new Uint8Array(init.width * init.height * 4);
		return init;
	}

	/** RFC 6143, Appendix A. Only 3.8 sends SecurityResult for None. */
	private async negotiateSecurity(version: RfbVersion): Promise<void> {
		const legacy = version === "3.3";
		const { password } = this.options;
		const required = password !== undefined ? SecurityType.VncAuth : SecurityType.None;
		let types: number[];
		if (legacy) types = [new DataView((await this.readBytes(4)).buffer).getUint32(0)];
		else {
			const [count] = await this.readBytes(1);
			types = Array.from(await this.readBytes(count));
		}
		if (!types.includes(required)) {
			if (password === undefined && types.includes(SecurityType.VncAuth))
				throw new ConsoleError("Server requires VNC authentication but no password provided");
			throw new ConsoleError("Requested VNC authentication is unavailable");
		}
		if (!legacy) this.send(new Uint8Array([required]));
		if (password !== undefined) {
			this.send(desEncryptChallenge(await this.readBytes(16), password));
		} else if (version !== "3.8") return;

		const result = new DataView((await this.readBytes(4)).buffer).getUint32(0);
		if (result !== 0) throw new ConsoleError("Authentication failed");
	}

	private async readServerInit(): Promise<ServerInit> {
		// width(2) + height(2) + pixel-format(16) + name-length(4)
		const header = await this.readBytes(24);
		const view = new DataView(header.buffer, header.byteOffset, header.byteLength);

		const width = view.getUint16(0);
		const height = view.getUint16(2);
		checkDimensions(width, height);

		const pixelFormat: PixelFormat = {
			bitsPerPixel: header[4],
			depth: header[5],
			bigEndian: header[6] !== 0,
			trueColor: header[7] !== 0,
			redMax: view.getUint16(8),
			greenMax: view.getUint16(10),
			blueMax: view.getUint16(12),
			redShift: header[14],
			greenShift: header[15],
			blueShift: header[16],
		};

		const nameLen = view.getUint32(20);
		if (nameLen > 65536) throw new ConsoleError("VNC server name too long");
		const nameBuf = await this.readBytes(nameLen);
		const name = new TextDecoder().decode(nameBuf);

		return { width, height, pixelFormat, name };
	}

	// --- Client messages ---

	private sendSetPixelFormat(pf: PixelFormat): void {
		const buf = new Uint8Array(20);
		const view = new DataView(buf.buffer);

		buf[0] = ClientMessageType.SetPixelFormat;
		// bytes 1-3: padding
		buf[4] = pf.bitsPerPixel;
		buf[5] = pf.depth;
		buf[6] = pf.bigEndian ? 1 : 0;
		buf[7] = pf.trueColor ? 1 : 0;
		view.setUint16(8, pf.redMax);
		view.setUint16(10, pf.greenMax);
		view.setUint16(12, pf.blueMax);
		buf[14] = pf.redShift;
		buf[15] = pf.greenShift;
		buf[16] = pf.blueShift;
		// bytes 17-19: padding

		this.send(buf);
	}

	private sendSetEncodings(encodings: number[]): void {
		const buf = new Uint8Array(4 + encodings.length * 4);
		const view = new DataView(buf.buffer);

		buf[0] = ClientMessageType.SetEncodings;
		// byte 1: padding
		view.setUint16(2, encodings.length);
		for (let i = 0; i < encodings.length; i++) {
			view.setInt32(4 + i * 4, encodings[i]);
		}

		this.send(buf);
	}

	private sendFramebufferUpdateRequest(
		incremental: boolean,
		x: number,
		y: number,
		width: number,
		height: number,
	): void {
		const buf = new Uint8Array(10);
		const view = new DataView(buf.buffer);

		buf[0] = ClientMessageType.FramebufferUpdateRequest;
		buf[1] = incremental ? 1 : 0;
		view.setUint16(2, x);
		view.setUint16(4, y);
		view.setUint16(6, width);
		view.setUint16(8, height);

		this.send(buf);
	}

	// --- Receive framebuffer update ---

	private async receiveFramebufferUpdate(): Promise<void> {
		const timeout = this.options.readTimeout ?? DEFAULT_READ_TIMEOUT;
		const deadline = performance.now() + timeout;

		// Wait for a FramebufferUpdate message
		while (true) {
			if (performance.now() > deadline) {
				throw new ConsoleError("Timeout waiting for framebuffer update");
			}

			const msgType = await this.readBytes(1);

			if (msgType[0] === ServerMessageType.FramebufferUpdate) {
				// padding(1) + numRects(2)
				const header = await this.readBytes(3);
				const numRects = new DataView(
					header.buffer,
					header.byteOffset,
					header.byteLength,
				).getUint16(1);

				for (let i = 0; i < numRects; i++) {
					if (performance.now() > deadline) throw new ConsoleError("VNC update timed out");
					await this.receiveRect();
				}
				return;
			}

			if (msgType[0] === ServerMessageType.SetColourMapEntries) {
				await this.skipSetColourMap();
			} else if (msgType[0] === ServerMessageType.Bell) {
				// No data to read
			} else if (msgType[0] === ServerMessageType.ServerCutText) {
				await this.skipServerCutText();
			} else {
				throw new ConsoleError(`Unexpected server message type: ${msgType[0]}`);
			}
		}
	}

	private async receiveRect(): Promise<void> {
		if (!this.serverInit || !this.framebuffer) {
			throw new ConsoleError("Not initialized");
		}

		// x(2) + y(2) + width(2) + height(2) + encoding(4) = 12 bytes
		const header = await this.readBytes(12);
		const view = new DataView(header.buffer, header.byteOffset, header.byteLength);

		const x = view.getUint16(0);
		const y = view.getUint16(2);
		const width = view.getUint16(4);
		const height = view.getUint16(6);
		const encoding = view.getInt32(8);
		if (
			!width ||
			!height ||
			x + width > this.serverInit.width ||
			y + height > this.serverInit.height
		)
			throw new ConsoleError("Invalid VNC rectangle");

		if (encoding === EncodingType.Raw) {
			const bytesPerPixel = 4; // We requested RGBA (32bpp)
			const dataLen = width * height * bytesPerPixel;
			const data = await this.readBytes(dataLen);

			const rect = { x, y, width, height, encoding, data };
			const rgba = decodeRaw(rect, PIXEL_FORMAT_RGBA);

			// Blit into framebuffer
			for (let row = 0; row < height; row++) {
				const srcOffset = row * width * 4;
				const dstOffset = ((y + row) * this.serverInit.width + x) * 4;
				this.framebuffer.set(rgba.subarray(srcOffset, srcOffset + width * 4), dstOffset);
			}
		} else if (encoding === EncodingType.CopyRect) {
			const data = await this.readBytes(4);
			decodeCopyRect(
				{ x, y, width, height, encoding, data },
				this.framebuffer,
				this.serverInit.width,
			);
		} else {
			throw new ConsoleError(`Unsupported encoding: ${encoding}`);
		}
	}

	private async skipSetColourMap(): Promise<void> {
		// padding(1) + firstColour(2) + numColours(2)
		const header = await this.readBytes(5);
		const numColours = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint16(
			3,
		);
		// Each colour: r(2) + g(2) + b(2) = 6 bytes
		await this.readBytes(numColours * 6);
	}

	private async skipServerCutText(): Promise<void> {
		// padding(3) + length(4)
		const header = await this.readBytes(7);
		const len = new DataView(header.buffer, header.byteOffset, header.byteLength).getUint32(3);
		await this.readBytes(len);
	}
}

/**
 * RFC 6143, section 7.1.1. Reply with the highest of 3.3, 3.7 and 3.8 the server supports. Servers
 * report other versions, such as 3.889 for Apple Remote Desktop and 3.6 for UltraVNC.
 */
function negotiateVersion(banner: string): RfbVersion {
	const match = /^RFB (\d{3})\.(\d{3})\n$/.exec(banner);
	if (!match) throw new ConsoleError("Unsupported RFB version");
	const major = Number(match[1]);
	const minor = Number(match[2]);
	if (major > 3 || (major === 3 && minor >= 8)) return "3.8";
	if (major === 3 && minor === 7) return "3.7";
	if (major === 3 && minor >= 3) return "3.3";
	throw new ConsoleError("Unsupported RFB version");
}

// The legacy protocol reverses key bits within each password byte.
function desEncryptChallenge(challenge: Uint8Array, password: string): Buffer {
	const key = Buffer.alloc(8);
	for (let i = 0; i < key.length && i < password.length; i++) {
		const byte = password.charCodeAt(i);
		for (let bit = 0; bit < 8; bit++) key[i] = (key[i] << 1) | ((byte >> bit) & 1);
	}
	const cipher = createCipheriv("des-ecb", key, null);
	cipher.setAutoPadding(false);
	return Buffer.concat([cipher.update(challenge), cipher.final()]);
}
