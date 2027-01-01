// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

// Manually exercise the actual capture path. Never print console contents or credentials.
import { PNG } from "pngjs";
import { consoleOptionsFromEnv, createConsoleService } from "../src/console/service.js";
import { loadOvhConfig } from "../src/providers/ovh/config.js";
import { OvhProvider } from "../src/providers/ovh/provider.js";
import { ConsoleError } from "../src/shared/errors.js";

const id = process.env.OVH_TEST_SERVER_ID;
if (!id) throw new Error("Set OVH_TEST_SERVER_ID to a server authorized for live testing.");
const service = createConsoleService(
	new OvhProvider(loadOvhConfig(), { publicIp: process.env.OVH_PUBLIC_IP }),
	consoleOptionsFromEnv(),
);
try {
	const { width, height } = PNG.sync.read(await service.getScreenshot(id));
	console.log(`Captured a ${width} × ${height} console frame.`);
} catch (error) {
	console.error(error instanceof ConsoleError ? error.message : "Console capture failed");
	process.exitCode = 1;
}
