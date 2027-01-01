// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { describe, expect, it } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { PNG } from "pngjs";
import { createConsoleService } from "../../src/console/service.js";
import { startHttpServer } from "../../src/mcp/http.js";
import { OvhProvider } from "../../src/providers/ovh/provider.js";
import { MockBmcServer } from "../helpers/mock-bmc-server.js";
import { MockOvhApi } from "../helpers/mock-ovh-api.js";

const service = {
	async listServers() {
		return [];
	},
	async getScreenshot() {
		throw Error("unexpected capture");
	},
};
const token = "a".repeat(48);
const headers = {
	accept: "application/json, text/event-stream",
	"content-type": "application/json",
};
const initialize = {
	method: "POST",
	headers,
	body: JSON.stringify({
		jsonrpc: "2.0",
		method: "initialize",
		id: 1,
		params: {
			protocolVersion: "2025-11-25",
			capabilities: {},
			clientInfo: { name: "test", version: "1" },
		},
	}),
};

describe("MCP HTTP", () => {
	it("binds to loopback by default and requires an explicit secret for network listeners", () => {
		using local = startHttpServer(service, { port: 0 });
		expect(local.hostname).toBe("127.0.0.1");
		for (const token of [undefined, "", "weak", " ".repeat(48)]) {
			expect(() => startHttpServer(service, { port: 0, host: "0.0.0.0", token })).toThrow(
				"MCP_AUTH_TOKEN",
			);
		}
	});

	it("rejects foreign origins, mismatched hosts and oversized requests", async () => {
		using server = startHttpServer(service, { port: 0 });
		const url = new URL("/mcp", server.url);
		for (const origin of ["null", "https://untrusted.example", `${server.url.origin}.example`]) {
			const response = await fetch(url, { headers: { origin } });
			expect(response.status).toBe(403);
		}
		expect((await fetch(url, { headers: { host: "untrusted.example" } })).status).toBe(403);
		const large = await fetch(url, { ...initialize, body: "x".repeat(100_000) });
		expect(large.status).toBe(413);
	});

	it("enforces authentication before session lookup on every method", async () => {
		using server = startHttpServer(service, { port: 0, token });
		const url = new URL("/mcp", server.url);
		expect((await fetch(new URL("/health", url))).status).toBe(200);
		for (const method of ["GET", "POST", "DELETE"]) {
			const res = await fetch(url, {
				method,
				headers: { "mcp-session-id": "unknown", authorization: "Bearer wrong" },
			});
			expect(res.status).toBe(401);
			expect(res.headers.get("www-authenticate")).toContain("Bearer");
		}
	});

	it("reclaims idle sessions", async () => {
		using server = startHttpServer(service, { port: 0, maxSessions: 1, idleMs: 20 });
		const url = new URL("/mcp", server.url);
		const res = await fetch(url, initialize);
		await res.text();
		const id = res.headers.get("mcp-session-id") ?? "";
		expect(id).toBeTruthy();
		await Bun.sleep(60);
		expect((await fetch(url, { headers: { "mcp-session-id": id } })).status).toBe(404);
		expect((await fetch(url, initialize)).status).toBe(200);
	});

	it("limits sessions, releases them on deletion, and rejects stale IDs", async () => {
		using server = startHttpServer(service, { port: 0, maxSessions: 1 });
		const url = new URL("/mcp", server.url);
		const first = await fetch(url, initialize);
		expect(first.status).toBe(200);
		const id = first.headers.get("mcp-session-id") ?? "";
		expect(id.length).toBeGreaterThan(0);
		await first.text();
		expect((await fetch(url, initialize)).status).toBe(503);
		const sessionHeaders = { ...headers, "mcp-session-id": id };
		expect((await fetch(url, { method: "DELETE", headers: sessionHeaders })).status).toBe(200);
		expect((await fetch(url, { ...initialize, headers: sessionHeaders })).status).toBe(404);
		expect((await fetch(url, initialize)).status).toBe(200);
	});

	it("captures exact raw and processed pixels via HTTP, OVH task, viewer, WebSocket and guest decoder", async () => {
		const bmc = new MockBmcServer({ width: 8, height: 8, fillColor: [10, 20, 90] });
		const api = new MockOvhApi({
			servers: ["test"],
			serverDetails: { test: { name: "test" } },
			viewerUrls: { test: `${bmc.start()}/viewer?token=private` },
			autoCompleteTasks: true,
		});
		const ovh = new OvhProvider(
			{
				endpoint: "eu",
				applicationKey: "ak",
				applicationSecret: "as",
				consumerKey: "ck",
				baseUrl: api.start(),
			},
			{ publicIp: "127.0.0.1" },
		);
		using server = startHttpServer(createConsoleService(ovh), { port: 0, token });
		const client = new Client({ name: "integration", version: "1" });
		const transport = new StreamableHTTPClientTransport(new URL("/mcp", server.url), {
			requestInit: { headers: { Authorization: `Bearer ${token}` } },
		});
		try {
			await client.connect(transport);
			const inventory = await client.callTool({ name: "list_servers", arguments: {} });
			expect(inventory.content).toEqual([
				{
					type: "text",
					text: JSON.stringify([{ id: "test", name: "test", provider: "ovh" }], null, 2),
				},
			]);
			for (const raw of [true, false]) {
				const result = await client.callTool({
					name: "get_screenshot",
					arguments: { serverId: "test", raw },
				});
				expect(result.isError).not.toBe(true);
				const [image] = result.content as Array<{ data: string }>;
				const png = PNG.sync.read(Buffer.from(image.data, "base64"));
				expect([png.width, png.height]).toEqual(raw ? [8, 8] : [16, 16]);
				expect([...png.data.subarray(0, 4)]).toEqual(raw ? [10, 20, 90, 255] : [30, 60, 255, 255]);
			}
			await transport.terminateSession();
		} finally {
			await client.close();
			api.stop();
			bmc.stop();
		}
	});
});
