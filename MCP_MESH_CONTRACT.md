# Super & Hyper MCP Mesh Protocol Contract

**Organization:** [`superhypersource`](https://github.com/superhypersource)  
**Contract Version:** `1.0.0`  
**Canonical MCP Protocol Version:** `2025-03-26`  
**Default Transport:** `stdio` (newline-delimited JSON-RPC 2.0)

This specification defines the shared Model Context Protocol (MCP) contract that all `superhypersource` product repositories (`super-cli`, `hypergit`, `devstack-box`, and `repostitch`) MUST implement so autonomous agents and the `super_mesh` orchestrator can compose tools safely, observably, and with bounded execution across repositories.

---

## 1. Transport & Stream Hygiene

1. **Line-delimited JSON-RPC 2.0 over `stdio`:** Each message MUST be a single valid JSON object terminated by `\n` (`LF`).
2. **Strict `stdout` purity:** `stdout` MUST carry **only** valid JSON-RPC 2.0 responses and server-to-client notifications. Diagnostic logs, stack traces, banners, and warnings MUST be written to `stderr` or emitted as MCP `notifications/message` frames.
3. **Non-blocking line ingestion:** Servers MUST NOT block reading subsequent `stdin` lines while a `tools/call` handler is executing, so `notifications/cancelled` can reach and abort active in-flight handlers promptly.

---

## 2. Protocol Version & Required Capabilities

### `initialize`

Every conforming MCP server MUST respond to `initialize` with:

```json
{
  "jsonrpc": "2.0",
  "id": 1,
  "result": {
    "protocolVersion": "2025-03-26",
    "capabilities": {
      "tools": {},
      "logging": {}
    },
    "serverInfo": {
      "name": "<server-name>",
      "version": "<semver>"
    }
  }
}
```

- `protocolVersion` MUST default to and report `"2025-03-26"`.
- `capabilities` MUST declare at least `tools` and `logging` (servers MAY additionally declare `resources`, `prompts`, etc.).
- Servers MUST accept `notifications/initialized` without emitting any response on `stdout`.

### Required Methods

| Method | Required | Behavior |
| --- | --- | --- |
| `initialize` | Yes | Return `protocolVersion: "2025-03-26"`, `capabilities` (`tools`, `logging`), and `serverInfo`. |
| `ping` | Yes | Return `{}` immediately. |
| `tools/list` | Yes | Return `{ tools: [...] }` with `name`, `description`, and JSON Schema `inputSchema` for every tool. |
| `tools/call` | Yes | Validate tool name and arguments, execute tool with cancellation and progress hooks, and return `{ content: [...], isError?: boolean }`. |
| `logging/setLevel` | Recommended | Accept log level (`debug`, `info`, `notice`, `warning`, `error`, `critical`, `alert`, `emergency`) and return `{}`. |

---

## 3. Standard JSON-RPC 2.0 Error Codes

Servers MUST return standard JSON-RPC 2.0 `error` objects (never `isError: true` tool results) for protocol and dispatch errors:

| Code | Meaning | Required Usage |
| --- | --- | --- |
| `-32700` | Parse error | Malformed JSON line on `stdin`. |
| `-32600` | Invalid Request | Non-object payload, missing/invalid `jsonrpc: "2.0"`, missing `method`, or invalid `id`. |
| `-32601` | Method not found | Unrecognized JSON-RPC method name. |
| `-32602` | Invalid params | **Unknown tool name** in `tools/call`, missing required tool arguments, or schema validation failure. |
| `-32603` | Internal error | Unexpected unhandled server exception. |

Domain-level tool failures (for example, a secret scan finding a leaked token or a failing preflight check) MAY return a normal JSON-RPC `result` with `isError: true` and structured `content`.

---

## 4. Progress, Logging, and Cancellation Notifications

### 4.1 Progress (`notifications/progress`)

When a client supplies `params._meta.progressToken` (string or finite number) on a `tools/call` request, the server SHOULD emit one or more progress notifications during execution:

```json
{
  "jsonrpc": "2.0",
  "method": "notifications/progress",
  "params": {
    "progressToken": "tok-1",
    "progress": 1,
    "total": 2,
    "message": "Executing tool step"
  }
}
```

### 4.2 Logging (`notifications/message`)

Servers declaring `logging` capability MAY emit structured diagnostic logs as MCP notifications:

```json
{
  "jsonrpc": "2.0",
  "method": "notifications/message",
  "params": {
    "level": "info",
    "logger": "super-cli",
    "data": { "event": "mesh_hop_started" }
  }
}
```

### 4.3 Cancellation (`notifications/cancelled`)

Clients abort in-flight requests by sending:

```json
{
  "jsonrpc": "2.0",
  "method": "notifications/cancelled",
  "params": {
    "requestId": 42,
    "reason": "deadline_exceeded"
  }
}
```

Server requirements:

1. Track every active `tools/call` request with an `AbortController` keyed by `requestId`.
2. Upon receiving `notifications/cancelled`, immediately call `controller.abort(reason)` and propagate the `AbortSignal` into underlying I/O, HTTP, or subprocess operations.
3. Do NOT emit a JSON-RPC response for a request that has been cancelled.
4. Ignore `notifications/cancelled` for unknown or already-completed `requestId` values without emitting an error.

---

## 5. Mesh Trace & Budget Envelope (`_meta.mesh`)

Cross-repo tool calls orchestrated by `super_mesh` / `super_mesh_run` MAY include an optional `_meta.mesh` object inside `tools/call` `params`:

```json
{
  "jsonrpc": "2.0",
  "id": 7,
  "method": "tools/call",
  "params": {
    "name": "devstack_preflight",
    "arguments": {},
    "_meta": {
      "progressToken": "trace-abc-hop-1",
      "mesh": {
        "traceId": "trace-abc",
        "parentSpanId": "span-0",
        "hopCount": 1,
        "maxHops": 12,
        "depth": 1,
        "maxDepth": 4,
        "deadlineMs": 1765500030000,
        "visitedEdges": ["super-cli:super_mesh_run", "devstack-box:devstack_preflight"]
      }
    }
  }
}
```

### Field Definitions

| Field | Type | Description |
| --- | --- | --- |
| `traceId` | `string` | Shared correlation identifier propagated across every hop in a workflow. |
| `parentSpanId` | `string` (optional) | Span identifier of the calling orchestrator step. |
| `hopCount` | `number` | Zero-based count of cross-node tool dispatches executed so far. |
| `maxHops` | `number` | Maximum allowed hops in the workflow (default: `12`). |
| `depth` | `number` | Current recursion / nesting depth. |
| `maxDepth` | `number` | Maximum allowed recursion depth (default: `4`). |
| `deadlineMs` | `number` | Absolute Unix epoch timestamp in milliseconds after which dispatch MUST halt. |
| `visitedEdges` | `string[]` | Ordered list of visited `<node>:<tool>` edges used for cycle detection. |

### Orchestrator Safety Guardrails

1. **Safe Defaults:** `maxHops = 12`, `maxDepth = 4`, `timeoutMs = 30000`.
2. **Fail-Closed Budgets:** Non-positive (`<= 0`), `NaN`, or non-finite budget inputs MUST be rejected immediately before spawning child servers.
3. **Cycle Detection:** Repeating a `<node>:<tool>` edge already present in `visitedEdges` MUST halt dispatch with a structured `CYCLE_DETECTED` error and partial trace.
4. **Prompt Cancellation:** On deadline expiry, budget breach, or caller `AbortSignal`, the orchestrator MUST send `notifications/cancelled` to active child requests and terminate child transports cleanly.

---

## 6. Conformance & Licensing

- All four product repositories MUST pass the shared MCP `2025-03-26` conformance suite in `super-cli`.
- Implementations MUST remain independently installable and buildable with zero cross-repo npm package dependencies, respecting each repository's license (`MIT` for `super-cli`, `devstack-box`, `repostitch`; `AGPL-3.0-or-later` for `hypergit`).
