import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { MongoMemoryServer } from "mongodb-memory-server";
import mongoose from "mongoose";
import { createApp } from "../src/app.js";
import { TapeModel } from "../src/model.js";

const SPEC_EXAMPLE = [
  '{"command":"echo hello","created_at":"2026-12-02T08:45:00Z","env_hash":"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","record_type":"header","spec_version":"1.0.0","tape_id":"550e8400-e29b-41d4-a716-446655440000"}',
  '{"hash":"9968cd5e7821eff0d575f72310d0d11212fac7d4296cfd748530f788ff2901a4","latency_ms":2,"payload":"hello\\n","prev_hash":"746cc9b7147d875d5f15ff8dacad6e4358f376d96ca4a88a38582c719164b804","record_type":"event","seq":1,"type":"stdout"}',
  '{"hash":"6ebbda461d233090cf7e7cb13685d96145e01f8a737f55333285626a41145751","latency_ms":0,"payload":"","prev_hash":"9968cd5e7821eff0d575f72310d0d11212fac7d4296cfd748530f788ff2901a4","record_type":"event","seq":2,"type":"stderr"}',
  '{"exit_code":0,"merkle_root":"b47fb275736939e35cd5ffe3d2b532e7a311cbd188d70abdf89c42afc63cfe41","record_type":"footer","status":"completed","total_events":2}',
  "",
].join("\n");

const app = createApp();
let mongoServer: MongoMemoryServer;

beforeAll(async () => {
  mongoServer = await MongoMemoryServer.create({ instance: { launchTimeout: 60_000 } });
  await mongoose.connect(mongoServer.getUri());
  await TapeModel.init();
}, 120_000);

afterEach(async () => {
  await TapeModel.deleteMany({});
});

afterAll(async () => {
  await mongoose.disconnect();
  if (mongoServer) {
    await mongoServer.stop();
  }
});

describe("OpenTape Registry", () => {
  it("serves the static tape explorer at the root", async () => {
    const response = await request(app).get("/").expect(200).expect("Content-Type", /text\/html/);
    expect(response.text).toContain("OpenTape Registry");
    expect(response.text).toContain("crypto.subtle.digest");
  });

  it("accepts and stores a valid tape", async () => {
    const response = await request(app)
      .post("/api/tapes")
      .set("Content-Type", "application/x-ndjson")
      .send(SPEC_EXAMPLE);

    expect(response.status).toBe(201);
    expect(response.body).toMatchObject({
      tape_id: "550e8400-e29b-41d4-a716-446655440000",
      merkle_root: "b47fb275736939e35cd5ffe3d2b532e7a311cbd188d70abdf89c42afc63cfe41",
    });
    expect(response.body.url).toContain("/api/tapes/550e8400-e29b-41d4-a716-446655440000");
    expect(response.body.badge_url).toContain("/badge/550e8400-e29b-41d4-a716-446655440000.svg");
  });

  it("accepts JSON requests containing raw_jsonl", async () => {
    const response = await request(app)
      .post("/api/tapes")
      .send({ raw_jsonl: SPEC_EXAMPLE });

    expect(response.status).toBe(201);
    expect(response.body.tape_id).toBe("550e8400-e29b-41d4-a716-446655440000");
  });

  it("rejects a tampered event with 400", async () => {
    const tampered = SPEC_EXAMPLE.replace("hello\\n", "hell0\\n");
    const response = await request(app)
      .post("/api/tapes")
      .set("Content-Type", "text/plain")
      .send(tampered);

    expect(response.status).toBe(400);
    expect(response.body.error).toBeTruthy();
  });

  it("returns verified tape metadata in the list and the full tape on retrieval", async () => {
    await request(app)
      .post("/api/tapes")
      .set("Content-Type", "application/x-ndjson")
      .send(SPEC_EXAMPLE)
      .expect(201);

    const list = await request(app).get("/api/tapes").expect(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0]).not.toHaveProperty("raw_jsonl");
    expect(list.body[0].merkle_root).toBe("b47fb275736939e35cd5ffe3d2b532e7a311cbd188d70abdf89c42afc63cfe41");

    const retrieved = await request(app)
      .get("/api/tapes/550e8400-e29b-41d4-a716-446655440000")
      .expect(200);
    expect(retrieved.body.raw_jsonl).toBe(SPEC_EXAMPLE);
    expect(retrieved.body.total_events).toBe(2);
  });

  it("renders a green verified badge and a red unverified badge", async () => {
    await request(app)
      .post("/api/tapes")
      .set("Content-Type", "application/x-ndjson")
      .send(SPEC_EXAMPLE)
      .expect(201);

    const verified = await request(app)
      .get("/badge/550e8400-e29b-41d4-a716-446655440000.svg")
      .expect(200)
      .expect("Content-Type", /image\/svg\+xml/);
    const verifiedSvg = verified.body.toString("utf8");
    expect(verifiedSvg).toContain("Verified SHA-256");
    expect(verifiedSvg).toContain("#238636");

    const missing = await request(app)
      .get("/badge/00000000-0000-0000-0000-000000000000.svg")
      .expect(200);
    const missingSvg = missing.body.toString("utf8");
    expect(missingSvg).toContain("Unverified");
    expect(missingSvg).toContain("#b62324");
  });
});
