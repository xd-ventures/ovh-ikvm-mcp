// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2025 ovh-ikvm-mcp contributors

import { PNG } from "pngjs";
import type { Screenshot } from "../console/types.js";
import { ConsoleError } from "../shared/errors.js";
import { establishBmcSession } from "./bmc-session.js";
import { DecoderError, decodeBudget, decodePixels } from "./decoder.js";
import { discardDecoder, fetchDecoder } from "./decoder-fetcher.js";
import {
	authPacket,
	Command,
	FrameReader,
	header,
	PacketReader,
	type VideoFrame,
	videoInfo,
} from "./ivtp.js";
import type { BmcSession, KvmScreenshotOptions } from "./types.js";

export async function captureKvmScreenshot(
	viewerUrl: string,
	options: KvmScreenshotOptions = {},
): Promise<Screenshot> {
	const session = await establishBmcSession(viewerUrl, options.signal);
	const frame = await captureVideoFrame(session, options);
	const { width, height } = frame;
	const source = await fetchDecoder(session.origin, session.sessionCookie, options.signal);
	options.signal?.throwIfAborted();
	const job = {
		source,
		info: videoInfo(frame),
		compressed: frame.compressed,
		width,
		height,
		timeoutMs: options.decodeTimeout ?? decodeBudget(width, height),
	};
	const pixels = await decodePixels(job, options.signal).catch((error: unknown) => {
		// A login page served with status 200 fails to load. Keep the source after frame failures.
		if (error instanceof DecoderError && error.stage === "load")
			discardDecoder(session.origin, source);
		throw error;
	});
	const image = new PNG({ width, height });
	image.data = pixels;
	return { width, height, png: PNG.sync.write(image) };
}

function captureVideoFrame(
	session: BmcSession,
	{ connectTimeout = 10_000, frameTimeout = 15_000, signal }: KvmScreenshotOptions,
): Promise<VideoFrame> {
	return new Promise((resolve, reject) => {
		signal?.throwIfAborted();
		const ws = new WebSocket(`${session.origin.replace(/^http/, "ws")}/kvm`, {
			headers: {
				Cookie: `QSESSIONID=${session.sessionCookie}`,
				Origin: session.origin,
				"Sec-WebSocket-Protocol": "binary, base64",
			},
		});
		ws.binaryType = "arraybuffer";
		const packets = new PacketReader();
		const frames = new FrameReader();
		let state: "connecting" | "authenticating" | "validated" | "receiving" = "connecting";
		let settled = false;
		let timer = setTimeout(
			() => finish(new ConsoleError("KVM WebSocket connection timed out")),
			connectTimeout,
		);
		function abort(): void {
			finish(new ConsoleError("KVM capture cancelled"));
		}
		function finish(result: VideoFrame | Error): void {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			signal?.removeEventListener("abort", abort);
			ws.close();
			if (result instanceof Error) reject(result);
			else resolve(result);
		}
		signal?.addEventListener("abort", abort, { once: true });
		ws.onopen = () => {
			if (settled) return;
			clearTimeout(timer);
			timer = setTimeout(
				() => finish(new ConsoleError("No complete video frame received")),
				frameTimeout,
			);
		};
		ws.onmessage = ({ data }) => {
			if (settled) return;
			try {
				const chunk = typeof data === "string" ? Buffer.from(data, "base64") : Buffer.from(data);
				for (const { type, payload } of packets.push(chunk)) {
					if (type === Command.ALLOWED && state === "connecting") {
						ws.send(authPacket(session));
						state = "authenticating";
					} else if (type === Command.VALIDATED && state === "authenticating") {
						if (payload[0] !== 1) return finish(new ConsoleError("KVM session validation failed"));
						state = "validated";
						ws.send(header(Command.POWER));
					} else if (type === Command.POWER && state === "validated") {
						state = "receiving";
						ws.send(header(Command.RESUME));
						ws.send(header(Command.FULL_SCREEN));
					} else if (type === Command.VIDEO && state === "receiving") {
						const frame = frames.push(payload);
						if (frame) return finish(frame);
					}
				}
			} catch (error) {
				finish(error instanceof ConsoleError ? error : new ConsoleError("Invalid KVM message"));
			}
		};
		ws.onerror = () => finish(new ConsoleError("KVM WebSocket connection error"));
		ws.onclose = () => finish(new ConsoleError("KVM WebSocket closed before frame received"));
	});
}
