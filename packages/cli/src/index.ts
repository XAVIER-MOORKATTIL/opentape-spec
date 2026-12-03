#!/usr/bin/env node
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { resolve } from "node:path";

type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type EventType = "stdin" | "stdout" | "stderr" | "http" | "mcp_tool";
type TapeStatus = "completed" | "failed" | "interrupted";

interface Header {
  record_type: "header";
  spec_version: "1.0.0";
  tape_id: string;
  created_at: string;
  command: string;
  env_hash: string;
}

interface TapeEvent {
  record_type: "event";
  seq: number;
  type: EventType;
  payload: JsonValue;
  latency_ms: number;
  prev_hash: string;
  hash: string;
}

interface Footer {
  record_type: "footer";
  total_events: number;
  merkle_root: string;
  status: TapeStatus;
  exit_code: number | null;
}

type TapeRecord = Header | TapeEvent | Footer;

const HEX_DIGEST = /^[0-9a-f]{64}$/;

export function canonicalize(value: JsonValue): string {
  if (value === null || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "string") {
    assertUnicodeScalarString(value);
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new Error("Canonical JSON cannot contain non-finite numbers");
    }
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalize(item)).join(",")}]`;
  }

  const object = value as { [key: string]: JsonValue };
  const keys = Object.keys(object).sort();
  return `{${keys.map((key) => {
    assertUnicodeScalarString(key);
    return `${JSON.stringify(key)}:${canonicalize(object[key])}`;
  }).join(",")}}`;
}

function assertUnicodeScalarString(value: string): void {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) {
        throw new Error("Canonical JSON strings must contain valid Unicode scalar values");
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      throw new Error("Canonical JSON strings must contain valid Unicode scalar values");
    }
  }
}

function sha256(bytes: Buffer | string): Buffer {
  return createHash("sha256").update(bytes).digest();
}

function digestHex(bytes: Buffer | string): string {
  return sha256(bytes).toString("hex");
}

function merkleRoot(events: TapeEvent[]): string {
  if (events.length === 0) {
    return digestHex(Buffer.alloc(0));
  }

  let level = events.map((event) => sha256(Buffer.concat([
    Buffer.from([0]),
    Buffer.from(event.hash, "hex"),
  ])));
  while (level.length > 1) {
    const next: Buffer[] = [];
    for (let index = 0; index < level.length; index += 2) {
      const left = level[index];
      const right = level[index + 1] ?? left;
      next.push(sha256(Buffer.concat([Buffer.from([1]), left, right])));
    }
    level = next;
  }
  return level[0].toString("hex");
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const actual = Object.keys(value).sort();
  const expectedKeys = expected.slice().sort();
  return actual.length === expectedKeys.length && actual.every((key, index) => key === expectedKeys[index]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function validateTimestamp(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?Z$/.exec(value);
  if (!match || !Number.isFinite(Date.parse(value))) {
    return false;
  }
  const [, yearText, monthText, dayText, hourText, minuteText, secondText] = match;
  const year = Number(yearText);
  const month = Number(monthText);
  const day = Number(dayText);
  const hour = Number(hourText);
  const minute = Number(minuteText);
  const second = Number(secondText);
  const daysInMonth = [31, (year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)) ? 29 : 28,
    31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth
    && hour <= 23 && minute <= 59 && second <= 59;
}

function parseTape(input: Buffer | string): TapeRecord[] {
  const text = Buffer.isBuffer(input) ? input.toString("utf8") : input;
  if (text.startsWith("\uFEFF")) {
    throw new Error("Tape must not contain a byte-order mark");
  }
  if (Buffer.isBuffer(input) && !Buffer.from(text, "utf8").equals(input)) {
    throw new Error("Tape must be valid UTF-8");
  }
  if (!text.endsWith("\n")) {
    throw new Error("Tape must end each record with LF");
  }

  const lines = text.slice(0, -1).split("\n").map((line) => line.endsWith("\r") ? line.slice(0, -1) : line);
  if (lines.some((line) => line.length === 0)) {
    throw new Error("Tape must not contain blank lines");
  }

  const records = lines.map((line, index) => {
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      throw new Error(`Invalid JSON on line ${index + 1}`);
    }
    if (!isRecord(value)) {
      throw new Error(`Line ${index + 1} must contain a JSON object`);
    }
    let canonical: string;
    try {
      canonical = canonicalize(value as { [key: string]: JsonValue });
    } catch (error) {
      throw new Error(`Invalid JSON value on line ${index + 1}: ${errorMessage(error)}`);
    }
    if (line !== canonical) {
      throw new Error(`Line ${index + 1} is not canonical JSON`);
    }
    return value;
  });

  if (records.length < 2) {
    throw new Error("Tape must contain a header and footer");
  }
  return validateRecords(records);
}

function validateRecords(records: Record<string, unknown>[]): TapeRecord[] {
  const header = records[0];
  if (!hasExactKeys(header, ["record_type", "spec_version", "tape_id", "created_at", "command", "env_hash"])
    || header.record_type !== "header"
    || header.spec_version !== "1.0.0"
    || typeof header.tape_id !== "string"
    || !/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(header.tape_id)
    || !validateTimestamp(header.created_at)
    || typeof header.command !== "string"
    || typeof header.env_hash !== "string"
    || !HEX_DIGEST.test(header.env_hash)) {
    throw new Error("Invalid tape header");
  }

  const footerValue = records[records.length - 1];
  const eventValues = records.slice(1, -1);
  const events: TapeEvent[] = [];
  let previousHash = digestHex(canonicalize(header as unknown as JsonValue));
  for (let index = 0; index < eventValues.length; index += 1) {
    const event = eventValues[index];
    if (!hasExactKeys(event, ["record_type", "seq", "type", "payload", "latency_ms", "prev_hash", "hash"])
      || event.record_type !== "event"
      || event.seq !== index + 1 || !isSafeInteger(event.seq)
      || !["stdin", "stdout", "stderr", "http", "mcp_tool"].includes(String(event.type))
      || !isSafeInteger(event.latency_ms) || event.latency_ms < 0
      || typeof event.prev_hash !== "string" || !HEX_DIGEST.test(event.prev_hash)
      || typeof event.hash !== "string" || !HEX_DIGEST.test(event.hash)
      || !Object.prototype.hasOwnProperty.call(event, "payload")) {
      throw new Error(`Invalid event at sequence ${index + 1}`);
    }
    if (event.prev_hash !== previousHash) {
      throw new Error(`Hash chain mismatch at event ${index + 1}`);
    }
    const { hash: _hash, ...eventWithoutHash } = event;
    const expectedHash = digestHex(canonicalize(eventWithoutHash as { [key: string]: JsonValue }));
    if (event.hash !== expectedHash) {
      throw new Error(`Hash mismatch at event ${index + 1}`);
    }
    previousHash = event.hash;
    events.push(event as unknown as TapeEvent);
  }

  if (!hasExactKeys(footerValue, ["record_type", "total_events", "merkle_root", "status", "exit_code"])
    || footerValue.record_type !== "footer"
    || !isSafeInteger(footerValue.total_events)
    || footerValue.total_events !== events.length
    || typeof footerValue.merkle_root !== "string"
    || !HEX_DIGEST.test(footerValue.merkle_root)
    || !["completed", "failed", "interrupted"].includes(String(footerValue.status))
    || !(footerValue.exit_code === null || isSafeInteger(footerValue.exit_code))) {
    throw new Error("Invalid tape footer");
  }
  if (footerValue.merkle_root !== merkleRoot(events)) {
    throw new Error("Merkle root mismatch");
  }
  if ((footerValue.status === "completed" && footerValue.exit_code !== 0)
    || (footerValue.status === "failed" && (footerValue.exit_code === null || footerValue.exit_code === 0))
    || (footerValue.status === "interrupted" && footerValue.exit_code !== null)) {
    throw new Error("Footer status and exit code do not agree");
  }

  return records as unknown as TapeRecord[];
}

export function validateTape(input: Buffer | string): TapeRecord[] {
  return parseTape(input);
}

function createTapeEvent(
  seq: number,
  type: EventType,
  payload: JsonValue,
  latencyMs: number,
  prevHash: string,
): TapeEvent {
  const withoutHash = {
    record_type: "event" as const,
    seq,
    type,
    payload,
    latency_ms: latencyMs,
    prev_hash: prevHash,
  };
  return { ...withoutHash, hash: digestHex(canonicalize(withoutHash)) };
}

function serializeTape(records: TapeRecord[]): string {
  return `${records.map((record) => canonicalize(record as unknown as JsonValue)).join("\n")}\n`;
}

async function recordCommand(outputPath: string, command: string, args: string[]): Promise<number> {
  const environment: { [key: string]: JsonValue } = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) {
      environment[key] = value;
    }
  }
  const header: Header = {
    record_type: "header",
    spec_version: "1.0.0",
    tape_id: randomUUID(),
    created_at: new Date().toISOString(),
    command: [command, ...args].join(" "),
    env_hash: digestHex(canonicalize(environment)),
  };
  let previousHash = digestHex(canonicalize(header as unknown as JsonValue));
  let lastEventAt = Date.now();
  const events: TapeEvent[] = [];
  const seen = new Set<EventType>();
  const addEvent = (type: "stdout" | "stderr", payload: string): void => {
    const now = Date.now();
    const event = createTapeEvent(events.length + 1, type, payload, Math.max(0, now - lastEventAt), previousHash);
    events.push(event);
    previousHash = event.hash;
    lastEventAt = now;
    seen.add(type);
  };

  const child = spawn(command, args, { stdio: ["inherit", "pipe", "pipe"] });
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => addEvent("stdout", chunk));
  child.stderr.on("data", (chunk: string) => addEvent("stderr", chunk));

  let spawnError: Error | undefined;
  child.on("error", (error) => {
    spawnError = error;
  });

  const result = await new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
    child.on("close", (code, signal) => resolveClose({ code, signal }));
  });

  if (spawnError) {
    addEvent("stderr", `${spawnError.message}\n`);
  }
  if (!seen.has("stdout")) {
    addEvent("stdout", "");
  }
  if (!seen.has("stderr")) {
    addEvent("stderr", "");
  }

  const exitCode = spawnError ? 1 : result.code;
  const status: TapeStatus = exitCode === null
    ? "interrupted"
    : exitCode === 0 ? "completed" : "failed";
  const footer: Footer = {
    record_type: "footer",
    total_events: events.length,
    merkle_root: merkleRoot(events),
    status,
    exit_code: exitCode,
  };

  writeFileSync(resolve(outputPath), serializeTape([header, ...events, footer]), "utf8");
  if (spawnError) {
    process.stderr.write(`${spawnError.message}\n`);
  }
  return exitCode ?? 1;
}

function replayTape(records: TapeRecord[]): number {
  const footer = records[records.length - 1] as Footer;
  for (const record of records.slice(1, -1) as TapeEvent[]) {
    if (record.type === "stdout" || record.type === "stderr") {
      if (typeof record.payload !== "string") {
        throw new Error(`Cannot replay non-string ${record.type} payload at event ${record.seq}`);
      }
      (record.type === "stdout" ? process.stdout : process.stderr).write(record.payload);
    }
  }
  return footer.exit_code ?? 1;
}

function postTape(tapeUrl: URL, tape: Buffer): Promise<number> {
  const transport = tapeUrl.protocol === "https:" ? https : http;
  return new Promise((resolveRequest, rejectRequest) => {
    const request = transport.request(tapeUrl, {
      method: "POST",
      headers: {
        "content-type": "application/x-ndjson",
        "content-length": tape.length,
      },
    }, (response) => {
      response.resume();
      response.on("end", () => {
        const statusCode = response.statusCode ?? 0;
        if (statusCode < 200 || statusCode >= 300) {
          rejectRequest(new Error(`Registry returned HTTP ${statusCode}`));
          return;
        }
        resolveRequest(statusCode);
      });
    });
    request.on("error", rejectRequest);
    request.end(tape);
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function usage(): string {
  return [
    "Usage:",
    "  opentape record --out <file.tape> -- <command> [args...]",
    "  opentape verify <file.tape>",
    "  opentape replay <file.tape>",
    "  opentape push <file.tape> [--registry <url>]",
  ].join("\n");
}

async function main(argv: string[]): Promise<number> {
  const [operation, ...args] = argv;
  if (operation === "record") {
    const outIndex = args.indexOf("--out");
    const separatorIndex = args.indexOf("--");
    if (outIndex < 0 || !args[outIndex + 1] || separatorIndex < 0 || separatorIndex >= args.length - 1) {
      throw new Error(usage());
    }
    const commandArgs = args.slice(separatorIndex + 1);
    return recordCommand(args[outIndex + 1], commandArgs[0], commandArgs.slice(1));
  }
  if (operation === "verify") {
    if (args.length !== 1) {
      throw new Error(usage());
    }
    validateTape(readFileSync(resolve(args[0])));
    process.stdout.write("Tape verified successfully\n");
    return 0;
  }
  if (operation === "replay") {
    if (args.length !== 1) {
      throw new Error(usage());
    }
    return replayTape(validateTape(readFileSync(resolve(args[0]))));
  }
  if (operation === "push") {
    if (args.length < 1 || args.length > 3) {
      throw new Error(usage());
    }
    const tapePath = args[0];
    let registry = process.env.OPENTAPE_REGISTRY || "https://opentape-registry.onrender.com";
    if (args.length > 1) {
      if (args.length !== 3 || args[1] !== "--registry") {
        throw new Error(usage());
      }
      registry = args[2];
    }
    const tape = readFileSync(resolve(tapePath));
    validateTape(tape);
    const target = new URL(`${registry.replace(/\/+$/, "")}/api/tapes`);
    if (target.protocol !== "http:" && target.protocol !== "https:") {
      throw new Error("Registry URL must use HTTP or HTTPS");
    }
    const statusCode = await postTape(target, tape);
    process.stdout.write(`Tape pushed successfully (HTTP ${statusCode})\n`);
    return 0;
  }
  throw new Error(usage());
}

main(process.argv.slice(2)).then((code) => {
  process.exitCode = code;
}).catch((error: unknown) => {
  process.stderr.write(`Error: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});

