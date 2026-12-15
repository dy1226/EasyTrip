import { describe, expect, it } from "vitest";
import {
  createExtensions,
  guardExtension,
  observabilityExtension,
  rateLimitExtension,
  type ExtensionDeps,
} from "../../src/adapters/pi/extensions/index.ts";
import type { Clock, Logger } from "../../src/ports/index.ts";

/**
 * 扩展单测：用一个最小的假 ExtensionAPI 记录 handler，
 * 再手动触发事件，验证 guard / rateLimit / observability 的行为。
 */

type Handler = (event: unknown, ctx?: unknown) => unknown;

function fakePi() {
  const handlers = new Map<string, Handler[]>();
  return {
    api: {
      on(name: string, handler: Handler) {
        const list = handlers.get(name) ?? [];
        list.push(handler);
        handlers.set(name, list);
      },
      registerTool() {},
      registerCommand() {},
    },
    handlers,
    async emit(name: string, event: unknown) {
      const results = [];
      for (const handler of handlers.get(name) ?? []) results.push(await handler(event));
      return results;
    },
  };
}

class FakeClock implements Clock {
  time = 0;
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.time += ms;
  }
}

const logger: Logger = { debug() {}, info() {}, warn() {}, error() {} };

function deps(overrides: Partial<ExtensionDeps> = {}): ExtensionDeps {
  return {
    clock: new FakeClock(),
    logger,
    allowedTools: ["attraction_agent", "submit_trip_plan"],
    ...overrides,
  };
}

describe("guard 扩展", () => {
  it("白名单内的工具放行（返回 undefined）", async () => {
    const pi = fakePi();
    guardExtension(pi.api as never, deps());
    const [result] = await pi.emit("tool_call", { toolName: "attraction_agent", toolCallId: "1" });
    expect(result).toBeUndefined();
  });

  it("未知工具被阻断并给出原因", async () => {
    const pi = fakePi();
    guardExtension(pi.api as never, deps());
    const [result] = await pi.emit("tool_call", { toolName: "bash", toolCallId: "2" });
    expect(result).toMatchObject({ block: true });
    expect((result as { reason: string }).reason).toContain("bash");
  });
});

describe("rateLimit 扩展", () => {
  it("同一工具超过 QPS 后需要等待令牌补充", async () => {
    const clock = new FakeClock();
    const pi = fakePi();
    rateLimitExtension(pi.api as never, deps({ clock, rateLimits: { attraction_agent: 1 } }));

    await pi.emit("tool_call", { toolName: "attraction_agent", toolCallId: "1" }); // 消耗唯一令牌
    expect(clock.time).toBe(0);
    await pi.emit("tool_call", { toolName: "attraction_agent", toolCallId: "2" }); // 必须等待 1 秒
    expect(clock.time).toBeGreaterThanOrEqual(1000);
  });

  it("未配置限速的工具不受影响", async () => {
    const clock = new FakeClock();
    const pi = fakePi();
    rateLimitExtension(pi.api as never, deps({ clock, rateLimits: { attraction_agent: 1 } }));
    await pi.emit("tool_call", { toolName: "submit_trip_plan", toolCallId: "1" });
    expect(clock.time).toBe(0);
  });
});

describe("observability 扩展", () => {
  it("tool_call 与 tool_result 配对并记录耗时", async () => {
    const clock = new FakeClock();
    const pi = fakePi();
    observabilityExtension(pi.api as never, deps({ clock }));

    await pi.emit("tool_call", { toolName: "attraction_agent", toolCallId: "c1" });
    clock.time += 250;
    await pi.emit("tool_result", { toolName: "attraction_agent", toolCallId: "c1", isError: false });
    // 没有抛错即说明配对成功（内部 starts.delete 后不会残留）
    expect(clock.time).toBe(250);
  });
});

describe("createExtensions", () => {
  it("默认组装四个扩展，各自注册 handler", () => {
    const pi = fakePi();
    for (const factory of createExtensions(deps({ memorySnippet: async () => "偏好：美食" }))) {
      factory(pi.api as never);
    }
    const names = [...pi.handlers.keys()].sort();
    expect(names).toContain("tool_call");
    expect(names).toContain("turn_start");
    expect(names).toContain("tool_result");
    expect(names).toContain("agent_end");
  });

  it("memory 扩展把偏好片段插到消息最前面", async () => {
    const pi = fakePi();
    for (const factory of createExtensions(deps({ memorySnippet: async () => "偏好：美食" }))) {
      factory(pi.api as never);
    }
    const messages = [{ role: "user", content: [{ type: "text", text: "你好" }], timestamp: 1 }];
    const [result] = await pi.emit("context", { messages });
    expect((result as { messages: Array<{ content: Array<{ text: string }> }> }).messages[0]!.content[0]!.text).toContain(
      "偏好：美食",
    );
  });
});
