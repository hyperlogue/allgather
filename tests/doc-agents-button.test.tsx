import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocThread } from "../shared/docs.ts";
import { DocAgentProvider, DocAgentsButton } from "../web/doc/components/DocHandoffButton.tsx";

function renderAgents(...sessions: (string | null)[]) {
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
        <DocAgentsButton detail={{ threads, agentLabels: { first: "Atlas" } }} />
      </DocAgentProvider>
    </QueryClientProvider>,
  );
}

test("the Agents button keeps its icon and describes only claimed threads", () => {
  const idle = renderAgents(null);
  expect(idle).toContain('title="Agents"');
  expect(idle).not.toContain("data-agent-working");
  const active = renderAgents("first", null, "first", "second");
  expect(active).toContain('aria-label="Agents"');
  expect(active).toContain('data-agent-working="true"');
  expect(active).toContain('title="Agents\nAgents working on 3 threads\nAtlas, second"');
  expect(active).toContain('aria-description="Agents working on 3 threads\nAtlas, second"');
  expect(renderAgents("first")).toContain('aria-description="Agent working on 1 thread\nAtlas"');
  const icons = /<svg.*?<\/svg>/gs;
  expect(idle.match(icons)).toHaveLength(1);
  expect(active.match(icons)).toEqual(idle.match(icons));
});
