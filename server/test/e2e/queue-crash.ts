import { TaskRuntime } from "../../src/adapters/queue/task-runtime.ts";
import { MemoryManager, InMemoryStore } from "../../src/application/memory-manager.ts";
import { loadConfig } from "../../src/config/index.ts";
import { createLogger, SystemClock } from "../../src/adapters/system.ts";
import { setTimeout as delay } from "node:timers/promises";
const config = loadConfig({ DATA_DIR: process.argv[3] });
const id = process.argv[2]!;
const worker = new TaskRuntime(process.env.TEST_DATABASE_URL!, process.env.TEST_REDIS_URL!, {
  memory: new MemoryManager(new InMemoryStore(), config, new SystemClock(), createLogger("error")),
  agent: {
    async dispose() {},
    async run(options) {
      options.onUsage?.({ inputTokens: 25, outputTokens: 1 });
      options.onCityReady?.({
        city: "苏州",
        days: 1,
        status: "ready",
        candidates: [
          {
            id: "suzhou",
            name: "苏州公园",
            city: "苏州",
            district: "",
            address: "",
            location: { longitude: 120, latitude: 31 },
          },
        ],
      });
      while (true) {
        const row = await worker.tasks.db.query("SELECT checkpoint FROM trip_tasks WHERE id=$1", [id]);
        if (row.rows[0]?.checkpoint?.cities.length === 1) process.exit(73);
        await delay(20);
      }
    },
  },
});
await worker.run(id);
process.exit(1);
