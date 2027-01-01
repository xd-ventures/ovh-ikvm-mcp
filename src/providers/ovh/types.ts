// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

/**
 * OVH API types.
 */

export interface OvhConfig {
	/** API endpoint region: "eu", "ca", or "us" */
	readonly endpoint: string;
	readonly applicationKey: string;
	readonly applicationSecret: string;
	readonly consumerKey: string;
	/** Override base URL (for testing) */
	readonly baseUrl?: string;
}
