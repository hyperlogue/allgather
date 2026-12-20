import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withFixturePublisher } from "../tests/fixtures/document-publisher.ts";
import { verifyDocBrowser } from "./doc-browser.ts";
import { fixtureLoginLink } from "./fixture-auth.ts";
import { startServer } from "./fixture-server.ts";

const executable = process.env.ALLGATHER_TEST_BROWSER;
if (!executable) throw new Error("Set ALLGATHER_TEST_BROWSER to a Chromium executable");
const dir = mkdtempSync(join(tmpdir(), "allgather-doc-ui-")),
  server = await startServer({
    dataDir: dir,
    port: 0,
    ownerUrl: "http://localhost:0",
    gitSyncSeconds: 0,
  }),
  p = { id: "owner", kind: "owner", inlet: "browser", scopes: ["admin"] } as const;
try {
  const doc = (await withFixturePublisher(
    server.workspace,
    "docs_create",
    { kind: "html", title: `Captured plan ${"a".repeat(96)}`, operation_key: "create" },
    p,
  )) as { id: string };
  const publish = (expectedSeq: number) =>
    withFixturePublisher(
      server.workspace,
      "docs_publish",
      {
        doc_id: doc.id,
        expected_seq: expectedSeq,
        content: {
          kind: "html",
          files: [
            {
              path: "index.html",
              mediaType: "text/html",
              base64: Buffer.from(
                `<h1>A captured plan v${expectedSeq + 1}</h1><p>Keep work and evidence together.</p>`,
              ).toString("base64"),
            },
          ],
        },
        operation_key: `publish-${expectedSeq}`,
      },
      p,
    );
  await publish(0);
  const requestReview = (key: string, body: string) =>
    server.workspace.dispatch(
      "tasks_create",
      {
        operation_key: key,
        title: "Review the captured plan",
        review_doc_id: doc.id,
        reuse_open_review: true,
        assignee: { kind: "owner", id: "owner" },
        body,
      },
      p,
    );
  await requestReview("review-doc", "Check the plan.");
  await verifyDocBrowser(
    executable,
    server.settings.ownerUrl,
    await fixtureLoginLink(dir),
    doc.id,
    async () => {
      await publish(1);
      await requestReview("review-update", "Check the updated evidence.");
    },
  );
  console.log(
    "Doc browser passed: doc-origin preview, runtime handshake, review comment, desktop and mobile.",
  );
} finally {
  await server.stop();
  rmSync(dir, { recursive: true, force: true });
}
