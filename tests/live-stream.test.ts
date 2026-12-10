import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fixtureApiToken, fixtureResources } from "../scripts/fixture-auth.ts";
import { fixtureBrowserCookie } from "../scripts/fixture-passkey.ts";
import { createApp, Updates } from "../server/app.ts";
import { Auth } from "../server/auth.ts";
import { openDatabase } from "../server/storage.ts";
import { Workspace } from "../server/workspace.ts";

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "allgather-live-stream-")),
    db = openDatabase(join(root, "data.sqlite")),
    auth = new Auth(db, "https://owner.example"),
    updates = new Updates(),
    app = createApp(new Workspace(db), auth, updates),
    cookie = fixtureBrowserCookie(db);
  const open = (headers: Record<string, string>) =>
    app.fetch(new Request(`${auth.baseUrl}/api/events`, { headers }));
  return {
    auth,
    app,
    updates,
    cookie,
    open,
    close() {
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
function frames(response: Response) {
  if (!response.body) throw new Error("Stream has no body");
  const reader = response.body.getReader(),
    decoder = new TextDecoder();
  let buffered = "";
  return {
    async next() {
      for (;;) {
        const end = buffered.indexOf("\n\n");
        if (end >= 0) {
          const frame = buffered.slice(0, end);
          buffered = buffered.slice(end + 2);
          if (frame.startsWith(":")) continue;
          return {
            event: /^event: (.*)$/m.exec(frame)?.[1],
            data: JSON.parse(/^data: (.*)$/m.exec(frame)?.[1] ?? "null"),
          };
        }
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Stream closed");
        buffered += decoder.decode(chunk.value, { stream: true });
      }
    },
    close: () => reader.cancel(),
  };
}

test("the event stream names what changed and merges a burst into one change", async () => {
  const f = fixture();
  try {
    const stream = frames(await f.open({ cookie: f.cookie }));
    expect((await stream.next()).event).toBe("ready");
    f.updates.emit(["tasks", "task:t1"]);
    f.updates.emit(["tasks", "sessions"]);
    expect(await stream.next()).toEqual({
      event: "change",
      data: { topics: ["tasks", "task:t1", "sessions"] },
    });
    f.updates.emit(["docs"]);
    f.updates.emit();
    expect(await stream.next()).toEqual({ event: "change", data: { all: true } });
    f.updates.emit(Array.from({ length: 201 }, (_, i) => `task:t${i}` as const));
    expect(await stream.next()).toEqual({ event: "change", data: { all: true } });
    f.updates.emit(["approvals"]);
    expect(await stream.next()).toEqual({ event: "change", data: { topics: ["approvals"] } });
    await stream.close();
  } finally {
    f.close();
  }
});

test("only the browser owner may open the event stream", async () => {
  const f = fixture();
  try {
    expect((await f.open({})).status).toBe(403);
    const token = await fixtureApiToken(
      f.auth.baseUrl,
      f.cookie,
      ["tasks:read"],
      (r) => f.app.fetch(r),
      fixtureResources,
    );
    expect((await f.open({ authorization: `Bearer ${token}` })).status).toBe(403);
  } finally {
    f.close();
  }
});
