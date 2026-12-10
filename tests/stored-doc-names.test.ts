import { expect, test } from "bun:test";
import { migrateStoredDocNames } from "../web/doc/stored-doc-names.ts";

class MemoryStorage implements Storage {
  private items = new Map<string, string>();
  get length() {
    return this.items.size;
  }
  clear() {
    this.items.clear();
  }
  getItem(key: string) {
    return this.items.get(key) ?? null;
  }
  key(index: number) {
    return [...this.items.keys()][index] ?? null;
  }
  removeItem(key: string) {
    this.items.delete(key);
  }
  setItem(key: string, value: string) {
    this.items.set(key, value);
  }
}

test("browser drafts and outbox entries move from artifact names to doc names", () => {
  const storage = new MemoryStorage();
  storage.setItem(
    "r3-artifact-draft-doc_a",
    JSON.stringify({ note: { body: "Keep", target: { kind: "artifact" } } }),
  );
  storage.setItem(
    "r3-discussion-outbox-1",
    JSON.stringify({
      artifactId: "doc_a",
      draft: { target: { kind: "artifact" }, body: "artifact wording" },
    }),
  );
  storage.setItem("r3-locale", "en");
  storage.setItem("unrelated-artifact", "x");
  migrateStoredDocNames(storage);
  expect(storage.getItem("r3-artifact-draft-doc_a")).toBeNull();
  expect(JSON.parse(storage.getItem("r3-doc-draft-doc_a") ?? "null")).toEqual({
    note: { body: "Keep", target: { kind: "doc" } },
  });
  expect(JSON.parse(storage.getItem("r3-discussion-outbox-1") ?? "null")).toEqual({
    docId: "doc_a",
    draft: { target: { kind: "doc" }, body: "artifact wording" },
  });
  expect(storage.getItem("r3-locale")).toBe("en");
  expect(storage.getItem("unrelated-artifact")).toBe("x");
});
