import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, open, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {
  parallelism,
  sendParts,
  putWithRetry,
  UploadWindow,
} from "../scripts/parts.ts";
import { RequestError } from "../scripts/client.ts";
import { validateSession } from "../scripts/submission.ts";

const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const ack = (partNumber: number, b: Buffer) => ({
  partNumber,
  size: b.length,
  etag: "fixture",
  sha256: hash(b),
});

test("406 ordered reads, 51 verified receipts, bounded out-of-order PUTs and one transient retry", async (t) => {
  t.mock.method(console, "error", () => {});
  const dir = await mkdtemp(join(tmpdir(), "okacg-parts-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, "fixture");
  const data = Buffer.from(
    Array.from({ length: 406 * 8 - 3 }, (_, i) => i % 251),
  );
  await writeFile(file, data);
  const input = await open(file, "r");
  const parts = Array.from({ length: 51 }, (_, i) =>
    ack(i + 1, data.subarray(i * 8, i * 8 + 8)),
  );
  const session = {
    assetId: randomUUID(),
    partSize: 8,
    totalParts: 406,
    sha256: hash(data),
    parts,
  };
  let active = 0,
    peak = 0;
  // Hold the first batch until all eight readers start. Otherwise an early
  // simulated 503 can halve the window before a slower disk serves part 59.
  const batch = Promise.withResolvers<void>();
  const deadline = setTimeout(
    () => batch.reject(Error("未启动 8 路分片")),
    5000,
  );
  t.after(() => clearTimeout(deadline));
  const calls: number[] = [];
  try {
    const reused = await sendParts(
      input,
      data.length,
      session,
      validateSession(session, data.length, hash(data)),
      parallelism(),
      async (n, block) => {
        calls.push(n);
        peak = Math.max(++active, peak);
        if (active === 8) {
          clearTimeout(deadline);
          batch.resolve();
        }
        await batch.promise;
        await sleep(n === 52 ? 15 : 1);
        active--;
        if (n === 53 && calls.filter((x) => x === 53).length === 1)
          throw new RequestError(503, "temporary");
        assert.deepEqual(block, data.subarray((n - 1) * 8, n * 8));
        return ack(n, block);
      },
    );
    assert.equal(peak, 8);
    assert.equal(active, 0);
    assert.equal(reused, 51);
    assert.equal(Math.min(...calls), 52);
    assert.equal(new Set(calls).size, 355);
    assert.equal(calls.length, 356);
    const failed: number[] = [];
    await assert.rejects(
      sendParts(input, data.length, session, new Map(), 3, async (n, b) => {
        failed.push(n);
        if (n === 3) throw new RequestError(403, "wrong_grant");
        active++;
        await sleep(60);
        active--;
        return ack(n, b);
      }),
      /wrong_grant/,
    );
    assert.equal(active, 0);
    assert.deepEqual(failed, [1, 2, 3]);
  } finally {
    await input.close();
  }
});

test("reject invalid concurrency, bad receipts and non-retryable HTTP errors", async () => {
  for (const v of ["0", "25", "1.5", ""]) assert.throws(() => parallelism(v));
  for (const code of [400, 401, 403, 409, 413, 422, 200]) {
    let calls = 0;
    await assert.rejects(
      putWithRetry(
        1,
        Buffer.from("a"),
        async () => {
          calls++;
          if (code === 200) return ack(1, Buffer.from("b"));
          throw new RequestError(code, "permanent");
        },
        () => false,
      ),
    );
    assert.equal(calls, 1);
  }
});

test("adaptive throughput probes, backs off, and respects memory and server bounds", () => {
  const mb = 1048576;
  const w = new UploadWindow(parallelism(), 16 * mb, 12);
  let now = 100;
  w.begin(now);
  function window(seconds: number) {
    const count = w.limit;
    for (let i = 0; i < count; i++)
      w.ack(16 * mb, (now += (seconds * 1000) / count));
    return w.limit;
  }
  assert.equal(window(10), 5);
  assert.equal(window(10), 8);
  assert.equal(window(10), 12);
  assert.equal(window(16), 8);
  w.congested(now);
  w.congested(now + 50);
  assert.equal(w.limit, 4);
  assert.equal(new UploadWindow("auto", 16 * mb, 24).ceiling, 16);
  assert.equal(new UploadWindow("auto", 8 * mb, 24).ceiling, 24);
  assert.equal(new UploadWindow(16, 8 * mb, 9).limit, 9);
  const fixed = new UploadWindow(parallelism("16"), 16 * mb);
  fixed.congested(now);
  assert.equal(fixed.limit, 16);
});
test("large auto queues start wider while respecting memory and server caps", () => {
  const mb = 1024 ** 2;
  assert.equal(new UploadWindow("auto", 16 * mb, 16, 400).limit, 8);
  assert.equal(new UploadWindow("auto", 16 * mb, 4, 400).limit, 4);
  assert.equal(new UploadWindow("auto", 64 * mb, 16, 400).limit, 4);
  assert.equal(new UploadWindow("auto", 16 * mb, 16, 7).limit, 3);
  assert.equal(new UploadWindow(2, 16 * mb, 16, 400).limit, 2);
});
