import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createApp } from "../../src/app.ts";
import { loadConfig } from "../../src/config/index.ts";
const context = await createApp({ queueName: process.argv[2], config: loadConfig({ DATA_DIR: process.argv[3] }) });
try {
  const base = await context.app.listen({ host: "127.0.0.1", port: 0 });
  const request = JSON.parse(
    readFileSync(new URL("../../eval/cases/multi-city-2d.json", import.meta.url), "utf8"),
  ).request;
  const submit = (body: unknown) =>
    fetch(base + "/api/trip/plan", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "http-test" },
      body: JSON.stringify(body),
    });
  const a = await submit(request);
  assert.equal(a.status, 200);
  console.log("trace="+a.headers.get("x-trace-id"));
  const id = ((await a.json()) as { task_id: string }).task_id;
  assert.equal(((await (await submit(request)).json()) as { task_id: string }).task_id, id);
  assert.equal((await submit({ ...request, budget_limit: 500 })).status, 409);
  const socket = new WebSocket(base.replace("http:", "ws:") + "/api/trip/ws/" + id);
  try {
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(Error("WebSocket missing terminal event")), 8000);
      socket.onmessage = (message) => {
        if (JSON.parse(String(message.data)).data?.status === "completed") {
          clearTimeout(timeout);
          resolve();
        }
      };
    });
    const response = await fetch(base + "/api/trip/status/" + id);
    const payload = (await response.json()) as { data: { status: string } };
    assert.equal(payload.data.status, "completed");
  } finally {
    socket.close();
  }
} finally {
  await context.close();
}
