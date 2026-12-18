import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocDetail, DocThread, DocWatcher } from "../shared/docs.ts";
import { DocAgentProvider, DocAgentsButton } from "../web/doc/components/DocHandoffButton.tsx";
import type { DocRecipient } from "../web/doc/handoff-request.ts";

function renderAgents(
  sessions: (string | null)[],
  reviewActivity?: DocDetail["reviewActivity"],
  recipients: DocRecipient[] = [],
  watchers: DocWatcher[] = [],
) {
  const client = new QueryClient();
  client.setQueryData(["doc-recipients", "doc", 1], recipients);
  const timestamp = "2026-01-01T00:00:00Z";
  const threads = sessions.map(
    (sessionId, index): DocThread => ({
      id: String(index),
      docId: "doc",
      status: "open",
      target: { kind: "doc" },
      statusUnsent: false,
      createdAt: timestamp,
      updatedAt: timestamp,
      comments: [],
      claim: sessionId
        ? {
            threadId: String(index),
            sessionId,
            claimedAt: timestamp,
            renewedAt: timestamp,
            expiresAt: "2026-01-01T01:00:00Z",
          }
        : null,
    }),
  );
  return renderToStaticMarkup(
    <QueryClientProvider client={client}>
      <DocAgentProvider doc="doc" latestSeq={1}>
        <DocAgentsButton
          detail={{ threads, reviewActivity, agentLabels: { first: "Atlas" } }}
          watchers={watchers}
        />
      </DocAgentProvider>
    </QueryClientProvider>,
  );
}

test("a connected watch indicates readiness without showing review activity", () => {
  const watcher = {
    session_id: "first",
    label: "Atlas",
    selected: true,
    ready: true,
    direct_push: false,
  };
  const watching = renderAgents([], [], [watcher]);
  expect(watching).toContain('data-agent-ready="true"');
  expect(watching).toContain('aria-description="Watching · Atlas"');
  expect(watching).not.toContain("data-agent-working");
  expect(renderAgents([], [], [{ ...watcher, ready: false }])).not.toContain("data-agent-ready");
  expect(renderAgents(["first"], [], [watcher])).toContain('data-agent-working="true"');
});

test("a disconnected listener is named without a ready or working indicator", () => {
  const offline = renderAgents(
    [],
    [],
    [],
    [
      {
        id: "listener",
        kind: "listen",
        label: "Atlas",
        actor: { role: "agent", sessionId: "first" },
        connectionState: "disconnected",
        connectedAt: "2026-01-01T00:00:00Z",
        error: "Session offline",
      },
    ],
  );
  expect(offline).toContain('aria-description="Unavailable · Atlas"');
  expect(offline).not.toContain("data-agent-ready");
  expect(offline).not.toContain("data-agent-working");
});

test("the Agents button keeps its icon and describes claimed threads", () => {
  const idle = renderAgents([null]);
  expect(idle).toContain('title="Agents"');
  expect(idle).not.toContain("data-agent-working");
  const active = renderAgents(["first", null, "first", "second"]);
  expect(active).toContain('aria-label="Agents"');
  expect(active).toContain('data-agent-working="true"');
  expect(active).toContain('title="Agents\nAgents working on 3 threads\nAtlas, second"');
  expect(active).toContain('aria-description="Agents working on 3 threads\nAtlas, second"');
  expect(renderAgents(["first"])).toContain('aria-description="Agent working on 1 thread\nAtlas"');
  const icons = /<svg.*?<\/svg>/gs;
  expect(idle.match(icons)).toHaveLength(1);
  expect(active.match(icons)).toEqual(idle.match(icons));
});

test("fetching comments activates the Agents button without a claim", () => {
  const active = renderAgents([null], [{ sessionId: "first", threadIds: ["0"] }]);
  expect(active).toContain('data-agent-working="true"');
  expect(active).toContain('aria-description="Agent working on 1 thread\nAtlas"');
  const standalone = renderAgents([], [{ sessionId: "first", threadIds: [] }]);
  expect(standalone).toContain('data-agent-working="true"');
  expect(standalone).toContain('title="Agents\nAgent working\nAtlas"');
});

test("the Agents button counts each agent and thread once across claims and fetches", () => {
  const active = renderAgents(
    ["first", null],
    [
      { sessionId: "first", threadIds: ["0", "1"] },
      { sessionId: "second", threadIds: ["1"] },
    ],
  );
  expect(active).toContain('aria-description="Agents working on 2 threads\nAtlas, second"');
});
