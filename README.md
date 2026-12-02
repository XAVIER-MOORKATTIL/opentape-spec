# OpenTape

[![CI](https://github.com/XAVIER-MOORKATTIL/opentape-spec/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/XAVIER-MOORKATTIL/opentape-spec/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/@opentape/cli)](https://www.npmjs.com/package/@opentape/cli)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

**An open, verifiable record format for AI agent execution.** OpenTape records
execution as portable `.tape` files with a SHA-256 integrity chain, then lets
teams verify, replay, and share those records using a lightweight CLI and an
optional registry.

## 30-second quickstart

Install the CLI:

```sh
npm install --global @opentape/cli
```

Record a command, validate the tape, replay its captured output, and (if you
have a registry available) publish it:

```sh
opentape record --out run.tape -- node app.js
opentape verify run.tape
opentape replay run.tape
opentape push run.tape --registry https://registry.example.com
```

The CLI can also be run without a global install using `npx @opentape/cli`.

## How it works

```text
┌───────────────────────┐
│     OpenTape CLI      │
│ record / verify /     │
│ replay / push         │
└───────────┬───────────┘
            │
            ▼
┌──────────────────────────────────────────┐
│ .tape (JSONL)                             │
│ header → event → event → … → footer      │
│      SHA-256 linked integrity chain       │
└──────────────────────┬───────────────────┘
                       │ push
                       ▼
┌──────────────────────────────────────────┐
│      MongoDB Atlas Registry (optional)    │
└──────────────────────────────────────────┘
```

## Why OpenTape?

| Capability | OpenTape | Proprietary agent logs |
| --- | --- | --- |
| Format | Open, documented JSONL specification | Vendor-specific and often opaque |
| Integrity | SHA-256 event chain and Merkle root | Integrity checks vary by vendor |
| Portability | Plain `.tape` files can be stored and shared anywhere | Often tied to a platform or account |
| Verification and replay | Local CLI commands; no registry required | Commonly dependent on vendor services |
| Extensibility | Public specification and optional registry | Controlled by the provider |

## Specification

The complete format, record schemas, canonicalization, and hash rules are
defined in [SPEC.md](SPEC.md).

## License

OpenTape is released under the [MIT License](LICENSE).
