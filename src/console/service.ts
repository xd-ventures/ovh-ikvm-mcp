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

/**
 * Run with a deadline. Once it or the caller aborts, report that instead of the error it caused,
 * which may be an uncontrolled transport error.
 */
async function withDeadline<T>(
	timeoutMs: number,
	timeoutMessage: string,
	signal: AbortSignal | undefined,
	run: (budget: AbortSignal) => Promise<T>,
): Promise<T> {
	const limit = AbortSignal.timeout(timeoutMs);
	const budget = signal ? AbortSignal.any([signal, limit]) : limit;
	try {
		return await run(budget);
	} catch (error) {
		if (!budget.aborted) throw error;
		throw new ConsoleError(signal?.aborted ? "Console request cancelled" : timeoutMessage);
	}
}

/** One instance shared by all MCP sessions. Access credentials never reach the MCP layer. */
export function createConsoleService(
	provider: Provider,
	maxCaptures = 4,
	timeoutMs = 180_000,
): ConsoleService {
	const active = new Set<string>();
	return {
		listServers: (signal) =>
			withDeadline(timeoutMs, "Server list timed out", signal, (budget) =>
				provider.listServers(budget),
			),
		async getScreenshot(serverId, signal) {
			if (active.has(serverId) || active.size >= maxCaptures)
				throw new ConsoleError("Console busy, retry later");
			active.add(serverId);
			try {
				return await withDeadline(
					timeoutMs,
					"Console capture timed out",
					signal,
					async (budget) => {
						const access = await provider.getConsoleAccess(serverId, budget);
						budget.throwIfAborted();
						const result = await capture(access, budget);
						return result.png;
					},
				);
			} finally {
				active.delete(serverId);
			}
		},
	};
}
