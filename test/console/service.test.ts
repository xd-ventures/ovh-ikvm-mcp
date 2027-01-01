// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { describe, expect, it } from "bun:test";
import { PNG } from "pngjs";
import { createConsoleService } from "../../src/console/service.js";
import type { ConsoleAccess } from "../../src/console/types.js";
import type { Provider } from "../../src/providers/types.js";
import { ConsoleError } from "../../src/shared/errors.js";
import { MockBmcServer } from "../helpers/mock-bmc-server.js";
import { TestVncServer } from "../helpers/vnc-server.js";

/** Waits for the signal, then fails like a transport whose error text must stay private. */
function stalled<T>(signal?: AbortSignal): Promise<T> {
	return new Promise((_, reject) => {
		signal?.addEventListener("abort", () => reject(new Error("fetch aborted: token=secret")));
	});
}

const stalledProvider: Provider = {
	name: "stalled",
	listServers: (signal) => stalled(signal),
	getConsoleAccess: (_id, signal) => stalled(signal),
};

async function failureOf(promise: Promise<unknown>): Promise<unknown> {
	return promise.then(
		() => undefined,
		(error: unknown) => error,
	);
}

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

	it("reports the deadline instead of the error it caused", async () => {
		const service = createConsoleService(stalledProvider, 4, 50);
		for (const [promise, message] of [
			[service.getScreenshot("one"), "Console capture timed out"],
			[service.listServers(), "Server list timed out"],
		] as const) {
			const error = await failureOf(promise);
			expect(error).toBeInstanceOf(ConsoleError);
			expect(String(error)).toContain(message);
		}
	});

	it("reports a cancelled request", async () => {
		const service = createConsoleService(stalledProvider);
		for (const request of [
			(signal: AbortSignal) => service.getScreenshot("one", signal),
			(signal: AbortSignal) => service.listServers(signal),
		]) {
			const controller = new AbortController();
			const pending = failureOf(request(controller.signal));
			controller.abort();
			const error = await pending;
			expect(error).toBeInstanceOf(ConsoleError);
			expect(String(error)).toContain("Console request cancelled");
		}
	});

	it("passes RFB client errors through as console errors", async () => {
		const vnc = new TestVncServer({ width: 8, height: 8, security: "vnc-auth" });
		const url = vnc.start();
		try {
			const service = createConsoleService({
				...stalledProvider,
				getConsoleAccess: async () => ({ protocol: "rfb-websocket", url }),
			});
			const error = await failureOf(service.getScreenshot("one"));
			expect(error).toBeInstanceOf(ConsoleError);
			expect(String(error)).toContain("Server requires VNC authentication");
		} finally {
			vnc.stop();
		}
	});
});
