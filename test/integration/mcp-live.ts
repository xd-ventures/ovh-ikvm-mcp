// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

// Intentionally outside Bun's *.test.ts discovery. Invoke only with bun run test:live.
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { PNG } from "pngjs";
import { consoleOptionsFromEnv, createConsoleService } from "../../src/console/service.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { loadOvhConfig } from "../../src/providers/ovh/config.js";
import { OvhProvider } from "../../src/providers/ovh/provider.js";

const serverId = process.env.OVH_TEST_SERVER_ID;
if (!serverId) throw new Error("Set OVH_TEST_SERVER_ID to the server authorized for live tests.");

describe("Live OVH console", () => {
	const provider = new OvhProvider(loadOvhConfig(), { publicIp: process.env.OVH_PUBLIC_IP });
	const server = createMcpServer(createConsoleService(provider, consoleOptionsFromEnv()));
	const client = new Client({ name: "live-test", version: "1" });
	beforeAll(async () => {
		const [a, b] = InMemoryTransport.createLinkedPair();
		await server.connect(b);
		await client.connect(a);
	});
	afterAll(async () => {
		await client.close();
		await server.close();
	});
	it("lists the explicitly selected server", async () => {
		const result = await client.callTool({ name: "list_servers", arguments: {} }, undefined, {
			timeout: 200_000,
		});
		expect(result.isError).not.toBe(true);
		const [inventory] = result.content as Array<{ text: string }>;
		const servers = JSON.parse(inventory.text) as Array<{ id: string }>;
		expect(servers.some((server) => server.id === serverId)).toBe(true);
	}, 210_000);

	it.each([true, false])(
		"returns a readable PNG (raw=%s)",
		async (raw) => {
			const started = performance.now();
			const result = await client.callTool(
				{ name: "get_screenshot", arguments: { serverId, raw } },
				undefined,
				{ timeout: 200_000 },
			);
			expect(result.isError).not.toBe(true);
			const [image] = result.content as Array<{ mimeType: string; data: string }>;
			expect(image.mimeType).toBe("image/png");
			const png = PNG.sync.read(Buffer.from(image.data, "base64"));
			expect(png.width).toBeGreaterThan(0);
			expect(png.height).toBeGreaterThan(0);
			// Covers the OVH task, the BMC session and decoding, budgeted by frame size or KVM_DECODE_TIMEOUT_MS.
			const elapsed = Math.round(performance.now() - started);
			console.log(`get_screenshot raw=${raw}: ${png.width}x${png.height} in ${elapsed} ms`);
		},
		210_000,
	);
});
