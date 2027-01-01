// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { ConsoleError } from "../../src/shared/errors.js";
import { RfbClient } from "../../src/vnc/rfb-client.js";
import { TestVncServer } from "../helpers/vnc-server.js";

describe("RfbClient", () => {
	let server: TestVncServer;
	let wsUrl: string;

	beforeAll(() => {
		server = new TestVncServer({
			width: 320,
			height: 240,
			fillColor: [255, 0, 0], // red
		});
		wsUrl = server.start();
	});

	afterAll(() => {
		server.stop();
	});

	it("should connect and complete RFB handshake", async () => {
		const client = new RfbClient(wsUrl);
		const serverInit = await client.connect();

		expect(serverInit.width).toBe(320);
		expect(serverInit.height).toBe(240);
		expect(serverInit.name).toBe("Test VNC Server");
		expect(serverInit.pixelFormat.bitsPerPixel).toBe(32);
		expect(serverInit.pixelFormat.trueColor).toBe(true);

		client.disconnect();
	});

	it("should capture framebuffer with correct dimensions", async () => {
		const client = new RfbClient(wsUrl);
		await client.connect();
		const fb = await client.capture();

		expect(fb.width).toBe(320);
		expect(fb.height).toBe(240);
		expect(fb.pixels.length).toBe(320 * 240 * 4);

		client.disconnect();
	});

	it("should capture correct pixel colors", async () => {
		const client = new RfbClient(wsUrl);
		await client.connect();
		const fb = await client.capture();

		// Check first pixel — should be red (255, 0, 0, 255)
		expect(fb.pixels[0]).toBe(255); // R
		expect(fb.pixels[1]).toBe(0); // G
		expect(fb.pixels[2]).toBe(0); // B
		expect(fb.pixels[3]).toBe(255); // A

		// Check a pixel in the middle
		const mid = (120 * 320 + 160) * 4;
		expect(fb.pixels[mid]).toBe(255);
		expect(fb.pixels[mid + 1]).toBe(0);
		expect(fb.pixels[mid + 2]).toBe(0);

		client.disconnect();
	});

	it("should throw on connection timeout to non-existent server", async () => {
		const client = new RfbClient("ws://localhost:59999", {
			connectTimeout: 1000,
		});

		await expect(client.connect()).rejects.toThrow();
	});
});

describe("RfbClient with VNC auth", () => {
	let server: TestVncServer;
	let wsUrl: string;

	beforeAll(() => {
		server = new TestVncServer({
			width: 100,
			height: 100,
			security: "vnc-auth",
			fillColor: [0, 255, 0], // green
		});
		wsUrl = server.start();
	});

	afterAll(() => {
		server.stop();
	});

	it("should authenticate with password and capture", async () => {
		const client = new RfbClient(wsUrl, { password: "testpass" });
		await client.connect();
		const fb = await client.capture();

		expect(fb.width).toBe(100);
		expect(fb.height).toBe(100);
		// Green pixel
		expect(fb.pixels[0]).toBe(0);
		expect(fb.pixels[1]).toBe(255);
		expect(fb.pixels[2]).toBe(0);

		client.disconnect();
	});

	it("rejects an incorrect password", async () => {
		const client = new RfbClient(wsUrl, { password: "invalid", readTimeout: 200 });
		try {
			await expect(client.connect()).rejects.toThrow("Authentication failed");
		} finally {
			client.disconnect();
		}
	});

	it("should throw when no password provided for auth server", async () => {
		const client = new RfbClient(wsUrl);

		await expect(client.connect()).rejects.toThrow(
			"Server requires VNC authentication but no password provided",
		);
	});
});

it.each(["003", "007", "008"])(
	"supports RFB 3.%s with and without VNC authentication",
	async (version) => {
		for (const security of ["none", "vnc-auth"] as const) {
			const server = new TestVncServer({
				width: 8,
				height: 8,
				rfbVersion: `RFB 003.${version}\n`,
				security,
			});
			const client = new RfbClient(server.start(), {
				password: security === "none" ? undefined : "testpass",
				readTimeout: 500,
			});
			try {
				expect((await client.connect()).width).toBe(8);
				expect(server.clientVersions).toEqual([`RFB 003.${version}\n`]);
			} finally {
				client.disconnect();
				server.stop();
			}
		}
	},
);

it.each([
	["003.889", "RFB 003.008\n"],
	["005.000", "RFB 003.008\n"],
	["003.006", "RFB 003.003\n"],
])(
	"answers an RFB %s banner with the highest version both sides support",
	async (banner, reply) => {
		for (const security of ["none", "vnc-auth"] as const) {
			const server = new TestVncServer({
				width: 8,
				height: 8,
				rfbVersion: `RFB ${banner}\n`,
				security,
			});
			const client = new RfbClient(server.start(), {
				password: security === "none" ? undefined : "testpass",
				readTimeout: 500,
			});
			try {
				expect((await client.connect()).width).toBe(8);
				expect(server.clientVersions).toEqual([reply]);
			} finally {
				client.disconnect();
				server.stop();
			}
		}
	},
);

it.each(["RFB 003.002\n", "RFB 002.009\n", "RFB 003.00A\n"])(
	"rejects the unsupported banner %j",
	async (banner) => {
		const server = new TestVncServer({ width: 8, height: 8, rfbVersion: banner });
		const client = new RfbClient(server.start(), { readTimeout: 500 });
		try {
			const error = await client.connect().catch((failure: unknown) => failure);
			expect(error).toBeInstanceOf(ConsoleError);
			expect(String(error)).toContain("Unsupported RFB version");
			expect(server.clientVersions).toEqual([]);
		} finally {
			client.disconnect();
			server.stop();
		}
	},
);

it("rejects unreasonable framebuffer dimensions before allocating", async () => {
	const server = new TestVncServer({ width: 4097, height: 1 });
	const client = new RfbClient(server.start());
	try {
		await expect(client.connect()).rejects.toThrow("dimensions");
	} finally {
		client.disconnect();
		server.stop();
	}
});

it("does not negotiate unauthenticated access for a configured password", async () => {
	const server = new TestVncServer({ width: 2, height: 2 });
	const client = new RfbClient(server.start(), { password: "required" });
	try {
		await expect(client.connect()).rejects.toThrow("authentication");
	} finally {
		client.disconnect();
		server.stop();
	}
});

it("cancels a pending connection", async () => {
	const client = new RfbClient("ws://localhost:1", { signal: AbortSignal.abort() });
	await expect(client.connect()).rejects.toThrow(/abort/i);
});

it("skips colour map, bell and clipboard messages before consuming a frame", async () => {
	const server = new TestVncServer({
		width: 8,
		height: 8,
		beforeUpdate: Uint8Array.from([
			1, 0, 0, 0, 0, 1, 0, 1, 0, 2, 0, 3, 2, 3, 0, 0, 0, 0, 0, 0, 3, 97, 98, 99,
		]),
	});
	const client = new RfbClient(server.start());
	try {
		await client.connect();
		const frame = await client.capture();
		expect([...frame.pixels.subarray(0, 4)]).toEqual([0, 128, 255, 255]);
	} finally {
		client.disconnect();
		server.stop();
	}
});

it("receives a full HD Raw update split into 1 KiB WebSocket messages", async () => {
	const server = new TestVncServer({ width: 1920, height: 1080, messageBytes: 1024 });
	const client = new RfbClient(server.start());
	try {
		await client.connect();
		const frame = await client.capture();
		expect(frame.pixels.length).toBe(1920 * 1080 * 4);
		expect([...frame.pixels.subarray(-4)]).toEqual([0, 128, 255, 255]);
	} finally {
		client.disconnect();
		server.stop();
	}
});

it("rejects a rectangle outside the negotiated screen", async () => {
	const server = new TestVncServer({
		width: 8,
		height: 8,
		beforeUpdate: Uint8Array.from([0, 0, 0, 1, 0, 7, 0, 0, 0, 2, 0, 1, 0, 0, 0, 0]),
	});
	const client = new RfbClient(server.start());
	try {
		await client.connect();
		await expect(client.capture()).rejects.toThrow("Invalid VNC rectangle");
	} finally {
		client.disconnect();
		server.stop();
	}
});
