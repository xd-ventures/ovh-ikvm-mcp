// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { describe, expect, it } from "bun:test";
import { FrameReader, PacketReader } from "../../src/kvm/ivtp.js";

function firstPacket(width = 320, height = 240, size = 4): Buffer {
	const bytes = Buffer.alloc(90);
	bytes.writeUInt16LE(86, 4);
	bytes.writeUInt16LE(width, 6);
	bytes.writeUInt16LE(height, 8);
	bytes.writeUInt32LE(size, 71);
	bytes.set([21, 22], 88);
	return bytes;
}

describe("IVTP stream", () => {
	it("handles splits inside headers, payloads and multiple messages in one chunk", () => {
		const stream = Buffer.from([0x19, 0, 2, 0, 0, 0, 0, 0, 42, 43, 0x22, 0, 0, 0, 0, 0, 1, 0]);
		for (let offset = 0; offset <= stream.length; offset++) {
			const reader = new PacketReader();
			expect([
				...reader.push(stream.subarray(0, offset)),
				...reader.push(stream.subarray(offset)),
			]).toEqual([
				{ type: 0x19, payload: Buffer.from([42, 43]) },
				{ type: 0x22, payload: Buffer.alloc(0) },
			]);
		}
	});

	it("rejects oversized payloads after only the header", () => {
		expect(() => [
			...new PacketReader().push(Buffer.from([25, 0, 255, 255, 255, 255, 0, 0])),
		]).toThrow(/packet size/);
	});

	it("assembles a frame across IVTP fragments including a one-byte final fragment", () => {
		const reader = new FrameReader();
		expect(reader.push(firstPacket())).toBeUndefined();
		expect(reader.push(Buffer.from([1, 0, 23]))).toBeUndefined();
		const frame = reader.push(Buffer.from([2, 0, 24]));
		expect(frame?.width).toBe(320);
		expect(frame?.height).toBe(240);
		expect(frame?.headerBytes.byteLength).toBe(86);
		expect(new Uint8Array(frame?.compressed ?? [])).toEqual(new Uint8Array([21, 22, 23, 24]));
	});

	it("checks all declared sizes before allocation and waits for a valid frame start", () => {
		const shortHeader = firstPacket();
		shortHeader.writeUInt16LE(12, 4);
		const reader = new FrameReader();
		for (const payload of [
			Buffer.alloc(4),
			firstPacket().subarray(0, 80),
			shortHeader,
			firstPacket(0),
			firstPacket(65535, 65535),
			firstPacket(2, 2, 0),
			firstPacket(2, 2, 0xffffffff),
			// The tail of a frame that started before the client asked for one.
			Buffer.from([1, 0, 23, 24]),
		]) {
			expect(reader.push(payload)).toBeUndefined();
		}
		expect(reader.push(firstPacket(320, 240, 2))?.width).toBe(320);
	});

	it("ignores empty continuation fragments", () => {
		const reader = new FrameReader();
		expect(reader.push(firstPacket())).toBeUndefined();
		expect(reader.push(Buffer.from([1, 0]))).toBeUndefined();
		const frame = reader.push(Buffer.from([2, 0, 23, 24]));
		expect(new Uint8Array(frame?.compressed ?? [])).toEqual(new Uint8Array([21, 22, 23, 24]));
	});
});
