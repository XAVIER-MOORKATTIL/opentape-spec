import { Schema, model } from "mongoose";
import type { TapeStatus } from "./tape.js";

export interface TapeDocument {
  tape_id: string;
  spec_version: string;
  created_at: string;
  command: string;
  env_hash: string;
  total_events: number;
  merkle_root: string;
  status: TapeStatus;
  exit_code: number | null;
  raw_jsonl: string;
  verified_at: Date;
}

const tapeSchema = new Schema<TapeDocument>({
  tape_id: { type: String, required: true, unique: true, index: true },
  spec_version: { type: String, required: true },
  created_at: { type: String, required: true },
  command: { type: String, required: true },
  env_hash: { type: String, required: true },
  total_events: { type: Number, required: true },
  merkle_root: { type: String, required: true, unique: true, index: true },
  status: { type: String, required: true, enum: ["completed", "failed", "interrupted"] },
  exit_code: { type: Number, default: null },
  raw_jsonl: { type: String, required: true },
  verified_at: { type: Date, required: true },
}, { versionKey: false });

export const TapeModel = model<TapeDocument>("Tape", tapeSchema);
