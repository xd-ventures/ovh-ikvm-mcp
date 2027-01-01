// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

/**
 * OVH API client with request signing.
 */

import { ConsoleError } from "../../shared/errors.js";
import { fetchText, parseJson } from "../../shared/http.js";
import type { OvhConfig } from "./types.js";

const ENDPOINTS: Record<string, string> = {
	eu: "https://eu.api.ovh.com/1.0",
	"ovh-eu": "https://eu.api.ovh.com/1.0",
	ca: "https://ca.api.ovh.com/1.0",
	"ovh-ca": "https://ca.api.ovh.com/1.0",
	us: "https://api.us.ovhcloud.com/1.0",
	"ovh-us": "https://api.us.ovhcloud.com/1.0",
};

export function ovhEndpoint(endpoint: string): string {
	if (!Object.hasOwn(ENDPOINTS, endpoint))
		throw new Error(`Unknown OVH endpoint. Valid: ${Object.keys(ENDPOINTS).join(", ")}`);
	return ENDPOINTS[endpoint];
}

export class OvhApiClient {
	private readonly baseUrl: string;
	private readonly config: OvhConfig;
	private timeDelta = 0;

	constructor(config: OvhConfig) {
		this.config = config;
		this.baseUrl = config.baseUrl ?? ovhEndpoint(config.endpoint);
	}

	async syncTime(signal?: AbortSignal): Promise<void> {
		const { text } = await fetchText(`${this.baseUrl}/auth/time`, "OVH clock", { signal }, 1024);
		const serverTime = parseJson(text, "OVH clock");
		if (typeof serverTime !== "number" || !Number.isSafeInteger(serverTime))
			throw new ConsoleError("Invalid OVH clock response");
		this.timeDelta = serverTime - Math.floor(Date.now() / 1000);
	}

	async get(path: string, params?: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
		const query = params ? `?${new URLSearchParams(params)}` : "";
		return this.request("GET", `${this.baseUrl}${path}${query}`, "", signal);
	}

	async post(path: string, body: unknown, signal?: AbortSignal): Promise<unknown> {
		return this.request("POST", `${this.baseUrl}${path}`, JSON.stringify(body), signal);
	}

	private async request(
		method: "GET" | "POST",
		url: string,
		body: string,
		signal?: AbortSignal,
	): Promise<unknown> {
		const timestamp = Math.floor(Date.now() / 1000) + this.timeDelta;
		const { text } = await fetchText(url, `OVH API ${method}`, {
			method,
			signal,
			body: body || undefined,
			headers: {
				"X-Ovh-Application": this.config.applicationKey,
				"X-Ovh-Consumer": this.config.consumerKey,
				"X-Ovh-Timestamp": String(timestamp),
				"X-Ovh-Signature": this.sign(method, url, body, timestamp),
				"Content-Type": "application/json",
			},
		});
		return parseJson(text, "OVH API");
	}

	/** Compute OVH API request signature. */
	sign(method: string, url: string, body: string, timestamp: number): string {
		const toSign = [
			this.config.applicationSecret,
			this.config.consumerKey,
			method,
			url,
			body,
			String(timestamp),
		].join("+");

		const hasher = new Bun.CryptoHasher("sha1");
		hasher.update(toSign);
		return `$1$${hasher.digest("hex")}`;
	}
}
