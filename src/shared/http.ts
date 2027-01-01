// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { ConsoleError } from "./errors.js";

/** Bound both the request and its response, including streamed and decompressed bodies. */
export async function fetchText(
	url: string | URL,
	label: string,
	{ allowRedirectResponse, ...options }: RequestInit & { allowRedirectResponse?: boolean } = {},
	maxBytes = 1024 * 1024,
): Promise<{ text: string; headers: Headers }> {
	const timeout = AbortSignal.timeout(10_000);
	try {
		const response = await fetch(url, {
			...options,
			signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
			redirect: "manual",
		});
		const viewerRedirect =
			allowRedirectResponse && [301, 302, 303, 307, 308].includes(response.status);
		if (!response.ok && !viewerRedirect) {
			await response.body?.cancel();
			throw new ConsoleError(`${label} failed (HTTP ${response.status})`);
		}
		const chunks: Uint8Array[] = [];
		let length = 0;
		if (response.body) {
			for await (const chunk of response.body) {
				length += chunk.byteLength;
				if (length > maxBytes) throw new ConsoleError(`${label} response too large`);
				chunks.push(chunk);
			}
		}
		return { text: Buffer.concat(chunks, length).toString("utf8"), headers: response.headers };
	} catch (error) {
		if (error instanceof ConsoleError) throw error;
		throw new ConsoleError(`${label} ${timeout.aborted ? "timed out" : "request failed"}`);
	}
}

export function parseJson(text: string, label: string): unknown {
	try {
		return JSON.parse(text);
	} catch {
		throw new ConsoleError(`Invalid ${label} response`);
	}
}
