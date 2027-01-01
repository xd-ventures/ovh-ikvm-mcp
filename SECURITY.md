# Security Policy

## Supported Versions

| Version | Supported          |
|---------|--------------------|
| 0.1.x   | :white_check_mark: |

## Deployment and trust boundaries

- The default listener is `127.0.0.1:3001`. Local processes can use the configured OVH account unless you set `MCP_AUTH_TOKEN`. Use a private token on shared machines. Non-loopback listeners require one at startup. All clients with that token share the same privileges.
- The [MCP HTTP endpoint](src/mcp/http.ts) checks Origin on browser requests and checks Host on loopback. The server supports local same-origin browser requests and native clients that omit Origin. It serves plain HTTP. Keep the port private and use a TLS proxy or private tunnel for remote connections. The unauthenticated health route only returns process status.
- Each MCP session has a random ID and expires after 30 minutes without requests. The process allows 64 sessions and accepts MCP request bodies up to 64 KiB. Session IDs identify transports. The bearer check applies to each request, including requests with a session ID.
- Anyone with tool access can see server inventory and console contents. Screens may contain secrets or untrusted instructions. Restrict the OVH credentials and the clients that receive those images. A screenshot creates a temporary IPMI access grant and opens a BMC session. Neither MCP tool sends input or power commands.
- The OVH API selects the viewer host. MCP requests cannot supply a URL or credentials. Production OVH grants require HTTPS. Authenticated HTTP calls disable automatic redirects. Set `OVH_PUBLIC_IP` to avoid contacting the third-party IP lookup service.
- A capture uses at most one connection per server ID, with four concurrent captures per process. Each driver checks frame dimensions before allocation. The limit is 4,194,304 pixels with a maximum of 4,096 per side. AMI compressed frames are limited to 16 MiB.
- Decoder source (up to 2 MiB per origin) is cached for ten minutes across at most eight origins. Each frame uses a fresh [QuickJS WebAssembly runtime](https://github.com/justjake/quickjs-emscripten) in a short-lived child process with an empty environment. The child runs as the same OS user, so the QuickJS guest is the isolation boundary. It receives frame metadata, compressed bytes and an output buffer. Its WebAssembly memory is capped at 160 MiB, and the runtime rejects single allocations over 96 MiB. The execution budget is 2 seconds plus 0.02 ms per pixel, up to 60 seconds, unless `KVM_DECODE_TIMEOUT_MS` sets a fixed budget, which must be below 178 seconds. The interpreter stops at the budget, and the parent kills the process two seconds later if a long native call is still running. The server kills running decoder processes when it stops on SIGINT or SIGTERM. One decoder runs per CPU core and later frames wait. Guest code gets no network, filesystem or process API. Treat the BMC as trusted to provide accurate pixels. Isolation cannot verify what the console actually displays.

See the [MCP Streamable HTTP security guidance](https://modelcontextprotocol.io/specification/2025-11-25/basic/transports#streamable-http) for transport considerations.

## Reporting a Vulnerability

If you discover a security vulnerability in this project, please report it
responsibly using one of the following methods:

1. **GitHub Security Advisories** (preferred):
   [Open a new advisory](https://github.com/xd-ventures/ovh-ikvm-mcp/security/advisories/new)

2. **Email**: Contact the maintainers at the email address listed on their
   GitHub profiles.

Please **do not** open a public issue for security vulnerabilities.

## What to Include

- Description of the vulnerability
- Steps to reproduce
- Potential impact
- Suggested fix (if any)

## Response Timeline

- **Acknowledgment**: Within 48 hours of receiving the report
- **Initial assessment**: Within 7 days
- **Fix or mitigation**: Depends on severity, but we aim to address critical
  issues as quickly as possible

## Scope

The following are in scope for security reports:

- BMC session handling and credential management
- WebSocket connections to BMC endpoints
- MCP server input validation
- Dependency vulnerabilities

The following are **out of scope**:

- Vulnerabilities in the BMC firmware itself (report those to the hardware vendor)
- Issues requiring physical access to the server
