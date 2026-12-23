import { createHash } from "node:crypto";
import type { TripRequest } from "../contracts/index.ts";
import type { AgentRunResult } from "../ports/index.ts";
import type { CityResearch } from "./supervisor.ts";

export interface Checkpoint {
  version: 1;
  traceparent?: string;
  identity: string;
  created: number;
  resumes: number;
  usage: { inputTokens: number; outputTokens: number };
  cities: CityResearch[];
  result?: Pick<AgentRunResult, "plan" | "partial">;
}

export interface CheckpointStore {
  load(taskId: string): Checkpoint | undefined;
  save(taskId: string, state: Checkpoint): void;
  clear(taskId: string): void;
}

export function initialState(taskId: string, request: TripRequest): Checkpoint {
  return {
    version: 1, identity: createHash("sha256").update(JSON.stringify([taskId,request])).digest("hex"),
    created: Date.now(), resumes: 0, usage: {inputTokens:0,outputTokens:0}, cities: [],
  };
}

export function validateResume(state: Checkpoint, taskId: string, request: TripRequest) {
  if (state.version !== 1 || state.identity !== initialState(taskId, request).identity)
    throw Error("检查点版本或原始请求不一致");
  if (Date.now() - state.created > 24*3600_000) throw Error("检查点已超过 24 小时，请重新规划");
  if (state.resumes >= 2) throw Error("已达到两次自动恢复上限");
}
