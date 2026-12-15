import { describe, expect, it } from "vitest";
import { WsHub } from "../../src/adapters/web/ws-hub.ts";
import type { TaskEvent, TaskSnapshot } from "../../src/contracts/index.ts";

/**
 * WebSocket Hub：广播只发给订阅了对应任务的客户端，
 * 连接建立后先发快照、再发增量。
 */

function fakeClient() {
  const sent: string[] = [];
  return { sent, send: (data: string) => sent.push(data), close: () => {} };
}

const event = (taskId: string, progress = 10): TaskEvent => ({
  task_id: taskId,
  status: "running",
  stage: "collecting",
  progress,
  message: "搜集",
  at: 1,
});

const snapshot: TaskSnapshot = {
  task_id: "t1",
  status: "running",
  stage: "collecting",
  progress: 40,
  message: "搜集",
  activities: [],
  created_at: 1,
  updated_at: 2,
};

describe("WsHub", () => {
  it("只广播给订阅了该任务的客户端", () => {
    const hub = new WsHub();
    const a = fakeClient();
    const b = fakeClient();
    hub.subscribe("t1", a);
    hub.subscribe("t2", b);

    hub.publish(event("t1"));

    expect(a.sent).toHaveLength(1);
    expect(b.sent).toHaveLength(0);
    expect(JSON.parse(a.sent[0]!)).toMatchObject({ type: "event", data: { task_id: "t1" } });
  });

  it("退订后不再收到事件，房间被清理", () => {
    const hub = new WsHub();
    const client = fakeClient();
    const unsubscribe = hub.subscribe("t1", client);
    expect(hub.clientCount("t1")).toBe(1);

    unsubscribe();
    hub.publish(event("t1"));

    expect(hub.clientCount("t1")).toBe(0);
    expect(client.sent).toHaveLength(0);
  });

  it("快照先行：连接后第一条是 snapshot", () => {
    const hub = new WsHub();
    const client = fakeClient();
    hub.sendSnapshot(client, snapshot);
    expect(JSON.parse(client.sent[0]!)).toMatchObject({ type: "snapshot", data: { task_id: "t1", progress: 40 } });
  });

  it("发送失败的客户端被移出房间", () => {
    const hub = new WsHub();
    const broken = {
      send: () => {
        throw new Error("socket closed");
      },
    };
    hub.subscribe("t1", broken);
    hub.publish(event("t1"));
    expect(hub.clientCount("t1")).toBe(0);
  });
});
