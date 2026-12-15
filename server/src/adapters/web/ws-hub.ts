/**
 * WebSocket Hub：任务事件广播 + 快照先行。
 *
 * 协议（保持旧版风格，前端已按此实现）：
 *  - 客户端连上 `/api/trip/ws/{taskId}`；
 *  - 服务端先发一条快照（当前状态，不丢历史）；
 *  - 之后只发该任务的增量事件。
 */

import type { TaskEvent, TaskSnapshot } from "../../contracts/index.ts";

type Client = { send(data: string): void; close?(): void };
type Listener = (event: TaskEvent) => void;

const SNAPSHOT_TYPE = "snapshot";
const EVENT_TYPE = "event";

export class WsHub {
  private readonly rooms = new Map<string, Set<Client>>();

  subscribe(taskId: string, client: Client): () => void {
    let room = this.rooms.get(taskId);
    if (!room) {
      room = new Set();
      this.rooms.set(taskId, room);
    }
    room.add(client);
    return () => {
      room!.delete(client);
      if (room!.size === 0) this.rooms.delete(taskId);
    };
  }

  /** 向订阅该任务的客户端推送事件。 */
  publish(event: TaskEvent): void {
    const room = this.rooms.get(event.task_id);
    if (!room || room.size === 0) return;
    const payload = JSON.stringify({ type: EVENT_TYPE, data: event });
    for (const client of room) {
      try {
        client.send(payload);
      } catch {
        room.delete(client);
      }
    }
  }

  /** 快照先行：连接建立后立即补发当前状态。 */
  sendSnapshot(client: Client, snapshot: TaskSnapshot): void {
    client.send(JSON.stringify({ type: SNAPSHOT_TYPE, data: snapshot }));
  }

  /** 异步增量订阅：把 publish 注册为监听器。 */
  asListener(): Listener {
    return (event) => this.publish(event);
  }

  clientCount(taskId: string): number {
    return this.rooms.get(taskId)?.size ?? 0;
  }
}
