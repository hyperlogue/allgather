import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { DocReview } from "../shared/docs.ts";
import { RequestReviewButton } from "../web/doc/components/DocReviewRequest.tsx";
import { reviewState } from "../web/doc/components/ReviewIcon.tsx";

const owner: DocReview = {
  versionId: "doc@3",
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
      seq={3}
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
  expect(render([agent, owner])).toContain('aria-label="Review v3 · You and Atlas"');
  expect(render([approved, agent])).toContain('aria-label="Review v3 · Assigned to Atlas"');
  expect(
    render([{ ...agent, assignee: { kind: "role", id: "editor" }, label: "Editor" }]),
  ).toContain("Assigned to Editor");
});

test("each review state has a distinct glyph and a version-specific accessible name", () => {
  const icons = new Set<string>();
  for (const [reviews, label] of [
    [[], "Request review for v3"],
    [[owner], "Review v3 · Awaiting approval"],
    [[agent], "Review v3 · Assigned to Atlas"],
    [[approved], "v3 approved by you"],
  ] as const) {
    const html = render([...reviews]);
    expect(html).toContain(`aria-label="${label}"`);
    const glyph = html.match(/<svg[^>]*>(.*?)<\/svg>/s)?.[1];
    expect(glyph).toBeTruthy();
    if (glyph) icons.add(glyph);
  }
  expect(icons.size).toBe(4);
  expect(render([], true)).toContain(">Request review for v3</span>");
});
