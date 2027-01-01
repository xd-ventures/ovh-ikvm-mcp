// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { PNG } from "pngjs";
import { clearDecoderCache } from "../../src/kvm/decoder-fetcher.js";
import { captureKvmScreenshot } from "../../src/kvm/screenshot.js";
import { MockBmcServer } from "../helpers/mock-bmc-server.js";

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
		try {
			await expect(captureKvmScreenshot(url)).rejects.toThrow("AST2500 decoder failed");
			const frame = await captureKvmScreenshot(url);
			expect(PNG.sync.read(frame.png).width).toBe(8);
		} finally {
			bmc.stop();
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
