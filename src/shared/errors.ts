// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

/** Only controlled messages may cross the MCP boundary. Never include a URL, cookie or response body. */
export class ConsoleError extends Error {}
