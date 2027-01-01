// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { consoleOptionsFromEnv, createConsoleService } from "./console/service.js";
import { stopDecoders } from "./kvm/decoder.js";
import { startHttpServer } from "./mcp/http.js";
import { loadOvhConfig } from "./providers/ovh/config.js";
import { OvhProvider } from "./providers/ovh/provider.js";

const provider = new OvhProvider(loadOvhConfig(), { publicIp: process.env.OVH_PUBLIC_IP });
const service = createConsoleService(provider, consoleOptionsFromEnv());
const server = startHttpServer(service, {
	port: Number(process.env.PORT ?? 3001),
	host: process.env.MCP_HOST,
	token: process.env.MCP_AUTH_TOKEN,
});
console.log(`ikvm-mcp server listening on ${new URL("/mcp", server.url)}`);

for (const signal of ["SIGINT", "SIGTERM"] as const) {
	process.once(signal, async () => {
		await server.stop(true);
		stopDecoders();
		process.exit(0);
	});
}
