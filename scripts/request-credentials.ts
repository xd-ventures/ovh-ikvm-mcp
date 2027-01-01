// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { ovhEndpoint } from "../src/providers/ovh/api.js";

/**
 * Request OVH consumer key with the required permissions.
 * Run: bun scripts/request-credentials.ts
 *
 * Requires OVH_APPLICATION_KEY and OVH_ENDPOINT to be set.
 */

if (!process.stdout.isTTY) throw new Error("Run interactively to receive the new consumer key.");
const endpoint = process.env.OVH_ENDPOINT || "eu";
const applicationKey = process.env.OVH_APPLICATION_KEY;

if (!applicationKey) {
	console.error("Set OVH_APPLICATION_KEY first.");
	process.exit(1);
}

const baseUrl = ovhEndpoint(endpoint);
const res = await fetch(`${baseUrl}/auth/credential`, {
	method: "POST",
	redirect: "error",
	signal: AbortSignal.timeout(10_000),
	headers: {
		"X-Ovh-Application": applicationKey,
		"Content-Type": "application/json",
	},
	body: JSON.stringify({
		accessRules: [
			{ method: "GET", path: "/dedicated/server" },
			{ method: "GET", path: "/dedicated/server/*" },
			{ method: "POST", path: "/dedicated/server/*/features/ipmi/access" },
			{ method: "GET", path: "/dedicated/server/*/features/ipmi/access" },
			{ method: "GET", path: "/dedicated/server/*/task/*" },
		],
	}),
});

if (!res.ok) {
	console.error(`Request failed (HTTP ${res.status})`);
	process.exit(1);
}

const data = (await res.json()) as {
	validationUrl: string;
	consumerKey: string;
	state: string;
};

console.log("=== OVH Consumer Key Request ===");

console.log(`State: ${data.state}`);
console.log("\nOpen this URL to authorize the key:");
console.log(`  ${data.validationUrl}`);
console.log("\nAfter authorizing, store this secret in your environment:");
console.log(`  OVH_CONSUMER_KEY=${data.consumerKey}`);
