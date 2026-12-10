import type { Database } from "bun:sqlite";
export function migrateAuthentication(db: Database) {
  db.transaction(() => {
    db.exec(`
 CREATE TABLE login_tokens(id TEXT PRIMARY KEY,hash TEXT NOT NULL UNIQUE,label TEXT NOT NULL,created_at TEXT NOT NULL,last_used_at TEXT NOT NULL,revoked_at TEXT);
 ALTER TABLE sessions ADD COLUMN token_id TEXT REFERENCES login_tokens(id);
 PRAGMA user_version=6;
`);
  }).immediate();
}

export function migrateClientAudiences(db: Database) {
  db.transaction(() => {
    db.exec(`
      ALTER TABLE oauth_clients ADD COLUMN audience TEXT NOT NULL DEFAULT 'mcp' CHECK(audience IN ('mcp','api'));
      UPDATE oauth_clients SET revoked=1;
      UPDATE oauth_tokens SET revoked=1;
      DELETE FROM oauth_codes;
      PRAGMA user_version=22;
    `);
  }).immediate();
}

export function migrateGranularScopes(db: Database) {
  db.transaction(() => {
    db.exec(`
      UPDATE oauth_tokens SET revoked=1;
      DELETE FROM oauth_codes;
      PRAGMA user_version=23;
    `);
  }).immediate();
}

export function migrateResourceGrants(db: Database) {
  db.transaction(() => {
    db.exec(`
      CREATE TABLE oauth_grants(id TEXT PRIMARY KEY,client_id TEXT NOT NULL REFERENCES oauth_clients(id),resource TEXT NOT NULL,scopes TEXT NOT NULL,resources TEXT NOT NULL,created_at TEXT NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
      ALTER TABLE oauth_tokens ADD COLUMN grant_id TEXT REFERENCES oauth_grants(id);
      ALTER TABLE agent_sessions ADD COLUMN project_id TEXT REFERENCES projects(id);
      UPDATE oauth_tokens SET revoked=1;
      DELETE FROM oauth_codes;
      PRAGMA user_version=24;
    `);
  }).immediate();
}

export function migrateApprovals(db: Database) {
  db.transaction(() =>
    db.exec(`
    ALTER TABLE oauth_grants ADD COLUMN permissions TEXT NOT NULL DEFAULT '{}';
    CREATE TABLE approval_requests(
      id TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(id), grant_id TEXT NOT NULL REFERENCES oauth_grants(id),
      operation TEXT NOT NULL, operation_key TEXT NOT NULL, fingerprint TEXT NOT NULL, input TEXT NOT NULL, principal TEXT NOT NULL, target TEXT NOT NULL,
      state TEXT NOT NULL CHECK(state IN ('needs_approval','approved','executing','succeeded','failed','denied','expired')),
      revision INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, decided_at TEXT, decided_by TEXT, result TEXT, error TEXT,
      UNIQUE(client_id,operation_key)
    );
    CREATE INDEX approval_requests_grant ON approval_requests(grant_id,created_at);
    PRAGMA user_version=25;
  `),
  ).immediate();
}

export function migrateTowerInvitations(db: Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE tower_invitations(id TEXT PRIMARY KEY,code_hash TEXT NOT NULL UNIQUE,machine_id TEXT REFERENCES machines(id),node_label TEXT,scopes TEXT NOT NULL,owner TEXT NOT NULL,created_at TEXT NOT NULL,expires_at TEXT NOT NULL,revoked_at TEXT,enrollment_id TEXT UNIQUE REFERENCES tower_enrollments(id),request_fingerprint TEXT);
    UPDATE tower_credentials SET revoked_at=strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id IN (SELECT credential_id FROM tower_enrollments WHERE state!='confirmed');
    UPDATE tower_enrollments SET state='denied' WHERE state!='confirmed';
    PRAGMA user_version=26;
  `),
  ).immediate();
}

export function migrateMcpPairings(db: Database) {
  db.transaction(() =>
    db.exec(`
      CREATE TABLE mcp_pairings(
        id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL, scopes TEXT NOT NULL,
        resources TEXT NOT NULL, permissions TEXT NOT NULL, owner TEXT NOT NULL, created_at TEXT NOT NULL,
        register_until TEXT NOT NULL, expires_at TEXT NOT NULL, registrations INTEGER NOT NULL DEFAULT 0,
        failures INTEGER NOT NULL DEFAULT 0, consumed_at TEXT, client_id TEXT, revoked_at TEXT
      );
      ALTER TABLE oauth_clients ADD COLUMN pairing_id TEXT REFERENCES mcp_pairings(id);
      CREATE TABLE oauth_requests(
        hash TEXT PRIMARY KEY, client_id TEXT NOT NULL REFERENCES oauth_clients(id),
        pairing_id TEXT NOT NULL REFERENCES mcp_pairings(id), params TEXT NOT NULL, expires_at TEXT NOT NULL
      );
      PRAGMA user_version=30;
    `),
  ).immediate();
}

export function migrateCliPairings(db: Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE cli_pairings(
      id TEXT PRIMARY KEY, code_hash TEXT NOT NULL UNIQUE, name TEXT NOT NULL,
      scopes TEXT NOT NULL, resources TEXT NOT NULL, permissions TEXT NOT NULL,
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL, request_hash TEXT,
      client_id TEXT UNIQUE REFERENCES oauth_clients(id), claimed_at TEXT,
      confirmed_at TEXT, revoked_at TEXT
    );
    DELETE FROM oauth_codes WHERE json_extract(data,'$.client.id') IN (SELECT id FROM oauth_clients WHERE audience='api');
    PRAGMA user_version=31;
  `),
  ).immediate();
}

export function migrateClientActivity(db: Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE client_activity(client_id TEXT PRIMARY KEY REFERENCES oauth_clients(id),last_used_at TEXT NOT NULL);
    PRAGMA user_version=33;
  `),
  ).immediate();
}

export function migrateClientTombstones(db: Database) {
  db.transaction(() =>
    db.exec(`
    ALTER TABLE oauth_clients ADD COLUMN deleted_at TEXT;
    CREATE TRIGGER client_tombstone_no_revival BEFORE UPDATE ON oauth_clients
    WHEN OLD.deleted_at IS NOT NULL AND (NEW.deleted_at IS NOT OLD.deleted_at OR NEW.revoked!=1 OR NEW.name IS NOT OLD.name OR NEW.id IS NOT OLD.id)
    BEGIN SELECT RAISE(ABORT,'Deleted client identity is immutable'); END;
    CREATE TRIGGER client_tombstone_retained BEFORE DELETE ON oauth_clients WHEN OLD.deleted_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT,'Deleted client identity must be retained'); END;
    PRAGMA user_version=34;
  `),
  ).immediate();
}

export function migrateCliLogins(db: Database) {
  db.transaction(() =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS cli_logins(
      id TEXT PRIMARY KEY, verifier_hash TEXT NOT NULL, device TEXT NOT NULL,
      cli INTEGER NOT NULL, tower TEXT,
      state TEXT NOT NULL CHECK(state IN ('pending','approved','denied','exchanged')),
      code_hash TEXT UNIQUE, cli_pairing_id TEXT REFERENCES cli_pairings(id),
      tower_invitation_id TEXT REFERENCES tower_invitations(id),
      created_at TEXT NOT NULL, expires_at TEXT NOT NULL
    ) STRICT;
    PRAGMA user_version=44;
  `),
  ).immediate();
}

const renamedScopes = [
  ["artifacts:read", "docs:read"],
  ["artifacts:contribute", "docs:contribute"],
  ["artifacts:notify", "docs:notify"],
] as const;

export function migrateDocScopes(db: Database) {
  const rename = (column: string) =>
    renamedScopes.reduce((sql, [from, to]) => `replace(${sql},'"${from}"','"${to}"')`, column);
  db.transaction(() => {
    for (const [table, columns] of [
      ["oauth_tokens", ["scopes"]],
      ["oauth_codes", ["data"]],
      ["oauth_grants", ["scopes", "permissions"]],
      ["cli_pairings", ["scopes", "permissions"]],
      ["mcp_pairings", ["scopes", "permissions"]],
      ["tower_invitations", ["scopes"]],
      ["approval_requests", ["principal"]],
    ] as const)
      db.exec(
        `UPDATE ${table} SET ${columns.map((column) => `${column}=${rename(column)}`).join(",")}`,
      );
    db.exec("PRAGMA user_version=57");
  }).immediate();
}
