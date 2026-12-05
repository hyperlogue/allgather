import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { startServer } from "../server/index.ts";
import { browserPasskeyLogin, browserSession } from "./browser.ts";
import { fixtureCliLoginProcess, fixtureLoginLink } from "./fixture-auth.ts";

const executable = process.env.ALLGATHER_TEST_BROWSER;
if (!executable) throw new Error("Set ALLGATHER_TEST_BROWSER to Chromium");
const root = mkdtempSync(join(tmpdir(), "allgather-cli-login-ui-"));
const running = await startServer({
  dataDir: join(root, "server"),
  port: 0,
  ownerUrl: "http://localhost:0",
  gitSyncSeconds: 0,
});
let browser: Awaited<ReturnType<typeof browserSession>> | undefined;
try {
  const origin = running.settings.ownerUrl;
  browser = await browserSession(executable);
  const b = browser;
  await b.command("Page.navigate", { url: origin + "/?view=connections" });
  await browserPasskeyLogin(b, await fixtureLoginLink(join(root, "server")));
  await b.until(`document.querySelector('.cli-pairing')?.textContent.includes('allgather login')`);
  const command = process.argv[2]
    ? [resolve(process.argv[2])]
    : [process.execPath, "--no-env-file", resolve("cli/index.ts")];
  let code = "";
  const { out, err, exit } = await fixtureCliLoginProcess(
    [...command, "login", origin, "--no-tower", "--code-stdin", "--json"],
    {
      ...process.env,
      HOME: root,
      XDG_CONFIG_HOME: join(root, "config"),
      XDG_STATE_HOME: join(root, "state"),
      ALLGATHER_CONFIG_DIR: join(root, "cli"),
      ALLGATHER_TOKEN: undefined,
      ALLGATHER_URL: undefined,
    },
    async (_id, url) => {
      await b.command("Page.navigate", { url });
      await b.until(`!!document.querySelector('input[maxlength="160"]')`);
      await b.evaluate(
        `(()=>{const i=document.querySelector('input[maxlength="160"]');i.select();})()`,
      );
      await b.command("Input.insertText", { text: "Remote browser fixture" });
      if (
        await b.evaluate(
          `document.querySelector('[aria-label="Administration access"]').value!=='deny' || document.querySelector('[aria-label="Launch a coding agent on a machine"]').value!=='approval'`,
        )
      )
        throw new Error("CLI login defaults permit unexpected access");
      await b.until(
        `[...document.querySelectorAll('button')].some(b=>b.textContent==='Approve' && !b.disabled)`,
      );
      await b.evaluate(
        `[...document.querySelectorAll('button')].find(b=>b.textContent==='Approve').click()`,
      );
      await b.until(`!!document.querySelector('textarea[aria-label="Approval code"]')`);
      for (const width of [1440, 390]) {
        await b.command("Emulation.setDeviceMetricsOverride", {
          width,
          height: 900,
          deviceScaleFactor: 1,
          mobile: width < 760,
        });
        if (await b.evaluate(`document.documentElement.scrollWidth>innerWidth`))
          throw new Error(`CLI login approval overflows at ${width}`);
      }
      code = await b.evaluate<string>(
        `document.querySelector('textarea[aria-label="Approval code"]').value`,
      );
      return code;
    },
    root,
  );
  if (exit !== 0) throw new Error(`CLI login failed: ${err}`);
  if (!JSON.parse(out).authenticated || (out + err).includes(code))
    throw new Error("CLI login leaked its approval code or did not authenticate");
  await b.command("Page.navigate", { url: origin + "/?view=connections" });
  await b.until(
    `document.querySelector('.registered-clients')?.textContent.includes('Remote browser fixture')`,
  );
  const tokens = JSON.parse(readFileSync(join(root, "cli", "credentials.json"), "utf8"))[origin];
  const grant = running.workspace.one<{ resources: string; permissions: string; scopes: string }>(
    "SELECT resources,permissions,scopes FROM oauth_grants WHERE client_id=?",
    tokens.client_id,
  )!;
  if (
    JSON.parse(grant.scopes).includes("admin") ||
    JSON.parse(grant.resources).project_ids.length ||
    JSON.parse(grant.permissions)["sessions:launch"] !== "approval"
  )
    throw new Error("CLI pairing did not preserve browser-selected access");
  await b.evaluate(
    `window.confirm=()=>true; [...[...document.querySelectorAll('.registered-clients li')].find(row=>row.textContent.includes('Remote browser fixture')).querySelectorAll('button')].find(button=>button.textContent==='Revoke').click()`,
  );
  await b.until(`document.querySelector('.connections').textContent.includes('Revoked')`);
  const denied = await fetch(origin + "/api/operations/projects_list", {
    method: "POST",
    headers: { authorization: `Bearer ${tokens.access_token}`, "content-type": "application/json" },
    body: "{}",
  });
  if (denied.status !== 401) throw new Error("Browser revocation did not retire CLI access");
  console.log(
    "CLI login browser verification passed: CLI-initiated approval page, owner permissions, hidden-code transport, durable confirmation, mobile layout and revocation. Isolated synthetic server.",
  );
} finally {
  await browser?.close();
  await running.stop();
  rmSync(root, { recursive: true, force: true });
}
