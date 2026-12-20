# Kaiwa

**Programmable residential proxy network.**

Route HTTP requests through real residential and mobile IPs via a peer-to-peer network. No per-GB billing — flat monthly pricing.

```
┌─────────────┐     ┌──────────────────────┐     ┌─────────────┐
│  Client SDK  │────▶│  CF Workers (Relay)   │◀────│  Proxy Node │
│  @kaiwa/sdk  │     │  Signaling + Auth     │     │  (SIM/Fiber)│
└──────┬───────┘     │  Durable Objects      │     └──────┬───────┘
       │             └──────────────────────┘            │
       │                                                  │
       └──────────── P2P Direct (WebRTC) ─────────────────┘
                  Fallback: relay via Workers
```

## Packages

| Package | Description |
|---------|-------------|
| [`@kaiwa/relay`](./packages/relay) | Cloudflare Workers signaling & relay server |
| [`@kaiwa/node-agent`](./packages/node-agent) | Proxy node agent (runs on Raspberry Pi, VPS, etc.) |
| [`@kaiwa/sdk`](./packages/sdk) | TypeScript SDK for consuming the proxy network |
| [`@kaiwa/shared`](./packages/shared) | Shared types and protocol definitions |

## Quick Start

Use Node.js 22.19.0 or later and pnpm 9.15.0. The relay uses Wrangler, which requires this Node.js version.

```bash
# Install the locked workspace dependencies
pnpm install --frozen-lockfile

# Compile the shared package and run all four test suites
pnpm test

# Start relay server (local dev)
pnpm dev:relay

# Start a proxy node
KAIWA_NODE_ID=my-node pnpm dev:node
```

### SDK Usage

```typescript
import { KaiwaClient } from '@kaiwa/sdk';

const kaiwa = new KaiwaClient({ apiKey: 'kw_xxx' });

// Route a request through a Japanese residential IP
const res = await kaiwa.fetch('https://example.jp/api/data');
console.log(await res.text());

// Clean up
kaiwa.close();
```

## Tech Stack

- **Runtime**: Cloudflare Workers + Durable Objects
- **Language**: TypeScript (strict)
- **Monorepo**: pnpm workspaces
- **Lint/Format**: Biome
- **Framework**: Hono (Workers)
- **Testing**: Vitest

## Feedback & Feature Requests

Both humans and AI agents can submit bug reports or feature requests through the unified intake (please do not include personal data, secrets, or credentials):

- Guide & API spec: https://kan.2-38.com/en/feedback
- Agent skill: https://kan.2-38.com/SKILL.md
- Public MCP: `https://kan.2-38.com/mcp` (`get_feedback_challenge` → `submit_feedback` with `project: "kandotrun/kaiwa"`)

## License

MIT
