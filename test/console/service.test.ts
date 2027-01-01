// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { describe, expect, it } from "bun:test";
import { PNG } from "pngjs";
import { createConsoleService } from "../../src/console/service.js";
import type { ConsoleAccess } from "../../src/console/types.js";
import { MockBmcServer } from "../helpers/mock-bmc-server.js";
import { TestVncServer } from "../helpers/vnc-server.js";

describe("console service", () => {
	it("selects the protocol per server without exposing connection details in the inventory", async () => {
		const bmc = new MockBmcServer({ width: 8, height: 8, fillColor: [12, 34, 56] });
		const vnc = new TestVncServer({ width: 8, height: 8, fillColor: [65, 43, 21] });
		const viewerUrl = `${bmc.start()}/viewer`;
		const url = vnc.start();
		try {
			const service = createConsoleService({
				name: "example",
				async listServers() {
					return ["a", "b"].map((id) => ({ id, name: id, provider: "example" }));
				},
				async getConsoleAccess(id): Promise<ConsoleAccess> {
					return id === "a"
						? { protocol: "ami-ivtp", viewerUrl }
						: { protocol: "rfb-websocket", url };
				},
			});
			const servers = await service.listServers();
			const colors = await Promise.all(
				servers.map(async (server) => {
					const { data } = PNG.sync.read(await service.getScreenshot(server.id));
					return [...data.subarray(0, 4)];
				}),
			);
			expect(colors).toEqual([
				[12, 34, 56, 255],
				[65, 43, 21, 255],
			]);
			expect(JSON.stringify(servers)).not.toContain("://");
		} finally {
			bmc.stop();
			vnc.stop();
		}
	});
	it("bounds concurrent sessions and frees a slot after failure", async () => {
		const pending = Promise.withResolvers<ConsoleAccess>();
		const service = createConsoleService(
			{
				name: "mock",
				async listServers() {
					return [];
				},
				getConsoleAccess: () => pending.promise,
			},
			1,
		);
		const capture = service.getScreenshot("one");
		await expect(service.getScreenshot("two")).rejects.toThrow("busy");
		pending.reject(new Error("denied"));
		await expect(capture).rejects.toThrow("denied");
		await expect(service.getScreenshot("two")).rejects.toThrow("denied");
	});
});
