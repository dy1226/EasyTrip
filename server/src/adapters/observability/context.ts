/**
 * 追踪上下文：用 AsyncLocalStorage 让"当前任务的 tracer"沿异步调用链传递。
 *
 * 为什么需要它：MapProvider、工具、agent runner 都是跨任务共享的单例，
 * 但它们只应该把 span 写进"当前任务"的 trace 文件。显式传参要穿透很多层，
 * AsyncLocalStorage 让 `currentTracer()` 在任何深处都能拿到正确实例。
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { Tracer } from "../../ports/index.ts";

const storage = new AsyncLocalStorage<Tracer>();

export function runWithTracer<T>(tracer: Tracer, fn: () => Promise<T> | T): Promise<T> {
  return storage.run(tracer, async () => fn());
}

export function currentTracer(): Tracer | undefined {
  return storage.getStore();
}
