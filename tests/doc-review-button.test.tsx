import { expect, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocReview } from "../shared/docs.ts";
import {
  RequestReviewButton,
  ReviewRequestDialog,
} from "../web/doc/components/DocReviewRequest.tsx";
import { reviewState } from "../web/doc/components/ReviewIcon.tsx";

const owner: DocReview = {
  docId: "doc",
  taskId: "review-1",
  status: "open",
  assignee: { kind: "owner", id: "owner" },
};
const agent: DocReview = {
  ...owner,
  taskId: "review-2",
  assignee: { kind: "session", id: "reviewer" },
  label: "Atlas",
};
const approved: DocReview = { ...owner, status: "approved" };

function render(reviews: DocReview[], mobileMenu = false) {
  return renderToStaticMarkup(
    <RequestReviewButton
      docId="doc"
      reviews={reviews}
      mobileMenu={mobileMenu}
      onClick={() => {}}
    />,
  );
}

test("review priority follows the owner's outstanding work, then agent assignments, then approval", () => {
  expect(reviewState([agent, owner])).toBe("pending");
  expect(reviewState([approved, agent])).toBe("agent");
  expect(reviewState([approved])).toBe("approved");
  expect(reviewState([])).toBe("request");
  expect(render([agent, owner])).toContain('aria-label="Review · You and Atlas"');
  expect(render([approved, agent])).toContain('aria-label="Review · Assigned to Atlas"');
  expect(
    render([{ ...agent, assignee: { kind: "role", id: "editor" }, label: "Editor" }]),
  ).toContain("Assigned to Editor");
});

test("each review state has a distinct glyph and a document-level accessible name", () => {
  const icons = new Set<string>();
  for (const [reviews, label] of [
    [[], "Request review"],
    [[owner], "Review · Awaiting approval"],
    [[agent], "Review · Assigned to Atlas"],
    [[approved], "Document approved by you"],
  ] as const) {
    const html = render([...reviews]);
    expect(html).toContain(`aria-label="${label}"`);
    const glyph = html.match(/<svg[^>]*>(.*?)<\/svg>/s)?.[1];
    expect(glyph).toBeTruthy();
    if (glyph) icons.add(glyph);
  }
  expect(icons.size).toBe(4);
  expect(render([], true)).toContain(">Request review</span>");
});

test("a review request only needs a document and offers no version selector", () => {
  const html = renderToStaticMarkup(
    <QueryClientProvider client={new QueryClient()}>
      <ReviewRequestDialog doc={{ id: "page", title: "Live page" }} close={() => {}} />
    </QueryClientProvider>,
  );
  expect(html).toContain("Live page");
  expect(html).toContain("Assign to");
  expect(html.match(/<select\b/g)).toHaveLength(1);
  expect(html).not.toContain("Version");
  expect(html).toContain("Request review");
});
