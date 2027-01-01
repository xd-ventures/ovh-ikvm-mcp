// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { afterEach, describe, expect, it } from "bun:test";
import { clearDecoderCache, fetchDecoder } from "../../src/kvm/decoder-fetcher.js";

describe("fetchDecoder", () => {
	afterEach(clearDecoderCache);

	it("fetches source as inert text with a session cookie and caches per origin", async () => {
		let count = 0;
		using a = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req) {
				count++;
				if (
					new URL(req.url).pathname !== "/libs/kvm/ast/decode_worker.js" ||
					req.headers.get("cookie") !== "QSESSIONID=test"
				)
					return new Response(null, { status: 401 });
				return new Response('throw Error("never execute on fetch")');
			},
		});
		using b = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("other") });
		const first = await fetchDecoder(a.url.origin, "test");
		expect(first).toContain("never execute");
		expect(await fetchDecoder(a.url.origin, "test")).toBe(first);
		expect(await fetchDecoder(b.url.origin, "test")).toBe("other");
		expect(count).toBe(1);
		clearDecoderCache();
		await fetchDecoder(a.url.origin, "test");
		expect(count).toBe(2);
	});

	it("rejects redirects, errors and oversized responses", async () => {
		for (const response of [
			Response.redirect("http://127.0.0.1:1/other"),
			new Response("private", { status: 500 }),
			new Response("a".repeat(2 * 1024 * 1024 + 1)),
		]) {
			using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => response });
			await expect(fetchDecoder(server.url.origin, "test")).rejects.toThrow(/decoder/i);
		}
	});
});
