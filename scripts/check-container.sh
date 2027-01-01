#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

runtime=${CONTAINER_RUNTIME:-docker}
container=$("$runtime" run --rm --detach --network=none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges \
  -e OVH_APPLICATION_KEY=fixture -e OVH_APPLICATION_SECRET=fixture -e OVH_CONSUMER_KEY=fixture \
  -e MCP_AUTH_TOKEN=0123456789abcdef0123456789abcdef ovh-ikvm-mcp:ci)
trap '"$runtime" stop -t 2 "$container" >/dev/null' EXIT

"$runtime" exec "$container" bun -e '
  import assert from "node:assert/strict";
  assert.notEqual(process.getuid(), 0);
  assert.equal(Bun.version, process.argv.at(-1));
  const url = "http://127.0.0.1:3001";
  for (let i = 0; i < 50; i++) {
    if (await fetch(url + "/health").then(res => res.ok).catch(() => false)) break;
    await Bun.sleep(100);
  }
  assert.equal((await fetch(url + "/health")).status, 200);
  assert.equal((await fetch(url + "/mcp")).status, 401);
  const res = await fetch(url + "/mcp", {
    method: "POST",
    headers: {
      "authorization": "Bearer " + process.env.MCP_AUTH_TOKEN,
      "content-type": "application/json",
      "accept": "application/json, text/event-stream"
    },
    body: JSON.stringify({jsonrpc:"2.0", id:1, method:"initialize",
      params:{protocolVersion:"2025-11-25", capabilities:{}, clientInfo:{name:"smoke",version:"1"}}})
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).result.serverInfo.name, "ikvm-mcp");
  const {decodePixels} = await import("./src/kvm/decoder.ts");
  // Firmware decoders end with Web Worker scaffolding.
  const source = `function Decoder() { this.setImageBuffer = p => this.data = p.data; this.decode = () => this.data[0] = 42; }
    var dec = new Decoder(); self.queue = []; self.addEventListener("message", function() {});
    function decompress() { if (self.queue.length) self.postMessage({}); } decompress();`;
  const pixels = await decodePixels({
    source, info: {}, compressed: new ArrayBuffer(4), width: 1, height: 1, timeoutMs: 2000
  });
  assert.equal(pixels[0], 42);
' "$(cat .bun-version)"
