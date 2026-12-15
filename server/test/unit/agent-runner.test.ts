import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadConfig } from "../../src/config/index.ts";
import type { CacheStore, Clock, Logger, MapProvider, ContentSearchProvider } from "../../src/ports/index.ts";
import type { EasyTripExtension } from "../../src/adapters/pi/extensions/index.ts";

/**
 * agent-runner 装配测试：不连真实模型，只验证
 *  - 内联扩展工厂在 noExtensions: true 下仍然被 pi 加载（这是接线的关键前提）；
 *  - MCP/额外工具缺省时 runner 仍能正常构造。
 *
 * 注意：pi SDK 依赖 node:fs 的 globSync（Node 22+）。本机低于 22 时整体跳过，
 * 因此这里用动态 import，保证模块级不会先崩。
 */

const nodeMajor = Number(process.versions.node.split(".")[0]);
const canLoadSdk = nodeMajor >= 22;

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };
const clock: Clock = { now: () => Date.now(), sleep: async () => {} };

const map: MapProvider = {
  name: "fake-map",
  async searchPoi() {
    return "POI";
  },
  async getWeather() {
    return "晴";
  },
  async geocode() {
    return { longitude: 120, latitude: 30 };
  },
};

const content: ContentSearchProvider = {
  name: "fake-content",
  async searchAttractions() {
    return "景点";
  },
};

const cache: CacheStore = {
  async get() {
    return null;
  },
  async set() {},
};

const noopExtension: EasyTripExtension = () => {};

const config = () =>
  loadConfig({
    DATA_DIR: mkdtempSync(join(tmpdir(), "easytrip-runner-")),
    LLM_BASE_URL: "http://127.0.0.1:9/v1",
    LLM_API_KEY: "test",
    LLM_MODEL_ID: "test-model",
  });

describe.skipIf(!canLoadSdk)("PiAgentRunner 装配（需要 Node 22+）", () => {
  it("没有额外工具时也能构造（MCP 不可用不阻塞）", async () => {
    const { PiAgentRunner } = await import("../../src/adapters/pi/agent-runner.ts");
    const runner = new PiAgentRunner({ config: config(), map, content, cache, clock, logger });
    expect(runner).toBeInstanceOf(PiAgentRunner);
  });

  it("内联扩展在 noExtensions:true 下仍被 ResourceLoader 加载", async () => {
    const { DefaultResourceLoader } = await import("@earendil-works/pi-coding-agent");
    const loader = new DefaultResourceLoader({
      cwd: process.cwd(),
      agentDir: mkdtempSync(join(tmpdir(), "easytrip-agent-")),
      noExtensions: true,
      extensionFactories: [noopExtension],
    });
    await loader.reload();
    expect(loader.getExtensions().extensions).toHaveLength(1);
  });

  it("deps 里保存了扩展与额外工具", async () => {
    const { PiAgentRunner } = await import("../../src/adapters/pi/agent-runner.ts");
    const runner = new PiAgentRunner({ config: config(), map, content, cache, clock, logger, extensions: [noopExtension] });
    const deps = (runner as unknown as { deps: { extensions?: EasyTripExtension[]; extraTools?: unknown[] } }).deps;
    expect(deps.extensions).toHaveLength(1);
    expect(deps.extraTools ?? []).toHaveLength(0);
  });
});
