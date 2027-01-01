// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { fetchText } from "../shared/http.js";

// Cache source text only. Each frame has a fresh runtime and no session credentials.
const sources = new Map<string, { text: string; expires: number }>();
const MAX_SOURCES = 8;
const TTL_MS = 10 * 60_000;

export async function fetchDecoder(
	origin: string,
	sessionCookie: string,
	signal?: AbortSignal,
): Promise<string> {
	const cached = sources.get(origin);
	if (cached && cached.expires > Date.now()) return cached.text;
	sources.delete(origin);
	const { text } = await fetchText(
		new URL("/libs/kvm/ast/decode_worker.js", origin),
		"BMC decoder",
		{
			headers: { Cookie: `QSESSIONID=${sessionCookie}` },
			signal,
		},
		2 * 1024 * 1024,
	);
	const oldest = sources.keys().next();
	if (sources.size >= MAX_SOURCES && !oldest.done) sources.delete(oldest.value);
	sources.set(origin, { text, expires: Date.now() + TTL_MS });
	return text;
}

export function clearDecoderCache(): void {
	sources.clear();
}

/** A BMC may serve a login page with status 200. Preserve any concurrent replacement. */
export function discardDecoder(origin: string, source: string): void {
	if (sources.get(origin)?.text === source) sources.delete(origin);
}
