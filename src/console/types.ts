// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { ConsoleError } from "../shared/errors.js";

/** Only providers can issue these short-lived credentials. They never enter tool results. */
export type ConsoleAccess =
	| { readonly protocol: "ami-ivtp"; readonly viewerUrl: string }
	| { readonly protocol: "rfb-websocket"; readonly url: string; readonly password?: string };

export interface Screenshot {
	readonly png: Buffer;
	readonly width: number;
	readonly height: number;
}

export const MAX_PIXELS = 4096 * 1024;

export function validDimensions(width: number, height: number): boolean {
	return (
		Number.isInteger(width) &&
		Number.isInteger(height) &&
		width >= 1 &&
		height >= 1 &&
		width <= 4096 &&
		height <= 4096 &&
		width * height <= MAX_PIXELS
	);
}

export function checkDimensions(width: number, height: number): void {
	if (!validDimensions(width, height)) throw new ConsoleError("Invalid console frame dimensions");
}
