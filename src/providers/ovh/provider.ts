// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { isIP } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod/v4";
import type { ConsoleAccess } from "../../console/types.js";
import { ConsoleError } from "../../shared/errors.js";
import { fetchText, parseJson } from "../../shared/http.js";
import type { Provider, Server } from "../types.js";
import { OvhApiClient } from "./api.js";
import type { OvhConfig } from "./types.js";

const serviceName = z
	.string()
	.max(253)
	.regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/);
const serverDetails = z.object({
	name: z.string().optional(),
	datacenter: z.string().nullish(),
	ip: z.string().nullish(),
});
const taskCreated = z.object({ taskId: z.number().int().positive() });
const taskState = z.object({
	status: z.enum(["init", "todo", "doing", "done", "cancelled", "customerError", "ovhError"]),
});
const grant = z.object({ value: z.string().max(8192) });
const publicAddress = z.object({
	ip: z
		.string()
		.max(64)
		.refine((ip) => isIP(ip) > 0),
});

function validate<T>(schema: z.ZodType<T>, data: unknown): T {
	const result = schema.safeParse(data);
	if (!result.success) throw new ConsoleError("Invalid OVH response");
	return result.data;
}

export interface OvhProviderOptions {
	readonly pollInterval?: number;
	readonly pollMaxAttempts?: number;
	readonly publicIp?: string;
}

export class OvhProvider implements Provider {
	readonly name = "ovh";
	private readonly api: OvhApiClient;
	private readonly allowLocalViewer: boolean;
	private initialized = false;

	constructor(
		config: OvhConfig,
		private readonly options: OvhProviderOptions = {},
	) {
		this.api = new OvhApiClient(config);
		// Only local mock API instances may issue a local HTTP viewer grant.
		this.allowLocalViewer =
			!!config.baseUrl && ["localhost", "127.0.0.1"].includes(new URL(config.baseUrl).hostname);
		if (
			options.publicIp !== undefined &&
			!publicAddress.safeParse({ ip: options.publicIp }).success
		)
			throw new Error("Invalid OVH_PUBLIC_IP");
	}

	private async ensureInit(signal?: AbortSignal): Promise<void> {
		signal?.throwIfAborted();
		if (!this.initialized) {
			await this.api.syncTime(signal);
			this.initialized = true;
		}
	}

	async listServers(signal?: AbortSignal): Promise<Server[]> {
		await this.ensureInit(signal);
		const ids = validate(
			z.array(serviceName),
			await this.api.get("/dedicated/server", undefined, signal),
		);
		const servers: Server[] = [];
		for (const id of ids) {
			const details = validate(
				serverDetails,
				await this.api.get(`/dedicated/server/${id}`, undefined, signal),
			);
			servers.push({
				id,
				name: details.name || id,
				provider: this.name,
				datacenter: details.datacenter ?? undefined,
				ip: details.ip ?? undefined,
			});
		}
		return servers;
	}

	async getConsoleAccess(serverId: string, signal?: AbortSignal): Promise<ConsoleAccess> {
		if (!serviceName.safeParse(serverId).success) throw new ConsoleError("Invalid OVH server ID");
		await this.ensureInit(signal);
		const ipToAllow = this.options.publicIp ?? (await this.getPublicIp(signal));
		const path = `/dedicated/server/${serverId}/features/ipmi/access`;
		const type = "kvmipHtml5URL";
		const { taskId } = validate(
			taskCreated,
			await this.api.post(path, { type, ttl: 15, ipToAllow }, signal),
		);
		await this.waitForTask(serverId, taskId, signal);
		const { value } = validate(grant, await this.api.get(path, { type }, signal));
		const url = URL.parse(value);
		const local =
			this.allowLocalViewer &&
			url?.protocol === "http:" &&
			["localhost", "127.0.0.1"].includes(url.hostname);
		if (!url || url.username || url.password || (url.protocol !== "https:" && !local))
			throw new ConsoleError("Invalid OVH viewer URL");
		return { protocol: "ami-ivtp", viewerUrl: url.href };
	}

	private async waitForTask(serverId: string, taskId: number, signal?: AbortSignal): Promise<void> {
		const attempts = this.options.pollMaxAttempts ?? 40;
		for (let i = 0; i < attempts; i++) {
			if (i > 0) await delay(this.options.pollInterval ?? 3000, undefined, { signal });
			const path = `/dedicated/server/${serverId}/task/${taskId}`;
			const { status } = validate(taskState, await this.api.get(path, undefined, signal));
			if (status === "done") return;
			if (status === "cancelled" || status === "customerError" || status === "ovhError")
				throw new ConsoleError(`OVH task ${taskId} failed (${status})`);
		}
		throw new ConsoleError(`OVH task ${taskId} timed out`);
	}

	private async getPublicIp(signal?: AbortSignal): Promise<string> {
		const { text } = await fetchText(
			"https://api.ipify.org?format=json",
			"Public IP lookup",
			{ signal },
			1024,
		);
		const result = publicAddress.safeParse(parseJson(text, "public IP"));
		if (!result.success) throw new ConsoleError("Invalid public IP response");
		return result.data.ip;
	}
}
