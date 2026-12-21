import { createHash } from "node:crypto";
import type { FileHandle } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { RequestError } from "./client.ts";
import { confirmed, type validateSession } from "./submission.ts";

export type Concurrency = "auto" | number;
export function parallelism(value?: string): Concurrency {
  if (value === undefined || value === "auto") return "auto";
  if (!/^([1-9]|1\d|2[0-4])$/.test(value))
    throw Error("--concurrency 需要 auto 或 1 至 24 的整数");
  return Number(value);
}

// Observations use successful bytes over wall time, not the sum of overlapping PUT times.
// Reused receipts and failed attempts never contribute to throughput.
export class UploadWindow {
  limit: number;
  readonly ceiling: number;
  readonly adaptive: boolean;
  private start = 0;
  private count = 0;
  private bytes = 0;
  private previous = 0;
  private beforeProbe = 0;
  private hold = 0;
  private reducedAt = -Infinity;
  constructor(mode: Concurrency, partSize: number, server = 16, remaining = 0) {
    if (!Number.isSafeInteger(server) || server < 1)
      throw Error("无效的服务器并发上限");
    this.ceiling = Math.max(
      1,
      Math.min(24, server, Math.floor((256 * 1024 * 1024) / partSize)),
    );
    this.adaptive = mode === "auto";
    // Slow links can take tens of seconds per receipt. Start large queues
    // with more independent requests, still inside both server and RAM limits.
    const initial = remaining >= 24 ? 8 : remaining >= 8 ? 5 : 3;
    this.limit = Math.min(mode === "auto" ? initial : mode, this.ceiling);
  }
  begin(now: number) {
    if (!this.start) this.start = now;
  }
  private reset(now: number) {
    this.start = now;
    this.count = this.bytes = 0;
  }
  congested(now: number) {
    if (!this.adaptive || now - this.reducedAt < 4000) return;
    this.limit = Math.max(1, Math.floor(this.limit / 2));
    this.reducedAt = now;
    this.previous = this.beforeProbe = 0;
    this.hold = 1;
    this.reset(now);
    console.error("临时错误，降低并发至", this.limit);
  }
  ack(bytes: number, now: number) {
    this.bytes += bytes;
    this.count++;
    const ms = now - this.start;
    if (!this.adaptive || ms < 2000 || this.count < this.limit) return;
    const rate = (this.bytes * 1000) / ms / 1048576;
    const old = this.limit;
    if (this.beforeProbe && rate < this.previous * 1.06) {
      this.limit = this.beforeProbe;
      this.hold = 2;
    } else if (this.previous && rate < this.previous * 0.75) {
      this.limit = Math.max(1, Math.floor(old * 0.75));
      this.hold = 1;
    } else if (this.hold > 0) {
      this.hold--;
    } else if (old < this.ceiling) {
      this.limit = Math.min(this.ceiling, Math.ceil(old * 1.5));
    }
    this.beforeProbe = this.limit > old ? old : 0;
    this.previous = rate;
    console.error(
      "已确认",
      rate.toFixed(2),
      "MiB/s，并发",
      old,
      "→",
      this.limit,
    );
    this.reset(now);
  }
}

type Receipt = NonNullable<Parameters<typeof confirmed>[0]>;
type Put = (
  part: number,
  block: Buffer,
  timing: (header: string) => void,
) => Promise<Receipt>;

function transient(error: unknown) {
  if (error instanceof RequestError)
    return [408, 425, 429].includes(error.status) || error.status >= 500;
  return (
    error instanceof Error &&
    (error.name === "TimeoutError" ||
      (error instanceof TypeError && error.message === "fetch failed") ||
      (error instanceof TypeError && error.message === "terminated"))
  );
}

// Retry only an idempotent PUT. A bad receipt, authorization failure or conflict
// must go back to the caller, never into a blind retry of init or complete.
export async function putWithRetry(
  n: number,
  block: Buffer,
  put: Put,
  stopped: () => boolean,
  onRetry?: () => void,
) {
  for (let attempt = 1; ; attempt++) {
    const start = performance.now();
    let timing = "";
    try {
      const part = await put(n, block, (header) => {
        timing = header;
      });
      if (part.partNumber !== n || !confirmed(part, block))
        throw Error("分片未确认 " + n);
      return { elapsed: Math.round(performance.now() - start), timing };
    } catch (error) {
      if (attempt >= 4 || !transient(error) || stopped()) throw error;
      onRetry?.();
      const wait = Math.max(
        error instanceof RequestError ? error.retryAfterMs : 0,
        500 * 2 ** (attempt - 1) + Math.random() * 250,
      );
      if (wait > 60000) throw error;
      console.error("分片", n, "重试", attempt + "/3", Math.round(wait) + "ms");
      await sleep(wait);
      if (stopped()) throw error;
    }
  }
}

export async function sendParts(
  input: FileHandle,
  size: number,
  session: Parameters<typeof validateSession>[0],
  done: ReturnType<typeof validateSession>,
  concurrency: Concurrency,
  put: Put,
) {
  const { partSize, totalParts, sha256 } = session;
  const window = new UploadWindow(
    concurrency,
    partSize,
    session.maxConcurrency,
    totalParts - (session.parts?.length ?? 0),
  );
  console.error(
    "上传并发",
    window.limit,
    window.adaptive ? "自动，上限 " + window.ceiling : "固定",
  );
  const sent = createHash("sha256");
  const active = new Set<Promise<void>>();
  let failed: unknown;
  let reused = 0,
    complete = 0;
  // Read and hash in file order. Only the network requests finish out of order.
  // A rejected worker stops scheduling; drain all started PUTs before closing.
  try {
    for (let n = 1; n <= totalParts; n++) {
      while (!failed && active.size >= window.limit) await Promise.race(active);
      if (failed) break;
      const start = (n - 1) * partSize;
      const block = Buffer.allocUnsafe(Math.min(size - start, partSize));
      const { bytesRead } = await input.read(block, 0, block.length, start);
      if (bytesRead !== block.length) throw Error("读取不完整");
      if (failed) break;
      sent.update(block);
      if (confirmed(done.get(n), block)) {
        reused++;
        complete++;
        continue;
      }
      window.begin(performance.now());
      const task = putWithRetry(
        n,
        block,
        put,
        () => !!failed,
        () => window.congested(performance.now()),
      )
        .then(({ elapsed, timing }) => {
          complete++;
          window.ack(block.length, performance.now());
          console.error(
            complete + "/" + totalParts,
            "分片",
            n,
            elapsed + "ms",
            timing,
          );
        })
        .catch((error) => {
          failed ??= error;
        })
        .finally(() => active.delete(task));
      active.add(task);
    }
  } finally {
    await Promise.all(active);
  }
  if (failed) throw failed;
  if (
    complete !== totalParts ||
    (await input.stat()).size !== size ||
    sent.digest("hex") !== sha256
  )
    throw Error("上传期间原档发生变化");
  return reused;
}
