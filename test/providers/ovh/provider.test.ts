// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { OvhProvider } from "../../../src/providers/ovh/provider.js";

import { MockOvhApi } from "../../helpers/mock-ovh-api.js";

describe("OvhProvider.listServers", () => {
	let mockApi: MockOvhApi;
	let baseUrl: string;
	let provider: OvhProvider;

	beforeAll(() => {
		mockApi = new MockOvhApi({
			servers: ["ns1234.ip-1-2-3.eu", "ks5678.kimsufi.com"],
			serverDetails: {
				"ns1234.ip-1-2-3.eu": {
					name: "ns1234.ip-1-2-3.eu",
					datacenter: "sbg3",
					ip: "1.2.3.4",
				},
				"ks5678.kimsufi.com": {
					name: "ks5678.kimsufi.com",
					datacenter: "gra1",
					ip: "5.6.7.8",
				},
			},
		});
		baseUrl = mockApi.start();
		provider = new OvhProvider({
			endpoint: "eu",
			applicationKey: "test-ak",
			applicationSecret: "test-as",
			consumerKey: "test-ck",
			baseUrl,
		});
	});

	afterAll(() => {
		mockApi.stop();
	});

	it("should return normalized Server objects", async () => {
		const servers = await provider.listServers();

		expect(servers).toHaveLength(2);
		expect(servers[0]).toEqual({
			id: "ns1234.ip-1-2-3.eu",
			name: "ns1234.ip-1-2-3.eu",
			provider: "ovh",
			datacenter: "sbg3",
			ip: "1.2.3.4",
		});
		expect(servers[1]).toEqual({
			id: "ks5678.kimsufi.com",
			name: "ks5678.kimsufi.com",
			provider: "ovh",
			datacenter: "gra1",
			ip: "5.6.7.8",
		});
	});

	it("should return empty array when no servers", async () => {
		const emptyMock = new MockOvhApi({ servers: [] });
		const emptyUrl = emptyMock.start();
		const emptyProvider = new OvhProvider({
			endpoint: "eu",
			applicationKey: "test-ak",
			applicationSecret: "test-as",
			consumerKey: "test-ck",
			baseUrl: emptyUrl,
		});

		const servers = await emptyProvider.listServers();
		expect(servers).toEqual([]);
		emptyMock.stop();
	});

	it("should set provider field to 'ovh'", async () => {
		const servers = await provider.listServers();
		for (const server of servers) {
			expect(server.provider).toBe("ovh");
		}
	});
});

describe("OvhProvider.getConsoleAccess", () => {
	const config = {
		endpoint: "eu",
		applicationKey: "ak",
		applicationSecret: "as",
		consumerKey: "ck",
	};
	const options = { publicIp: "127.0.0.1", pollInterval: 1, pollMaxAttempts: 3 };
	let api: MockOvhApi;
	function provider(settings: ConstructorParameters<typeof MockOvhApi>[0] = {}): OvhProvider {
		api = new MockOvhApi({ servers: ["test-server"], ...settings });
		return new OvhProvider({ ...config, baseUrl: api.start() }, options);
	}
	afterEach(() => api.stop());
	it("returns an AMI grant without connecting to the BMC", async () => {
		const viewerUrl = "https://console.example.org/viewer?token=redacted";
		const ovh = provider({ viewerUrls: { "test-server": viewerUrl }, autoCompleteTasks: true });
		expect(await ovh.getConsoleAccess("test-server")).toEqual({ protocol: "ami-ivtp", viewerUrl });
		expect(api.requests.map(({ method, path }) => `${method} ${path}`)).toEqual([
			"GET /auth/time",
			"POST /dedicated/server/test-server/features/ipmi/access",
			"GET /dedicated/server/test-server/task/1",
			"GET /dedicated/server/test-server/features/ipmi/access",
		]);
	});
	it.each(["", "..", "test/server", "a?query", "test#hash", "%2f", " x", "s\n", "x".repeat(256)])(
		"rejects invalid IDs before network access (%s)",
		async (id) => {
			const ovh = provider();
			await expect(ovh.getConsoleAccess(id)).rejects.toThrow("Invalid OVH server ID");
			expect(api.requests).toHaveLength(0);
		},
	);
	it("validates service names from the inventory before constructing paths", async () => {
		const ovh = provider({ servers: ["../task"] });
		await expect(ovh.listServers()).rejects.toThrow("Invalid OVH");
		expect(api.requests).toHaveLength(2);
	});
	it("limits polling when the task never completes", async () => {
		const ovh = provider();
		await expect(ovh.getConsoleAccess("test-server")).rejects.toThrow("timed out");
		expect(api.requests.filter((req) => req.path.endsWith("/task/1"))).toHaveLength(3);
	});
	it.each(["cancelled", "customerError", "ovhError"] as const)(
		"stops polling on %s",
		async (taskFailure) => {
			const ovh = provider({ taskFailure });
			await expect(ovh.getConsoleAccess("test-server")).rejects.toThrow(taskFailure);
			expect(api.requests).toHaveLength(3);
		},
	);
	it("honors cancellation before requesting console access", async () => {
		const ovh = provider();
		await expect(ovh.getConsoleAccess("test-server", AbortSignal.abort())).rejects.toThrow();
		expect(api.requests).toHaveLength(0);
	});
	it("rejects a viewer URL using cleartext off the test host", async () => {
		const ovh = provider({
			autoCompleteTasks: true,
			viewerUrls: { "test-server": "http://console.example.org/viewer" },
		});
		await expect(ovh.getConsoleAccess("test-server")).rejects.toThrow("Invalid OVH");
	});
});

it.each(["", "0.0.0.0/0", "example.org"])("rejects invalid IP allowlist entry %s", (publicIp) => {
	expect(
		() =>
			new OvhProvider(
				{ endpoint: "eu", applicationKey: "a", applicationSecret: "s", consumerKey: "c" },
				{ publicIp },
			),
	).toThrow("Invalid OVH_PUBLIC_IP");
});
