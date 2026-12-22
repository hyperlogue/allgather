import { expect, test } from "bun:test";
import { pageLinkTarget } from "../web/doc/components/PageLinkDialog.tsx";

const origin = "https://allgather.example";
const id = "doc_Zs9AH123456789abcdefgh";

test("Page link search recognizes document IDs and same-origin Library and workspace links", () => {
  expect(pageLinkTarget("Project plan", origin)).toBeNull();
  expect(pageLinkTarget(id, origin)).toEqual({ id, versionSeq: null });
  for (const query of [
    `${id}@2`,
    `/${id}?version=2`,
    `${origin}/doc/${id}?version=2#notes`,
    `${origin}/?view=library&doc=${id}&version=2&lang=en`,
  ]) {
    expect(pageLinkTarget(query, origin)).toEqual({ id, versionSeq: 2 });
  }
});

test("Page link search rejects foreign origins, other routes and ambiguous or invalid versions", () => {
  for (const query of [
    `https://other.example/${id}`,
    `//other.example/${id}`,
    `http://allgather.example/${id}`,
    `${origin}:8443/${id}`,
    `${origin}/api/docs/${id}`,
    `${origin}/${id}?version=1&version=2`,
    `/${id}?version=`,
    `${id}@1@2`,
    `${id}@0`,
    `${id}@01`,
    `${id}@1.5`,
    `${id}@${Number.MAX_SAFE_INTEGER + 1}`,
  ]) {
    expect(pageLinkTarget(query, origin)).toBe("invalid");
  }
});
