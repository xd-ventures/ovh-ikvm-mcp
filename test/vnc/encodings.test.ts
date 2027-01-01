// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { expect, it } from "bun:test";
import { decodeCopyRect, decodeRaw } from "../../src/vnc/encodings.js";
import { EncodingType, PIXEL_FORMAT_RGBA } from "../../src/vnc/types.js";

it("handles vertically overlapping CopyRect regions", () => {
	const fb = new Uint8Array([1, 0, 0, 255, 2, 0, 0, 255, 3, 0, 0, 255]);
	const rect = {
		x: 0,
		y: 1,
		width: 1,
		height: 2,
		encoding: EncodingType.CopyRect,
		data: new Uint8Array(4),
	};
	decodeCopyRect(rect, fb, 1);
	expect([...fb]).toEqual([1, 0, 0, 255, 1, 0, 0, 255, 2, 0, 0, 255]);
	rect.data[1] = 1;
	expect(() => decodeCopyRect(rect, fb, 1)).toThrow("source");
});

it("decodes 8-bit, RGB565 and 32-bit raw rectangles with the negotiated byte order", () => {
	const formats = [
		{
			data: [0xe0],
			format: {
				bitsPerPixel: 8,
				depth: 8,
				redMax: 7,
				greenMax: 7,
				blueMax: 3,
				redShift: 5,
				greenShift: 2,
				blueShift: 0,
			},
		},
		...[true, false].map((bigEndian) => ({
			data: bigEndian ? [0xf8, 0] : [0, 0xf8],
			format: {
				bitsPerPixel: 16,
				depth: 16,
				redMax: 31,
				greenMax: 63,
				blueMax: 31,
				redShift: 11,
				greenShift: 5,
				blueShift: 0,
				bigEndian,
			},
		})),
		{ data: [0, 0, 0, 255], format: { bigEndian: true } },
		{ data: [255, 0, 0, 0], format: { bigEndian: false } },
	];
	for (const { data, format } of formats) {
		const rect = {
			x: 0,
			y: 0,
			width: 1,
			height: 1,
			encoding: EncodingType.Raw,
			data: Uint8Array.from(data),
		};
		expect([...decodeRaw(rect, { ...PIXEL_FORMAT_RGBA, ...format })]).toEqual([255, 0, 0, 255]);
	}
});
