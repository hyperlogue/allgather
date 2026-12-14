import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocDetail, DocThread } from "../shared/docs.ts";
import { DocAgentProvider, DocAgentsButton } from "../web/doc/components/DocHandoffButton.tsx";

function renderAgents(sessions: (string | null)[], reviewActivity?: DocDetail["reviewActivity"]) {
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
    <QueryClientProvider client={new QueryClient()}>
      <DocAgentProvider doc="doc" latestSeq={1}>
        <DocAgentsButton detail={{ threads, reviewActivity, agentLabels: { first: "Atlas" } }} />
      </DocAgentProvider>
    </QueryClientProvider>,
  );
}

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
