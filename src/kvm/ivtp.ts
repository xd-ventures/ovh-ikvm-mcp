// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { validDimensions } from "../console/types.js";
import { ConsoleError } from "../shared/errors.js";
import type { BmcSession } from "./types.js";

export const Command = {
	RESUME: 0x06,
	FULL_SCREEN: 0x0b,
	VALIDATE: 0x12,
	VALIDATED: 0x13,
	ALLOWED: 0x17,
	VIDEO: 0x19,
	POWER: 0x22,
	COMPLETE: 0x3a,
} as const;

const HEADER_BYTES = 8;
const MAX_FRAME_BYTES = 16 * 1024 * 1024;
// Two-byte fragment index, up to a uint16's worth of AST header, then compressed data.
const MAX_PACKET_BYTES = 2 + 0xffff + MAX_FRAME_BYTES;

export function header(type: number, length = 0, status = 0): Buffer {
	const bytes = Buffer.alloc(HEADER_BYTES);
	bytes.writeUInt16LE(type);
	bytes.writeUInt32LE(length, 2);
	bytes.writeUInt16LE(status, 6);
	return bytes;
}

export function authPacket(session: BmcSession): Buffer {
	// Firmware expects three consecutive packets and zero-padded C strings.
	const auth = Buffer.alloc(373);
	auth.write(session.kvmToken, 1, 128);
	auth.write(session.clientIp, 130, 64);
	auth.write("domain/username", 195, 128);
	auth.write("00-00-00-00-00-00", 324, 48);
	return Buffer.concat([
		header(Command.COMPLETE, 0, 1),
		header(Command.VALIDATE, auth.length, 1),
		auth,
		header(Command.RESUME),
	]);
}

interface Packet {
	readonly type: number;
	readonly payload: Buffer;
}

/** WebSocket messages can contain parts of a packet or several packets at once. */
export class PacketReader {
	private readonly header = Buffer.alloc(HEADER_BYTES);
	private payload = Buffer.alloc(0);
	private received = 0;

	*push(chunk: Buffer): Generator<Packet> {
		let offset = 0;
		while (offset < chunk.length) {
			if (this.received < HEADER_BYTES) {
				const count = chunk.copy(this.header, this.received, offset);
				offset += count;
				this.received += count;
				if (this.received < HEADER_BYTES) return;
				const length = this.header.readUInt32LE(2);
				if (length > MAX_PACKET_BYTES) throw new ConsoleError("Invalid IVTP packet size");
				this.payload = Buffer.alloc(length);
			}
			const count = chunk.copy(this.payload, this.received - HEADER_BYTES, offset);
			this.received += count;
			offset += count;
			if (this.received === HEADER_BYTES + this.payload.length) {
				this.received = 0;
				yield { type: this.header.readUInt16LE(), payload: this.payload };
			}
		}
	}
}

export interface VideoFrame {
	readonly width: number;
	readonly height: number;
	readonly headerBytes: Buffer;
	readonly compressed: ArrayBuffer;
}

/**
 * Each fragment starts with a 2-byte index. Only the first has an AST header. The BMC may already
 * be streaming when the client asks for a full screen, so fragments before a valid header are
 * skipped, such as the rest of a frame that was in flight.
 */
export class FrameReader {
	private frame?: VideoFrame;
	private received = 0;

	push(payload: Buffer): VideoFrame | undefined {
		const fragment = payload.subarray(2);
		let data = fragment;
		if (!this.frame) {
			this.frame = frameStart(fragment);
			if (!this.frame) return undefined;
			data = fragment.subarray(this.frame.headerBytes.length);
		}
		const target = new Uint8Array(this.frame.compressed);
		const bytes = data.subarray(0, target.length - this.received);
		target.set(bytes, this.received);
		this.received += bytes.length;
		if (this.received === target.length) return this.frame;
	}
}

/** Validate every declared size before allocating the frame. */
function frameStart(fragment: Buffer): VideoFrame | undefined {
	// CompressSize at offset 69 is the last field used by this decoder.
	if (fragment.length < 73) return undefined;
	const length = fragment.readUInt16LE(2);
	const width = fragment.readUInt16LE(4);
	const height = fragment.readUInt16LE(6);
	const size = fragment.readUInt32LE(69);
	if (length < 73 || length > fragment.length || !validDimensions(width, height)) return undefined;
	if (!size || size > MAX_FRAME_BYTES) return undefined;
	return {
		width,
		height,
		headerBytes: Buffer.from(fragment.subarray(0, length)),
		compressed: new ArrayBuffer(size),
	};
}

export function videoInfo(frame: VideoFrame): object {
	const { headerBytes } = frame;
	// Parse video engine info from header
	const hdr = new DataView(headerBytes.buffer, headerBytes.byteOffset, headerBytes.length);
	// Header field offsets (86-byte AST2500 video engine header):
	//  0: iEngineVersion(2)  2: wHeaderLen(2)  4: Source.X(2)  6: Source.Y(2)
	//  8: Source.ColorDepth(2)  10: Source.RefreshRate(2)  12: Source.ModeIndex(1)
	// 13: Dest.X(2)  15: Dest.Y(2)  17: Dest.ColorDepth(2)  19: Dest.RefreshRate(2)
	// 21: Dest.ModeIndex(1)  22: StartCode(4)  26: FrameNumber(4)  30: HSize(2)
	// 32: VSize(2)  34: reserved(8)  42: CompressionMode(1)  43: JPEGScaleFactor(1)
	// 44: JPEGTableSelector(1)  45: JPEGYUVTableMapping(1)  46: SharpModeSelection(1)
	// 47: AdvanceTableSelector(1)  48: AdvanceScaleFactor(1)  49: NumberOfMB(4)
	// 53: RC4Enable(1)  54: RC4Reset(1)  55: Mode420(1)  56..85: INFData etc.
	return {
		iEngineVersion: hdr.getUint16(0, true),
		wHeaderLen: hdr.getUint16(2, true),
		SourceModeInfo: { X: hdr.getUint16(4, true), Y: hdr.getUint16(6, true) },
		DestinationModeInfo: { X: hdr.getUint16(13, true), Y: hdr.getUint16(15, true) },
		FrameHeader: {
			CompressionMode: hdr.getUint8(42),
			JPEGScaleFactor: hdr.getUint8(43),
			JPEGTableSelector: hdr.getUint8(44),
			JPEGYUVTableMapping: hdr.getUint8(45),
			SharpModeSelection: hdr.getUint8(46),
			AdvanceTableSelector: hdr.getUint8(47),
			AdvanceScaleFactor: hdr.getUint8(48),
			NumberOfMB: hdr.getUint32(49, true),
			RC4Enable: hdr.getUint8(53),
			RC4Reset: hdr.getUint8(54),
		},
		Mode420: hdr.getUint8(55),
		INFData: {
			DownScalingMethod: hdr.getUint8(56),
			DifferentialSetting: hdr.getUint8(57),
		},
		CompressData: { CompressSize: frame.compressed.byteLength },
	};
}
