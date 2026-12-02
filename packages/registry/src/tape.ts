import { createHash } from "node:crypto";

export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type EventType = "stdin" | "stdout" | "stderr" | "http" | "mcp_tool";
export type TapeStatus = "completed" | "failed" | "interrupted";

export interface TapeHeader {
  record_type: "header";
  spec_version: "1.0.0";
  tape_id: string;
  created_at: string;
  command: string;
  env_hash: string;
}

export interface TapeEvent {
  record_type: "event";
  seq: number;
  type: EventType;
  payload: JsonValue;
  latency_ms: number;
  prev_hash: string;
  hash: string;
}

export interface TapeFooter {
  record_type: "footer";
  total_events: number;
  merkle_root: string;
  status: TapeStatus;
  exit_code: number | null;
}

export type TapeRecord = TapeHeader | TapeEvent | TapeFooter;

const HEX_DIGEST = /^[0-9a-f]{64}$/;
const UUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;
const EVENT_TYPES = new Set<EventType>(["stdin", "stdout", "stderr", "http", "mcp_tool"]);
const FOOTER_STATUSES = new Set<TapeStatus>(["completed", "failed", "interrupted"]);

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function hasExactKeys(value: Record<string, unknown>, expected: string[]): boolean {
  const actual = Object.keys(value).sort();
  const expectedKeys = expected.slice().sort();
  return actual.length === expectedKeys.length
    && actual.every((key, index) => key === expectedKeys[index]);
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

function isValidTimestamp(value: unknown): value is string {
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
  const daysInMonth = [
    31,
    year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0) ? 29 : 28,
    31, 30, 31, 30, 31, 31, 30, 31, 30, 31,
  ][month - 1];
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth
    && hour <= 23 && minute <= 59 && second <= 59;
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

function validateRecords(records: Record<string, unknown>[]): TapeRecord[] {
  const header = records[0];
  if (!hasExactKeys(header, ["record_type", "spec_version", "tape_id", "created_at", "command", "env_hash"])
    || header.record_type !== "header"
    || header.spec_version !== "1.0.0"
    || typeof header.tape_id !== "string"
    || !UUID.test(header.tape_id)
    || !isValidTimestamp(header.created_at)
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
      || event.seq !== index + 1
      || !isSafeInteger(event.seq)
      || typeof event.type !== "string"
      || !EVENT_TYPES.has(event.type as EventType)
      || !isSafeInteger(event.latency_ms)
      || event.latency_ms < 0
      || typeof event.prev_hash !== "string"
      || !HEX_DIGEST.test(event.prev_hash)
      || typeof event.hash !== "string"
      || !HEX_DIGEST.test(event.hash)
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
    || typeof footerValue.status !== "string"
    || !FOOTER_STATUSES.has(footerValue.status as TapeStatus)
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
  let text: string;
  if (Buffer.isBuffer(input)) {
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(input);
    } catch {
      throw new Error("Tape must be valid UTF-8");
    }
  } else {
    text = input;
  }

  if (text.startsWith("\uFEFF")) {
    throw new Error("Tape must not contain a byte-order mark");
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
