# ovh-ikvm-mcp

[![CI](https://github.com/xd-ventures/ovh-ikvm-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/xd-ventures/ovh-ikvm-mcp/actions/workflows/ci.yml)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

Read the console of an OVH dedicated server from an MCP client. For example, when a Talos node stops responding during boot, an agent can inspect the last message on the screen without SSH or a working cluster network.

The server exposes two tools over Streamable HTTP. They list servers and capture images. Keyboard, mouse and power controls are outside the current tool set.

### How capture works

1. The OVH provider requests temporary HTML5 IPMI access for the server's outbound IP and waits for the task to finish.
2. The AMI driver establishes a BMC session, gets a one-time token and connects to the IVTP WebSocket.
3. The driver assembles an AST2500 frame. A short-lived child process runs the BMC's decoder in a fresh QuickJS WebAssembly runtime with memory and execution limits.
4. MCP returns a PNG. By default the server doubles each dimension and boosts brightness for console text.

OVH with AMI/ASRockRack is the configured integration. A separate RFB-over-WebSocket driver is tested locally and available to provider implementations. MCP clients can only request a server by ID.

## MCP Tools

### `list_servers`

List the dedicated servers visible to the OVH credentials. The inventory does not check IPMI availability on each machine.

This tool takes no arguments.

The JSON result contains server records like this one.

```json
[
  {
    "id": "ns1234567.ip-1-2-3.eu",
    "name": "ns1234567.ip-1-2-3.eu",
    "provider": "ovh",
    "datacenter": "sbg3",
    "ip": "1.2.3.4"
  }
]
```

### `get_screenshot`

Capture a screenshot of a server's iKVM/IPMI console screen. Returns a PNG image optimized for LLM vision (2x upscale + brightness boost). Set `raw=true` to get the original unprocessed image.

| Name | Type | Default | Description |
|------|------|---------|-------------|
| `serverId` | string | *(required)* | Server identifier (e.g., `ns1234567.ip-1-2-3.eu`) |
| `raw` | boolean | `false` | Return the raw screenshot without LLM optimization |

The result is a base64-encoded MCP image block with MIME type `image/png`.

## Setup

### Prerequisites

- [Bun](https://bun.sh) 1.5.0 (see [`.bun-version`](.bun-version))
- OVH API credentials (Application Key, Application Secret, Consumer Key)

### OVH API credentials

1. Create an application at https://eu.api.ovh.com/createApp/ (or your region's equivalent: `ca.api.ovh.com`, `api.us.ovhcloud.com`)
2. Note the **Application Key** and **Application Secret**
3. Request a consumer key with the required permissions:

```bash
curl -X POST https://eu.api.ovh.com/1.0/auth/credential \
  -H "X-Ovh-Application: YOUR_APP_KEY" \
  -H "Content-Type: application/json" \
  -d '{
    "accessRules": [
      { "method": "GET", "path": "/dedicated/server" },
      { "method": "GET", "path": "/dedicated/server/*" },
      { "method": "POST", "path": "/dedicated/server/*/features/ipmi/access" },
      { "method": "GET", "path": "/dedicated/server/*/features/ipmi/access" },
      { "method": "GET", "path": "/dedicated/server/*/task/*" }
    ]
  }'
```

4. The response includes a `consumerKey` and a `validationUrl` — open the URL in your browser to authorize the key

### Installation

```bash
git clone https://github.com/xd-ventures/ovh-ikvm-mcp.git
cd ovh-ikvm-mcp
bun install --frozen-lockfile --ignore-scripts
```

### Configuration

Set the required environment variables:

```bash
export OVH_ENDPOINT="eu"                    # API region: eu, ca, or us
export OVH_APPLICATION_KEY="your-app-key"
export OVH_APPLICATION_SECRET="your-app-secret"
export OVH_CONSUMER_KEY="your-consumer-key"
```

### Running

```bash
bun start
```

Point a Streamable HTTP MCP client at `http://127.0.0.1:3001/mcp`. The process binds to loopback by default. Local clients can access every server the configured OVH keys allow. Set a token even on loopback if other users share the host.

| Variable | Default | Purpose |
| --- | --- | --- |
| `MCP_HOST` | `127.0.0.1` | Bind address. A non-loopback listener requires a token. |
| `PORT` | `3001` | HTTP port |
| `MCP_AUTH_TOKEN` | unset | Shared bearer token, at least 32 characters. Generate with `openssl rand -hex 32`. |
| `OVH_PUBLIC_IP` | automatic | Outbound IP to allow for IPMI. Set this to skip the lookup through `api.ipify.org`. |
| `KVM_DECODE_TIMEOUT_MS` | sized from the frame | Fixed AST2500 decode budget in milliseconds. Raise it on slow hosts when captures fail with `stage=interrupted`. The 180-second console deadline covers the whole capture, including OVH grant polling, so stay well below the 178000 limit, at most 120000. See [troubleshooting](TROUBLESHOOTING.md#ast2500-decoder-errors). |

When a token is configured, send `Authorization: Bearer <token>` on every request to `/mcp`, including initialization and session deletion. Use the client's secret store. Keep the token out of shared configuration files. The server provides plain HTTP. Use a private tunnel or a trusted TLS proxy for remote access. See [security and trust boundaries](SECURITY.md).

### Docker

The image listens on `0.0.0.0` inside the container. **Upgrading an existing deployment requires setting `MCP_AUTH_TOKEN` and configuring the client to send it.** Publish the port on host loopback only. With the OVH environment variables already exported, run the following in a shell.

```bash
export MCP_AUTH_TOKEN="$(openssl rand -hex 32)"
docker run --rm --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  -e OVH_ENDPOINT -e OVH_APPLICATION_KEY -e OVH_APPLICATION_SECRET -e OVH_CONSUMER_KEY \
  -e MCP_AUTH_TOKEN -e OVH_PUBLIC_IP -p 127.0.0.1:3001:3001 \
  ghcr.io/xd-ventures/ovh-ikvm-mcp:latest
```

The container runs as a non-root user. `GET /health` checks the HTTP process without using any OVH credentials. A local build and smoke test use dummy credentials and a container without external networking.

```bash
docker build -t ovh-ikvm-mcp:ci .
bash scripts/check-container.sh
```

### Using with AI coding agents

The following client examples assume local execution with the default settings.

#### Claude Code

Register via the CLI:

```bash
claude mcp add ikvm --transport http http://127.0.0.1:3001/mcp
```

Or add to your project's `.mcp.json` so teammates get it automatically:

```json
{
  "mcpServers": {
    "ikvm": {
      "type": "http",
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

Verify it's connected:

```bash
claude mcp list
```

Make sure the OVH environment variables are set in the terminal where you run `bun start`.

---

#### Claude Desktop

Add to your Claude Desktop MCP config:
- **macOS:** `~/Library/Application Support/Claude/claude_desktop_config.json`
- **Windows:** `%APPDATA%\Claude\claude_desktop_config.json`

```json
{
  "mcpServers": {
    "ikvm": {
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

After saving, restart Claude Desktop. The hammer icon in the input box confirms the MCP tools are loaded.

---

#### Cursor

Add to `.cursor/mcp.json` in your project root (or `~/.cursor/mcp.json` for global):

```json
{
  "mcpServers": {
    "ikvm": {
      "url": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

After saving, open Cursor Settings > MCP and verify the `ikvm` server shows a green indicator.

---

#### Windsurf

Add to `~/.codeium/windsurf/mcp_config.json`:

```json
{
  "mcpServers": {
    "ikvm": {
      "serverUrl": "http://127.0.0.1:3001/mcp"
    }
  }
}
```

---

### Example Prompts

Once connected, you can use these prompts with any agent:

**List servers and take a screenshot:**

```
List my bare metal servers using the ikvm MCP, then take a screenshot
of the first server's console. Describe what you see on the screen.
```

**Debug a server that won't boot:**

```
My server ns1234567.ip-1-2-3.eu is stuck during boot. Take a screenshot
of its console and diagnose the issue. If you see a kernel panic or
GRUB error, suggest how to fix it.
```

**Monitor server state:**

```
Take a screenshot of ns1234567.ip-1-2-3.eu console. Is the server
at a login prompt, showing an error, or still booting? If it's at
a login prompt, the OS reinstall was successful.
```

**Compare raw vs optimized output:**

```
Take two screenshots of ns1234567.ip-1-2-3.eu — one default (optimized)
and one with raw=true. Compare the readability.
```

## Development

```bash
bun install --frozen-lockfile --ignore-scripts
bun run check
bun test --no-env-file --coverage
bun audit --prod --audit-level=high
```

The default tests use local fixtures. The HTTP integration test exercises the MCP SDK, OVH task polling, BMC authentication, IVTP and PNG pixels in both modes. The fixture implements a small decoder with a known color payload. Only the opt-in [live test](TROUBLESHOOTING.md#live-testing) uses a hardware decoder.

Pull requests also build and smoke-test the container. On `main`, CI publishes the tested image to GHCR after checks pass.

## Extending the server

| Component | Responsibility |
| --- | --- |
| [Provider](src/providers/types.ts) | Inventory and temporary console credentials for a server ID |
| [Console service](src/console/service.ts) | Select the driver by protocol, enforce concurrency limits and pass cancellation through |
| [AMI driver](src/kvm/screenshot.ts) | BMC session, IVTP packet assembly, AST2500 decoding |
| [RFB driver](src/vnc/screenshot.ts) | RFB 3.3, 3.7 and 3.8 over WebSocket with Raw and CopyRect encodings |
| [MCP tools](src/mcp/server.ts) | Input validation, PNG presentation and controlled error messages |
| [HTTP endpoint](src/mcp/http.ts) | Origin checks, bearer authentication and MCP session lifecycle |

To add a provider, implement `listServers` and `getConsoleAccess`. The latter returns a [typed connection description](src/console/types.ts) for each server. A single provider can use multiple protocols, as shown in the [service test](test/console/service.test.ts). Wire the provider into [the entry point](src/index.ts).

To add a protocol, extend `ConsoleAccess`, implement a driver returning a `Screenshot` and add a case to `capture`. Use a local fixture that checks authentication, cancellation, frame bounds and the resulting pixels. Keep hostnames, cookies and passwords out of MCP arguments and responses.

Future interactive drivers will need explicit input capabilities and session ownership. Keep raw screen coordinates separate from the scaled image shown to the model. The current service opens a new connection for each capture.

## Acknowledgments

This project connects to BMC firmware by [American Megatrends Inc. (AMI)](https://www.ami.com/).
The AST2500 video decoder is fetched at runtime from the BMC's web interface
and is not distributed with this project. See [NOTICE](NOTICE) for details.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) for development setup, workflow, and guidelines.

This project follows the [Contributor Covenant 3.0](CODE_OF_CONDUCT.md) code of conduct.

To report security vulnerabilities, see [SECURITY.md](SECURITY.md).

## License

Apache 2.0 — see [LICENSE](LICENSE).
