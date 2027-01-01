// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { captureKvmScreenshot } from "../kvm/screenshot.js";
import type { Provider, Server } from "../providers/types.js";
import { ConsoleError } from "../shared/errors.js";
import { captureScreenshot as captureRfbScreenshot } from "../vnc/screenshot.js";
import type { ConsoleAccess, Screenshot } from "./types.js";

export interface ConsoleService {
	listServers(signal?: AbortSignal): Promise<Server[]>;
	getScreenshot(serverId: string, signal?: AbortSignal): Promise<Buffer>;
}

function capture(access: ConsoleAccess, signal: AbortSignal): Promise<Screenshot> {
	switch (access.protocol) {
		case "ami-ivtp":
			return captureKvmScreenshot(access.viewerUrl, { signal });
		case "rfb-websocket":
			return captureRfbScreenshot(access.url, { password: access.password, signal });
	}
}

function deadline(signal?: AbortSignal): AbortSignal {
	const limit = AbortSignal.timeout(180_000);
	return signal ? AbortSignal.any([signal, limit]) : limit;
}

/** One instance shared by all MCP sessions. Access credentials never reach the MCP layer. */
export function createConsoleService(provider: Provider, maxCaptures = 4): ConsoleService {
	const active = new Set<string>();
	return {
		listServers: (signal) => provider.listServers(deadline(signal)),
		async getScreenshot(serverId, signal) {
			if (active.has(serverId) || active.size >= maxCaptures)
				throw new ConsoleError("Console busy, retry later");
			active.add(serverId);
			try {
				const budget = deadline(signal);
				const access = await provider.getConsoleAccess(serverId, budget);
				budget.throwIfAborted();
				const result = await capture(access, budget);
				return result.png;
			} finally {
				active.delete(serverId);
			}
		},
	};
}
