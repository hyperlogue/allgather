import { expect, test } from "bun:test";
import { knownProjectIds, reconcileProjectScope } from "../web/project-scope.ts";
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

test("project filters drop unavailable projects while preserving deep links", () => {
  const active = [{ id: "prj-a", slug: "AG" }];
  expect(knownProjectIds(["prj-old", "prj-a"], active)).toEqual(["prj-a"]);
  expect(knownProjectIds(["prj-old"], active)).toEqual([]);
  const stale = routeParams({ pathname: "/p/OLD", search: "?view=library" });
  expect(reconcileProjectScope(stale, active)).toEqual([]);
  expect(routeHref(stale)).toBe("/?view=library&project=");
  expect(reconcileProjectScope(new URLSearchParams(), active)).toBeNull();
  const current = routeParams({ pathname: "/p/ag", search: "" });
  expect(reconcileProjectScope(current, active)).toEqual(["prj-a"]);
  expect(routeHref(current)).toBe("/p/ag");
  for (const pathname of ["/t/OLD-1", "/s/s_session"]) {
    const route = routeParams({ pathname, search: "?project=prj-old,prj-a" });
    expect(reconcileProjectScope(route, active)).toEqual(["prj-a"]);
    expect(routeHref(route)).toBe(`${pathname}?project=prj-a`);
    expect(reconcileProjectScope(route, [])).toEqual([]);
    expect(routeHref(route)).toBe(`${pathname}?project=`);
  }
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
