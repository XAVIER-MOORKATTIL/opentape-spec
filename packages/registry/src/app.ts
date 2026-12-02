import { readFile } from "node:fs/promises";
import { resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import express, { type ErrorRequestHandler, type Request, type Response } from "express";
import mongoose from "mongoose";
import { TapeModel, type TapeDocument } from "./model.js";
import { validateTape } from "./tape.js";

const moduleDirectory = dirname(fileURLToPath(import.meta.url));
const publicDirectory = resolve(moduleDirectory, "../public");
const MAX_TAPE_SIZE = "10mb";

function tapeUrls(request: Request, tapeId: string): { url: string; badge_url: string } {
  const origin = `${request.protocol}://${request.get("host")}`;
  return {
    url: new URL(`/api/tapes/${encodeURIComponent(tapeId)}`, origin).toString(),
    badge_url: new URL(`/badge/${encodeURIComponent(tapeId)}.svg`, origin).toString(),
  };
}

function metadata(tape: TapeDocument, request: Request) {
  return {
    tape_id: tape.tape_id,
    spec_version: tape.spec_version,
    created_at: tape.created_at,
    command: tape.command,
    env_hash: tape.env_hash,
    total_events: tape.total_events,
    merkle_root: tape.merkle_root,
    status: tape.status,
    exit_code: tape.exit_code,
    verified_at: tape.verified_at,
    ...tapeUrls(request, tape.tape_id),
  };
}

export function createApp() {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.raw({ type: ["text/plain", "application/x-ndjson"], limit: MAX_TAPE_SIZE }));
  app.use(express.json({ limit: MAX_TAPE_SIZE }));

  app.get("/", async (_request, response, next) => {
    try {
      response.type("html").send(await readFile(resolve(publicDirectory, "index.html"), "utf8"));
    } catch (error) {
      next(error);
    }
  });

  app.post("/api/tapes", async (request, response) => {
    let rawJsonl: string;
    if (Buffer.isBuffer(request.body)) {
      rawJsonl = request.body.toString("utf8");
      if (!Buffer.from(rawJsonl, "utf8").equals(request.body)) {
        response.status(400).json({ error: "Tape must be valid UTF-8" });
        return;
      }
    } else if (request.body !== null && typeof request.body === "object"
      && typeof request.body.raw_jsonl === "string"
      && Object.keys(request.body).length === 1) {
      rawJsonl = request.body.raw_jsonl;
    } else {
      response.status(400).json({ error: "Send raw JSONL or a JSON object containing raw_jsonl" });
      return;
    }

    let records;
    try {
      records = validateTape(rawJsonl);
    } catch (error) {
      response.status(400).json({ error: error instanceof Error ? error.message : "Invalid tape" });
      return;
    }

    const header = records[0];
    const footer = records[records.length - 1];
    if (header.record_type !== "header" || footer.record_type !== "footer") {
      response.status(400).json({ error: "Tape must contain a header and footer" });
      return;
    }
    const canonicalJsonl = rawJsonl.replace(/\r\n/g, "\n");
    try {
      const tape = await TapeModel.create({
        tape_id: header.tape_id,
        spec_version: header.spec_version,
        created_at: header.created_at,
        command: header.command,
        env_hash: header.env_hash,
        total_events: footer.total_events,
        merkle_root: footer.merkle_root,
        status: footer.status,
        exit_code: footer.exit_code,
        raw_jsonl: canonicalJsonl,
        verified_at: new Date(),
      });
      response.status(201).json({
        tape_id: tape.tape_id,
        merkle_root: tape.merkle_root,
        ...tapeUrls(request, tape.tape_id),
      });
    } catch (error) {
      if (isDuplicateKeyError(error)) {
        response.status(409).json({ error: "A tape with this tape_id or merkle_root is already registered" });
        return;
      }
      response.status(500).json({ error: "Unable to save tape" });
    }
  });

  app.get("/api/tapes", async (request, response) => {
    try {
      const tapes = await TapeModel.find({ verified_at: { $ne: null } })
        .sort({ verified_at: -1 })
        .limit(50)
        .lean<TapeDocument[]>();
      response.json(tapes.map((tape) => metadata(tape, request)));
    } catch {
      response.status(500).json({ error: "Unable to list tapes" });
    }
  });

  app.get("/api/tapes/:tapeId", async (request, response) => {
    try {
      const tape = await TapeModel.findOne({
        tape_id: request.params.tapeId,
        verified_at: { $ne: null },
      }).lean<TapeDocument>();
      if (!tape) {
        response.status(404).json({ error: "Verified tape not found" });
        return;
      }
      response.json({ ...metadata(tape, request), raw_jsonl: tape.raw_jsonl });
    } catch {
      response.status(500).json({ error: "Unable to retrieve tape" });
    }
  });

  app.get("/badge/:tapeId.svg", async (request, response) => {
    try {
      const exists = await TapeModel.exists({
        tape_id: request.params.tapeId,
        verified_at: { $ne: null },
      });
      const verified = exists !== null;
      const label = verified ? "Verified SHA-256" : "Unverified";
      const color = verified ? "#238636" : "#b62324";
      const valueWidth = verified ? 126 : 83;
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${valueWidth + 95}" height="20" role="img" aria-label="OpenTape | ${label}"><title>OpenTape | ${label}</title><linearGradient id="a" x2="0" y2="100%"><stop offset="0" stop-color="#bbb" stop-opacity=".1"/><stop offset="1" stop-opacity=".1"/></linearGradient><clipPath id="b"><rect width="${valueWidth + 95}" height="20" rx="3"/></clipPath><g clip-path="url(#b)"><path fill="#333" d="M0 0h95v20H0z"/><path fill="${color}" d="M95 0h${valueWidth}v20H95z"/><path fill="url(#a)" d="M0 0h${valueWidth + 95}v20H0z"/></g><g fill="#fff" text-anchor="middle" font-family="Verdana,Geneva,sans-serif" font-size="11"><text x="47.5" y="14">OpenTape</text><text x="${95 + valueWidth / 2}" y="14">${label}</text></g></svg>`;
      response.set("Cache-Control", "public, max-age=60");
      response.type("image/svg+xml").send(svg);
    } catch {
      response.status(500).type("text/plain").send("Unable to render badge");
    }
  });

  app.use(((error: unknown, _request: Request, response: Response, _next: (error?: unknown) => void) => {
    if (error instanceof Error && "type" in error && error.type === "entity.too.large") {
      response.status(413).json({ error: "Tape exceeds the 10 MB limit" });
      return;
    }
    if (error instanceof SyntaxError) {
      response.status(400).json({ error: "Invalid JSON request body" });
      return;
    }
    response.status(500).json({ error: "Internal server error" });
  }) as ErrorRequestHandler);
  return app;
}

function isDuplicateKeyError(error: unknown): error is { code: number } {
  return error !== null && typeof error === "object" && "code" in error && error.code === 11000;
}

export async function connectDatabase(uri: string): Promise<void> {
  await mongoose.connect(uri);
}
