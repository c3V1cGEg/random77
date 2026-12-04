import { describe, expect, it, vi } from "vitest";
import { OperationScheduler, type OperationSpec } from "../../src/server/execution/scheduler.js";

const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
let n = 0;
function op<T>(run: OperationSpec<T>["run"], extra: Partial<OperationSpec<T>> = {}): OperationSpec<T> {
  return { id: `op_${++n}`, kind: "mutation", label: "test", timeoutMs: 1000, run, ...extra };
}

describe("OperationScheduler", () => {
  it("runs concurrent submissions strictly sequentially in FIFO order", async () => {
    const s = new OperationScheduler();
    const log: string[] = [];
    let running = 0;
    let maxRunning = 0;
    const results = await Promise.all(
      [30, 5, 20, 1, 10].map((ms, i) =>
        s.submit(
          op(async () => {
            running++;
            maxRunning = Math.max(maxRunning, running);
            log.push(`start${i}`);
            await delay(ms);
            log.push(`end${i}`);
            running--;
            return i;
          }),
        ),
      ),
    );
    expect(maxRunning).toBe(1);
    expect(log).toEqual(["start0", "end0", "start1", "end1", "start2", "end2", "start3", "end3", "start4", "end4"]);
    expect(results.map((r) => (r.status === "ok" ? r.value : -1))).toEqual([0, 1, 2, 3, 4]);
  });

  it("checks admission immediately before invocation", async () => {
    const s = new OperationScheduler();
    let open = true;
    const first = s.submit(op(async () => { await delay(20); open = false; return 1; }));
    const second = s.submit(op(async () => 2, { admit: () => (open ? { ok: true } : { ok: false, reason: "PAUSED" }) }));
    expect((await first).status).toBe("ok");
    expect(await second).toEqual({ status: "blocked", reason: "PAUSED" });
  });

  it("reports errors as structured outcomes and continues", async () => {
    const s = new OperationScheduler();
    const a = s.submit(op(async () => { throw new Error("boom"); }));
    const b = s.submit(op(async () => "next"));
    const ra = await a;
    expect(ra.status).toBe("error");
    if (ra.status === "error") expect(ra.error.message).toBe("boom");
    expect((await b).status).toBe("ok");
  });

  it("on timeout answers the caller but keeps the queue blocked until the operation settles", async () => {
    const s = new OperationScheduler();
    const order: string[] = [];
    const slow = s.submit(op(async () => { await delay(80); order.push("slow-settled"); return 1; }, { timeoutMs: 20 }));
    const next = s.submit(op(async () => { order.push("next-started"); return 2; }));
    expect((await slow).status).toBe("timeout");
    expect(order).toEqual([]);
    expect((await next).status).toBe("ok");
    expect(order).toEqual(["slow-settled", "next-started"]);
  });

  it("runs recovery when an operation never settles, then continues", async () => {
    const onStuck = vi.fn(async () => {});
    const s = new OperationScheduler({ settleGraceMs: 30, onStuck });
    const stuck = s.submit(op(() => new Promise(() => {}), { timeoutMs: 10 }));
    const next = s.submit(op(async () => "after"));
    expect((await stuck).status).toBe("timeout");
    expect(await next).toMatchObject({ status: "ok", value: "after" });
    expect(onStuck).toHaveBeenCalledTimes(1);
  });

  it("suspension answers the caller, admits only reserved operations, and releases on settle", async () => {
    const s = new OperationScheduler();
    let release!: () => void;
    const late = vi.fn();
    const trigger = s.submit(
      op(
        (ctx) =>
          new Promise<string>((resolve) => {
            ctx.suspend({ dialog: "d1" }, (o) => o.kind === "dialog");
            release = () => resolve("trigger-done");
          }),
        { onLateSettle: late },
      ),
    );
    const t = await trigger;
    expect(t).toMatchObject({ status: "suspended", info: { dialog: "d1" } });
    expect(s.suspendedOperationId).not.toBeNull();
    expect(await s.submit(op(async () => "unrelated"))).toMatchObject({ status: "blocked", reason: "DIALOG_PENDING" });
    const resolution = await s.submit(op(async () => { release(); return "resolved"; }, { kind: "dialog" }));
    expect(resolution).toMatchObject({ status: "ok", value: "resolved" });
    await s.whenIdle();
    expect(late).toHaveBeenCalledWith({ status: "ok", value: "trigger-done" });
    expect(s.suspendedOperationId).toBeNull();
    expect(await s.submit(op(async () => "after"))).toMatchObject({ status: "ok" });
  });

  it("rejects new and queued work during shutdown after the active operation settles", async () => {
    const s = new OperationScheduler();
    const active = s.submit(op(async () => { await delay(30); return "done"; }));
    const queued = s.submit(op(async () => "never"));
    const shut = s.shutdown(1000);
    expect(await s.submit(op(async () => "late"))).toEqual({ status: "blocked", reason: "SHUTTING_DOWN" });
    expect(await queued).toEqual({ status: "blocked", reason: "SHUTTING_DOWN" });
    expect((await active).status).toBe("ok");
    await shut;
  });
});

describe("suspension settle", () => {
  it("notifies idle waiters when a suspended operation settles later", async () => {
    const s = new OperationScheduler();
    let finish: () => void = () => {};
    const o = await s.submit({ id: "op_a", kind: "mutation", label: "a", timeoutMs: 1000, run: (ctx) => new Promise<void>((r) => { finish = r; ctx.suspend({}, () => false); }) });
    expect(o.status).toBe("suspended");
    let idle = false;
    void s.whenIdle().then(() => (idle = true));
    await new Promise((r) => setTimeout(r, 10));
    expect(idle).toBe(false);
    finish();
    await new Promise((r) => setTimeout(r, 10));
    expect(idle).toBe(true);
    expect(s.suspendedOperationId).toBeNull();
  });
});
