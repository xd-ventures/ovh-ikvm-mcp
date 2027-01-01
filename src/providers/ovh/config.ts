// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import type { OvhConfig } from "./types.js";

export function loadOvhConfig(): OvhConfig {
	const { OVH_ENDPOINT, OVH_APPLICATION_KEY, OVH_APPLICATION_SECRET, OVH_CONSUMER_KEY } =
		process.env;
	if (!OVH_APPLICATION_KEY || !OVH_APPLICATION_SECRET || !OVH_CONSUMER_KEY) {
		throw new Error(
			"Missing OVH credentials. Set OVH_APPLICATION_KEY, OVH_APPLICATION_SECRET and OVH_CONSUMER_KEY.",
		);
	}
	return {
		endpoint: OVH_ENDPOINT || "eu",
		applicationKey: OVH_APPLICATION_KEY,
		applicationSecret: OVH_APPLICATION_SECRET,
		consumerKey: OVH_CONSUMER_KEY,
	};
}
