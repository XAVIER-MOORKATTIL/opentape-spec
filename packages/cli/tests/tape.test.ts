import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SPEC_EXAMPLE = [
  '{"command":"echo hello","created_at":"2026-12-02T08:45:00Z","env_hash":"44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a","record_type":"header","spec_version":"1.0.0","tape_id":"550e8400-e29b-41d4-a716-446655440000"}',
  '{"hash":"9968cd5e7821eff0d575f72310d0d11212fac7d4296cfd748530f788ff2901a4","latency_ms":2,"payload":"hello\\n","prev_hash":"746cc9b7147d875d5f15ff8dacad6e4358f376d96ca4a88a38582c719164b804","record_type":"event","seq":1,"type":"stdout"}',
  '{"hash":"6ebbda461d233090cf7e7cb13685d96145e01f8a737f55333285626a41145751","latency_ms":0,"payload":"","prev_hash":"9968cd5e7821eff0d575f72310d0d11212fac7d4296cfd748530f788ff2901a4","record_type":"event","seq":2,"type":"stderr"}',
  '{"exit_code":0,"merkle_root":"b47fb275736939e35cd5ffe3d2b532e7a311cbd188d70abdf89c42afc63cfe41","record_type":"footer","status":"completed","total_events":2}',
  "",
].join("\n");

const tempDirectories: string[] = [];
const cliPath = resolve("dist/index.js");

function createTempDirectory(): string {
  const directory = mkdtempSync(join(process.cwd(), ".opentape-test-"));
  tempDirectories.push(directory);
  return directory;
}

function runCli(args: string[]) {
  return spawnSync(process.execPath, [cliPath, ...args], { encoding: "utf8" });
}

afterEach(() => {
  for (const directory of tempDirectories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe("OpenTape CLI", () => {
  it("validates the complete example from SPEC.md", () => {
    const directory = createTempDirectory();
    const tapePath = join(directory, "spec-example.tape");
    writeFileSync(tapePath, SPEC_EXAMPLE, "utf8");

    const verified = runCli(["verify", tapePath]);
    expect(verified.status).toBe(0);
    expect(verified.stdout).toContain("Tape verified successfully");
  });

  it("records a real command, verifies it, and replays exact stdout and stderr", () => {
    const directory = createTempDirectory();
    const tapePath = join(directory, "command.tape");
    const output = "OpenTape stdout\n";
    const errorOutput = "OpenTape stderr\n";

    const recorded = runCli([
      "record", "--out", tapePath, "--", process.execPath, "-e",
      `process.stdout.write(${JSON.stringify(output)}); process.stderr.write(${JSON.stringify(errorOutput)});`,
    ]);
    expect(recorded.status).toBe(0);

    const verified = runCli(["verify", tapePath]);
    expect(verified.status).toBe(0);
    expect(verified.stdout).toContain("Tape verified successfully");

    const replayed = runCli(["replay", tapePath]);
    expect(replayed.status).toBe(0);
    expect(replayed.stdout).toBe(output);
    expect(replayed.stderr).toBe(errorOutput);
  });

  it("rejects a one-character modification with exit code 1", () => {
    const directory = createTempDirectory();
    const tapePath = join(directory, "command.tape");
    const recorded = runCli([
      "record", "--out", tapePath, "--", process.execPath, "-e", "process.stdout.write('tamper target');",
    ]);
    expect(recorded.status).toBe(0);

    const original = readFileSync(tapePath, "utf8");
    const altered = original.replace("tamper target", "tamper targEt");
    expect(altered).not.toBe(original);
    writeFileSync(tapePath, altered, "utf8");

    const verified = runCli(["verify", tapePath]);
    expect(verified.status).toBe(1);
    expect(verified.stderr).toContain("Error:");
  });
});
