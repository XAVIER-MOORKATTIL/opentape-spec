# OpenTape Specification v1.0 (`.tape` format)

**Status:** Version 1.0.0

An OpenTape file is UTF-8 JSON Lines (JSONL): one JSON object per line, in the
order **header, zero or more events, footer**. Each record MUST be serialized as canonical JSON (JCS) and ends with LF (`0x0A`);
CRLF input may be accepted by readers, but writers MUST emit LF. A file MUST
NOT contain a byte-order mark, blank lines, or bytes after the footer.

## Record schema

All fields shown below are required. Additional fields are not permitted in
version 1.0.0. JSON objects may be nested inside `payload`.

### Header (first line)

| Field | Type | Requirement |
| --- | --- | --- |
| `record_type` | string | Exactly `"header"` |
| `spec_version` | string | Exactly `"1.0.0"` |
| `tape_id` | string | A UUID in its standard hyphenated representation |
| `created_at` | string | RFC 3339 timestamp in UTC, ending in `Z` |
| `command` | string | Command being recorded; empty string is allowed |
| `env_hash` | string | Lowercase 64-character hexadecimal SHA-256 digest of the captured environment object, as defined below |

The captured environment object is a JSON object mapping environment-variable
names to their string values. `env_hash` is SHA-256 of its canonical JSON UTF-8
bytes. The environment object itself is not part of the tape.

### Event (each line between header and footer)

| Field | Type | Requirement |
| --- | --- | --- |
| `record_type` | string | Exactly `"event"` |
| `seq` | integer | 1-based, starts at 1, increases by exactly 1 |
| `type` | string | One of `"stdin"`, `"stdout"`, `"stderr"`, `"http"`, `"mcp_tool"` |
| `payload` | JSON value | The event data; may be any JSON value, including `null` |
| `latency_ms` | integer | Non-negative elapsed milliseconds associated with this event |
| `prev_hash` | string | Lowercase 64-character hexadecimal digest of the preceding chain value |
| `hash` | string | Lowercase 64-character hexadecimal digest of this event, as defined below |

For event 1, `prev_hash` is the header digest. For each later event, it is the
previous event's `hash`. The `payload` is intentionally type-specific: for
example, stream events may use strings, HTTP events may use request/response
objects, and MCP events may use tool-call/result objects. Producers and
consumers MUST preserve the payload JSON value exactly when verifying hashes.

### Footer (last line)

| Field | Type | Requirement |
| --- | --- | --- |
| `record_type` | string | Exactly `"footer"` |
| `total_events` | integer | Non-negative; equals the number of event records |
| `merkle_root` | string | Lowercase 64-character hexadecimal Merkle root of the event hashes |
| `status` | string | One of `"completed"`, `"failed"`, `"interrupted"` |
| `exit_code` | integer or `null` | Process exit code; `null` only when execution was interrupted before an exit code was available |

`completed` requires `exit_code` 0. `failed` requires a non-zero `exit_code`.
`interrupted` requires `exit_code` to be `null`. The footer is not included in
the event hash chain or Merkle tree.

## Canonical JSON and hashes

Every hash input uses **canonical JSON**: apply the JSON Canonicalization Scheme
(JCS, RFC 8785) to the JSON value, encode the result as UTF-8, and include no
whitespace outside strings. JCS sorts object member names lexicographically by
their UTF-16 code units at every depth, uses JSON/ECMAScript string and number
serialization, and does not normalize Unicode. Inputs MUST be valid I-JSON;
in particular, numbers must be finite IEEE-754 values and strings must contain
valid Unicode scalar values. Arrays retain their order. The `.tape` line
terminating LF is **not** part of any hash input.

All digests below are SHA-256, represented as 64 lowercase hexadecimal
characters. `H(x)` means SHA-256 of the byte sequence `x`; `||` means byte
concatenation; `hex(d)` means lowercase hexadecimal encoding of digest bytes.

1. **Header digest:** `header_digest = H(UTF8(JCS(header)))`, where `header`
   is the complete first-line object.
2. **Event hash:** remove only the `hash` member from the event object, then
   compute `event.hash = hex(H(UTF8(JCS(event_without_hash))))`. The
   `prev_hash` member is included in this input. The first event's
   `prev_hash` MUST equal `hex(header_digest)`; subsequent events' `prev_hash`
   MUST equal the previous event's `hash`.
3. **Merkle root:** convert each event hash from hexadecimal to its 32 raw
   digest bytes, then form leaf digests as `H(0x00 || event_hash_bytes)`.
   At each level, combine adjacent digests as `H(0x01 || left || right)`.
   If a level has an odd number of digests, duplicate its final digest as the
   right child. Repeat until one digest remains. For zero events, the root is
   `hex(H(empty byte sequence))`. The footer's `merkle_root` MUST equal this
   root.

### Node.js reference

The following illustrates the hash inputs using Node's built-in crypto module.
`canonicalize` MUST implement JCS (or use a conforming JCS implementation);
plain `JSON.stringify` alone is not sufficient.

```js
const { createHash } = require("node:crypto");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest();
const digestHex = (bytes) => sha256(bytes).toString("hex");
const utf8 = (text) => Buffer.from(text, "utf8");

const headerDigest = digestHex(utf8(canonicalize(header)));
const eventWithoutHash = Object.fromEntries(
  Object.entries(event).filter(([key]) => key !== "hash"),
);
const eventHash = digestHex(utf8(canonicalize(eventWithoutHash)));
```

Implementations in any language MUST produce the same canonical bytes and
digests for the same JSON values. In TypeScript, use the same Node.js API. In
Python, Go, and Rust, use SHA-256 over the UTF-8 canonical JSON bytes and the
raw-byte Merkle construction above; do not hash a hexadecimal digest string
when the formula calls for raw digest bytes.

## Complete example

This two-event tape demonstrates the required record order, chain, and Merkle
root. Hash values are computed according to the rules above.

```jsonl
{"command":"echo hello","created_at":"2026-12-02T08:45:00Z","env_hash":"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","record_type":"header","spec_version":"1.0.0","tape_id":"550e8400-e29b-41d4-a716-446655440000"}
{"hash":"9968cd5e7821eff0d575f72310d0d11212fac7d4296cfd748530f788ff2901a4","latency_ms":2,"payload":"hello\n","prev_hash":"746cc9b7147d875d5f15ff8dacad6e4358f376d96ca4a88a38582c719164b804","record_type":"event","seq":1,"type":"stdout"}
{"hash":"6ebbda461d233090cf7e7cb13685d96145e01f8a737f55333285626a41145751","latency_ms":0,"payload":"","prev_hash":"9968cd5e7821eff0d575f72310d0d11212fac7d4296cfd748530f788ff2901a4","record_type":"event","seq":2,"type":"stderr"}
{"exit_code":0,"merkle_root":"b47fb275736939e35cd5ffe3d2b532e7a311cbd188d70abdf89c42afc63cfe41","record_type":"footer","status":"completed","total_events":2}
```