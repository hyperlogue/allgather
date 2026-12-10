import { expect, test } from "bun:test";
import { migrateDocScopes } from "../server/auth-migration.ts";
import { openDatabase } from "../server/storage.ts";

test("stored grants and tokens move from artifacts scopes to docs scopes", () => {
  const db = openDatabase(":memory:");
  db.exec(`
    INSERT INTO oauth_clients(id,name,redirects,method,created_at) VALUES('c','Agent','[]','none','2026-01-01');
    INSERT INTO oauth_grants(id,client_id,resource,scopes,resources,created_at,permissions)
      VALUES('g','c','mcp','["tasks:read","artifacts:read","artifacts:contribute","artifacts:notify"]','{}','2026-01-01','{"artifacts:contribute":"approval"}');
    INSERT INTO oauth_tokens(hash,client_id,scopes,expires,refresh_expires,resource,grant_id)
      VALUES('t','c','["artifacts:read","docs:publish"]','2026-01-02','2026-01-03','mcp','g');
  `);
  migrateDocScopes(db);
  expect(db.query("SELECT scopes,permissions FROM oauth_grants").get()).toEqual({
    scopes: '["tasks:read","docs:read","docs:contribute","docs:notify"]',
    permissions: '{"docs:contribute":"approval"}',
  });
  expect(db.query("SELECT scopes FROM oauth_tokens").get()).toEqual({
    scopes: '["docs:read","docs:publish"]',
  });
  expect(db.query("PRAGMA user_version").get()).toEqual({ user_version: 57 });
});
