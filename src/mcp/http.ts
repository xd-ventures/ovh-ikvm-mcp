// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { WebStandardStreamableHTTPServerTransport as HttpTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import type { ConsoleService } from "../console/service.js";
import { createMcpServer } from "./server.js";

interface HttpOptions {
	readonly host?: string;
	readonly port?: number;
	readonly token?: string;
	readonly maxSessions?: number;
	readonly idleMs?: number;
}

interface Session {
	readonly transport: HttpTransport;
	touch(): void;
}

export function startHttpServer(
	service: ConsoleService,
	{
		host = "127.0.0.1",
		port = 3001,
		token,
		maxSessions = 64,
		idleMs = 30 * 60_000,
	}: HttpOptions = {},
): Bun.Server<undefined> {
	if (!isIP(host)) throw new Error("MCP_HOST must be an IP address");
	if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("Invalid PORT");
	const local = host === "127.0.0.1" || host === "::1";
	if (
		(!local || token !== undefined) &&
		(!token || !/^[A-Za-z0-9._~+/-]{32,}={0,2}$/.test(token))
	) {
		throw new Error("Set MCP_AUTH_TOKEN to a random bearer token of at least 32 characters");
	}
	const expected = token ? Buffer.from(`Bearer ${token}`) : undefined;
	const sessions = new Map<string, Session>();
	let opening = 0;

	async function initialize(req: Request): Promise<Response> {
		if (sessions.size + opening >= maxSessions)
			return new Response("Session limit reached", { status: 503 });
		const mcp = createMcpServer(service);
		const transport = new HttpTransport({
			sessionIdGenerator: () => crypto.randomUUID(),
			maxRequestBodySize: 64 * 1024,
			enableJsonResponse: true,
		});
		opening++;
		try {
			await mcp.connect(transport);
			const response = await transport.handleRequest(req);
			const id = transport.sessionId;
			if (id && response.ok) {
				const timer = setTimeout(() => void mcp.close(), idleMs).unref();
				const onclose = transport.onclose;
				transport.onclose = () => {
					clearTimeout(timer);
					sessions.delete(id);
					onclose?.();
				};
				sessions.set(id, { transport, touch: () => timer.refresh() });
			}
			return response;
		} finally {
			opening--;
			if (!transport.sessionId || !sessions.has(transport.sessionId)) await mcp.close();
		}
	}

	return Bun.serve({
		hostname: host,
		port,
		idleTimeout: 255,
		routes: {
			"/health": () => new Response("ok"),
			"/mcp": async (req, server) => {
				const authority = req.headers.get("host");
				const origin = req.headers.get("origin");
				const trustedLocal = ["localhost", "127.0.0.1", "[::1]"].some(
					(name) =>
						authority === `${name}:${server.port}` || (server.port === 80 && authority === name),
				);
				if (
					(local && !trustedLocal) ||
					(origin !== null && (!trustedLocal || origin !== `http://${authority}`))
				) {
					return new Response("Forbidden", { status: 403 });
				}
				if (expected) {
					const received = Buffer.from(req.headers.get("authorization") ?? "");
					if (expected.length !== received.length || !timingSafeEqual(received, expected)) {
						return new Response("Unauthorized", {
							status: 401,
							headers: { "WWW-Authenticate": "Bearer" },
						});
					}
				}
				if (!["GET", "POST", "DELETE"].includes(req.method))
					return new Response(null, { status: 405, headers: { Allow: "GET, POST, DELETE" } });
				const id = req.headers.get("mcp-session-id");
				if (id === null) {
					if (req.method !== "POST") return new Response("Session ID required", { status: 400 });
					return initialize(req);
				}
				const session = sessions.get(id);
				if (!session) return new Response("Session not found", { status: 404 });
				session.touch();
				return session.transport.handleRequest(req);
			},
		},
		fetch: () => new Response("Not Found", { status: 404 }),
		error: () => new Response("Internal server error", { status: 500 }),
	});
}
