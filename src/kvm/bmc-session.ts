// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { isIP } from "node:net";
import { z } from "zod/v4";
import { ConsoleError } from "../shared/errors.js";
import { fetchText, parseJson } from "../shared/http.js";
import type { BmcSession } from "./types.js";

const tokenResponse = z.object({
	client_ip: z
		.string()
		.max(64)
		.refine((ip) => isIP(ip) > 0),
	token: z
		.string()
		.min(1)
		.max(128)
		.regex(/^[!-~]+$/),
});

export function parseViewerUrl(value: string): URL {
	const url = URL.parse(value);
	const testServer =
		url?.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
	if (!url || (url.protocol !== "https:" && !testServer) || url.username || url.password) {
		throw new ConsoleError("Invalid BMC viewer URL");
	}
	return url;
}

/** All authenticated requests stay on the original viewer origin. */
export async function establishBmcSession(
	viewerUrl: string,
	signal?: AbortSignal,
): Promise<BmcSession> {
	const url = parseViewerUrl(viewerUrl);
	const { text: html, headers } = await fetchText(url, "BMC viewer", {
		signal,
		allowRedirectResponse: true,
	});
	const sessionCookie =
		extractCookieFromHeaders(headers) ||
		url.searchParams.get("token") ||
		extractCookieFromHtml(html);
	if (!sessionCookie || !/^[!-~]{1,2048}$/.test(sessionCookie) || /[;,]/.test(sessionCookie)) {
		throw new ConsoleError("Failed to extract QSESSIONID from BMC viewer page");
	}
	const csrfToken = extractCsrfToken(html);
	const auth: Record<string, string> = { Cookie: `QSESSIONID=${sessionCookie}` };
	// Some firmware requires this activation request. The token response is authoritative.
	await fetchText(new URL("/viewer.html", url), "BMC activation", { headers: auth, signal }).catch(
		() => {},
	);
	signal?.throwIfAborted();
	if (csrfToken) auth["X-CSRFTOKEN"] = csrfToken;
	const { text } = await fetchText(
		new URL("/api/kvm/token", url),
		"BMC token",
		{ headers: auth, signal },
		16 * 1024,
	);
	const result = tokenResponse.safeParse(parseJson(text, "BMC token"));
	if (!result.success) throw new ConsoleError("Invalid BMC token response");
	return {
		host: url.host,
		origin: url.origin,
		sessionCookie,
		csrfToken,
		kvmToken: result.data.token,
		clientIp: result.data.client_ip,
	};
}

/** Extract QSESSIONID from Set-Cookie response headers. */
function extractCookieFromHeaders(headers: Headers): string {
	const setCookie = headers.getSetCookie().join("; ");
	const match = setCookie.match(/(?:^|;\s*)QSESSIONID=([^;\s]+)/);
	return match ? match[1] : "";
}

/** Extract QSESSIONID from embedded JavaScript in the HTML page. */
function extractCookieFromHtml(html: string): string {
	// Pattern: QSESSIONID = "value" or QSESSIONID=value or cookie assignments
	const patterns = [
		/QSESSIONID["'=\s]+["']?([^"'\s;]+)/,
		/document\.cookie\s*=\s*["']QSESSIONID=([^"'\s;]+)/,
		/session_id["']\s*[:=]\s*["']([^"']+)/,
	];

	for (const pattern of patterns) {
		const match = html.match(pattern);
		if (match?.[1]) return match[1];
	}

	return "";
}

/** Extract the garc CSRF token from embedded JavaScript. */
function extractCsrfToken(html: string): string {
	// Pattern: garc", "tokenvalue" or garc = "tokenvalue"
	const patterns = [/garc['"],\s*['"]([^'"]+)['"]/, /garc["']\s*[:=]\s*["']([^"']+)/];

	for (const pattern of patterns) {
		const match = html.match(pattern);
		if (match?.[1]) return match[1];
	}

	return "";
}
