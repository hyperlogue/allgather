import { expect, test } from "bun:test";
import { routeHref, routeParams } from "../web/route.ts";

const params = (pathname: string, search = "") =>
  Object.fromEntries(routeParams({ pathname, search }));

test("entity paths read as the views they open", () => {
  expect(params("/t/AG-42")).toEqual({ view: "tasks", task: "AG-42" });
  expect(params("/s/s_0123456789abcdef", "?action=new-session")).toEqual({
    action: "new-session",
    view: "sessions",
    session: "s_0123456789abcdef",
  });
  expect(params("/p/AG")).toEqual({ project_slug: "AG", view: "tasks" });
  expect(params("/p/AG", "?view=sessions")).toEqual({ view: "sessions", project_slug: "AG" });
  expect(params("/", "?view=library&doc=doc_x")).toEqual({ view: "library", doc: "doc_x" });
  expect(params("/t/a/b")).toEqual({});
});

test("selections write their short paths and keep the remaining query", () => {
  const href = (query: Record<string, string>, hash = "") =>
    routeHref(new URLSearchParams(query), hash);
  expect(href({ view: "tasks", task: "AG-42" })).toBe("/t/AG-42");
  expect(href({ view: "tasks", task: "AG-42", project: "prj-a" }, "#c")).toBe(
    "/t/AG-42?project=prj-a#c",
  );
  expect(href({ view: "sessions", session: "s_1" })).toBe("/s/s_1");
  expect(href({ view: "tasks", project_slug: "AG" })).toBe("/p/AG");
  expect(href({ view: "sessions", project_slug: "AG" })).toBe("/p/AG?view=sessions");
  expect(href({ view: "library", doc: "doc_x" })).toBe("/?view=library&doc=doc_x");
  expect(href({ view: "tasks", task: "AG-1", project_slug: "AG" })).toBe("/t/AG-1");
  for (const [path, search] of [
    ["/t/AG-42", ""],
    ["/s/s_1", "?action=machines"],
    ["/p/AG", "?view=sessions"],
  ])
    expect(routeHref(routeParams({ pathname: path, search }))).toBe(path + search);
});
