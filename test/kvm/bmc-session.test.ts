// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { establishBmcSession } from "../../src/kvm/bmc-session.js";
import { MockBmcServer } from "../helpers/mock-bmc-server.js";

describe("establishBmcSession", () => {
	describe("with Set-Cookie header", () => {
		let bmc: MockBmcServer;
		let baseUrl: string;

		beforeAll(() => {
			bmc = new MockBmcServer({
				sessionCookie: "abc123-session",
				csrfToken: "csrf-xyz-789",
				kvmToken: "kvm-tok-111",
				clientIp: "10.0.0.1",
			});
			baseUrl = bmc.start();
		});

		afterAll(() => {
			bmc.stop();
		});

		it("should extract session cookie from Set-Cookie header", async () => {
			const session = await establishBmcSession(`${baseUrl}/viewer`);
			expect(session.sessionCookie).toBe("abc123-session");
		});

		it("should extract CSRF token from embedded JavaScript", async () => {
			const session = await establishBmcSession(`${baseUrl}/viewer`);
			expect(session.csrfToken).toBe("csrf-xyz-789");
		});

		it("should extract the host from the viewer URL", async () => {
			const session = await establishBmcSession(`${baseUrl}/viewer`);
			expect(session.host).toBe(`localhost:${bmc.port}`);
		});

		it("should obtain KVM token from /api/kvm/token", async () => {
			const session = await establishBmcSession(`${baseUrl}/viewer`);
			expect(session.kvmToken).toBe("kvm-tok-111");
		});

		it("should obtain client IP from /api/kvm/token", async () => {
			const session = await establishBmcSession(`${baseUrl}/viewer`);
			expect(session.clientIp).toBe("10.0.0.1");
		});
	});

	describe("with cookie embedded in JavaScript", () => {
		let bmc: MockBmcServer;
		let baseUrl: string;

		beforeAll(() => {
			bmc = new MockBmcServer({
				sessionCookie: "js-cookie-456",
				csrfToken: "js-csrf-token",
				kvmToken: "kvm-tok-222",
				clientIp: "192.168.1.1",
				cookieInJs: true,
			});
			baseUrl = bmc.start();
		});

		afterAll(() => {
			bmc.stop();
		});

		it("should extract session cookie from JavaScript source", async () => {
			const session = await establishBmcSession(`${baseUrl}/viewer`);
			expect(session.sessionCookie).toBe("js-cookie-456");
		});

		it("should extract CSRF token from JavaScript source", async () => {
			const session = await establishBmcSession(`${baseUrl}/viewer`);
			expect(session.csrfToken).toBe("js-csrf-token");
		});

		it("should obtain KVM token from /api/kvm/token", async () => {
			const session = await establishBmcSession(`${baseUrl}/viewer`);
			expect(session.kvmToken).toBe("kvm-tok-222");
		});
	});
});

it.each([
	"file:///tmp/no",
	"http://console.example.com",
	"https://user:pass@console.example.com",
	"bad",
])("rejects unsafe viewer URL %s before fetching", async (url) => {
	await expect(establishBmcSession(url)).rejects.toThrow("Invalid BMC viewer URL");
});

it("accepts a viewer redirect token without following the redirect", async () => {
	using server = Bun.serve({
		hostname: "127.0.0.1",
		port: 0,
		fetch(req) {
			switch (new URL(req.url).pathname) {
				case "/viewer":
					return Response.redirect("/other");
				case "/viewer.html":
					return new Response("");
				case "/api/kvm/token":
					if (req.headers.get("cookie") === "QSESSIONID=redirect-token")
						return Response.json({ client_ip: "127.0.0.1", token: "test" });
			}
			return new Response(null, { status: 401 });
		},
	});
	const session = await establishBmcSession(
		new URL("/viewer?token=redirect-token", server.url).href,
	);
	expect(session.kvmToken).toBe("test");
});
