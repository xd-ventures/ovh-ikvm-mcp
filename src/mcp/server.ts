// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod/v4";
import { version } from "../../package.json";
import { optimizeForLlm } from "../console/optimize.js";
import type { ConsoleService } from "../console/service.js";
import { ConsoleError } from "../shared/errors.js";

function failure(error: unknown): CallToolResult {
	// The SDK reflects thrown errors verbatim, including transport errors with viewer tokens.
	const text = error instanceof ConsoleError ? error.message : "Console operation failed";
	return { isError: true, content: [{ type: "text", text }] };
}

export function createMcpServer(service: ConsoleService): McpServer {
	const server = new McpServer({ name: "ikvm-mcp", version });
	server.registerTool(
		"list_servers",
		{
			description: "List available bare metal servers",
			inputSchema: {},
			annotations: { readOnlyHint: true },
		},
		async (_args, { signal }) => {
			try {
				const servers = await service.listServers(signal);
				return { content: [{ type: "text", text: JSON.stringify(servers, null, 2) }] };
			} catch (error) {
				return failure(error);
			}
		},
	);

	server.registerTool(
		"get_screenshot",
		{
			description:
				"Capture a PNG screenshot of the console. By default, scale 2x and brighten 3x. Use raw for original pixels.",
			inputSchema: {
				serverId: z.string().min(1).max(255).describe("Server identifier from list_servers"),
				raw: z.boolean().default(false).describe("Return the unmodified screenshot"),
			},
		},
		async ({ serverId, raw }, { signal }) => {
			try {
				const png = await service.getScreenshot(serverId, signal);
				const output = raw ? png : optimizeForLlm(png);
				return {
					content: [{ type: "image", mimeType: "image/png", data: output.toString("base64") }],
				};
			} catch (error) {
				return failure(error);
			}
		},
	);
	return server;
}
