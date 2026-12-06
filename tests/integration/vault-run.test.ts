import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../src/server/app.js";
import { connectClient, startTestApp } from "../helpers/app.js";
import { testConfig } from "../helpers/config.js";
import { clearSecretValues, isSecretRegistered } from "../../src/server/security/index.js";

describe("vault and the run lifecycle", () => {
  let app: App | undefined;
  afterEach(async () => {
    await app?.shutdown();
    app = undefined;
    clearSecretValues();
  });

  it("stop removes sealed variables and run-scoped credentials; a new app has no values", async () => {
    const config = testConfig();
    app = await startTestApp(config);
    const c = await connectClient(app, { run: false });
    const run = (await c.call("test_run_start", { name: "Vault", suite: "API", mode: "autonomous" })).run as string;
    app.vault.seal(run, "loginToken", "sealed-RUN-TOKEN");
    app.vault.put("http://api.test", "approver", { kind: "bearer", value: "run-scoped-TOKEN", runId: run });
    app.vault.put("http://api.test", "viewer", { kind: "bearer", value: "kept-TOKEN-1" });
    app.runs.control(run, "stop");
    expect(app.vault.isSealed(run, "loginToken")).toBe(false);
    expect(app.vault.status("http://api.test", "approver").state).toBe("missing");
    expect(app.vault.status("http://api.test", "viewer").state).toBe("valid");
    await c.close();
    await app.shutdown();
    expect(isSecretRegistered("kept-TOKEN-1")).toBe(false);
    app = await startTestApp(config);
    expect(app.vault.status("http://api.test", "viewer").state).toBe("missing");
  });
});
