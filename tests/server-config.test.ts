import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifactHostLabel, config, dataDirectory } from "../server/config.ts";
import { readServerConfig, serverConfigCommand } from "../server/server-config.ts";
import { migrateClientConfig } from "../shared/local-config.ts";

test("server configuration precedence is flags, environment, saved values, then defaults", () => {
  const saved = {
    port: 4400,
    ownerUrl: "https://private.example",
    docUrl: "https://*.docs.example",
    mcpUrl: "https://mcp.example",
    mcpTrustedProxies: ["127.0.0.1/32"],
    managedSessions: false,
    gitSyncSeconds: 600,
  };
  expect(config({}, saved, {})).toMatchObject(saved);
  expect(
    config({ port: 4600, managedSessions: false }, saved, {
      ALLGATHER_PORT: "4500",
      ALLGATHER_MANAGED_SESSIONS: "true",
    }),
  ).toMatchObject({ port: 4600, managedSessions: false });
  expect(
    config({}, saved, { ALLGATHER_PORT: "4500", ALLGATHER_MANAGED_SESSIONS: "true" }),
  ).toMatchObject({ port: 4500, managedSessions: true });
  expect(
    config({ mcpUrl: null }, saved, { ALLGATHER_MCP_URL: "https://other.example" }).mcpUrl,
  ).toBeNull();
  expect(() => config({}, saved, { ALLGATHER_MCP_TRUSTED_PROXIES: "" })).toThrow(
    "MCP_TRUSTED_PROXIES",
  );
  expect(config({}, {}, {}).port).toBe(4390);
  expect(config({}, {}, {}).ownerUrl).toBe("http://localhost:4390");
  expect(
    dataDirectory(undefined, { dataDir: "/fixture/saved" }, { ALLGATHER_DATA_DIR: "/fixture/env" }),
  ).toBe("/fixture/env");
});

test("artifact previews require a wildcard origin on a second domain", () => {
  expect(config({}, {}, {}).docUrl).toBe("http://*.doc.localhost:4390");
  expect(config({ ownerUrl: "http://127.0.0.1:4500" }, {}, {}).docUrl).toBe(
    "http://*.doc.localhost:4500",
  );
  const owner = { ownerUrl: "https://app.example.com" };
  expect(() => config(owner, {}, {})).toThrow("ALLGATHER_DOC_URL");
  expect(config(owner, {}, { ALLGATHER_DOC_URL: "https://*.usercontent.example/" }).docUrl).toBe(
    "https://*.usercontent.example",
  );
  for (const docUrl of [
    "https://usercontent.example",
    "https://*.usercontent.example/path",
    "https://a.*.usercontent.example",
    "http://*.usercontent.example",
    "https://*.example.com",
    "https://*.app.example.com",
    "https://*.content.app.example.com",
    "https://*.-bad.example",
    "https://*.usercontent.example:99999",
  ])
    expect(() => config({ ...owner, docUrl }, {}, {})).toThrow("Doc URL");
  expect(() =>
    config(
      {
        ...owner,
        docUrl: "https://*.mcp.example",
        mcpUrl: "https://mcp.example",
        mcpTrustedProxies: ["127.0.0.1/32"],
      },
      {},
      {},
    ),
  ).toThrow("MCP hostname");
  expect(config({ ...owner, docUrl: "https://*.art.example.com" }, {}, {}).docUrl).toBe(
    "https://*.art.example.com",
  );
  const pattern = "https://*.usercontent.example";
  expect(artifactHostLabel(pattern, "ABC123.usercontent.example")).toBe("abc123");
  expect(artifactHostLabel(pattern, "abc.usercontent.example:443")).toBe("abc");
  for (const host of [
    "usercontent.example",
    "a.b.usercontent.example",
    "abc.usercontent.example:8443",
    "abc.usercontent.example.evil.invalid",
    "app.example.com",
  ])
    expect([host, artifactHostLabel(pattern, host)]).toEqual([host, null]);
  expect(artifactHostLabel("http://*.doc.localhost:4390", "a1.doc.localhost:4390")).toBe("a1");
  expect(artifactHostLabel("http://*.doc.localhost:4390", "a1.doc.localhost")).toBeNull();
});

test("server config writes validate complete changes atomically and never replace invalid files", () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-config-")),
    path = join(root, "server.json");
  const cmd = (...args: string[]) => serverConfigCommand(args, path);
  try {
    expect(readServerConfig(path)).toBeNull();
    cmd(
      "set",
      "ownerUrl",
      "https://owner.example",
      "docUrl",
      "https://*.docs.example",
      "mcpUrl",
      "https://mcp.example",
      "mcpTrustedProxies",
      "127.0.0.1/32",
      "ownerTrustedProxies",
      '["::1/128"]',
    );
    expect(readServerConfig(path)).toMatchObject({
      ownerUrl: "https://owner.example",
      mcpTrustedProxies: ["127.0.0.1/32"],
      ownerTrustedProxies: ["::1/128"],
    });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const before = readFileSync(path, "utf8");
    for (const args of [
      ["set", "port", "no"],
      ["set", "dataDir", ""],
      ["set", "port", "70000"],
      ["set", "managedSessions", "maybe"],
      ["set", "ownerKey", "secret"],
      ["set", "ownerUrl", "http://remote.example"],
      ["set", "docUrl", "https://docs.example"],
      ["set", "docUrl", "https://*.owner.example"],
      ["unset", "docUrl"],
      ["set", "privateNetworks", "no"],
      ["unset", "mcpTrustedProxies"],
    ]) {
      expect(() => cmd(...args)).toThrow();
      expect(readFileSync(path, "utf8")).toBe(before);
    }
    cmd("unset", "mcpUrl", "mcpTrustedProxies");
    expect(readServerConfig(path)).not.toHaveProperty("mcpUrl");
    cmd("set", "mcpUrl", "null");
    expect(cmd("get", "mcpUrl")).toBeNull();
    writeFileSync(path, JSON.stringify({ dataDir: "data" }));
    expect(readServerConfig(path)?.dataDir).toBe(join(root, "data"));
    for (const invalid of ['{"port":', '{"port":"4390"}', '{"trustedProxies":["127.0.0.1"]}']) {
      writeFileSync(path, invalid);
      expect(() => readServerConfig(path)).toThrow();
      expect(() => cmd("set", "port", "4390")).toThrow();
      expect(readFileSync(path, "utf8")).toBe(invalid);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy client selection migrates without replacing newer client or server settings", () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-config-migration-"));
  const server = join(root, "server.json"),
    client = join(root, "client.json");
  try {
    writeFileSync(server, JSON.stringify({ url: "https://old.example" }));
    expect(readServerConfig(server)).toBeNull();
    expect(JSON.parse(readFileSync(client, "utf8"))).toEqual({ url: "https://old.example" });
    expect(statSync(client).mode & 0o777).toBe(0o600);
    writeFileSync(client, JSON.stringify({ url: "https://new.example" }));
    expect(readServerConfig(server)).toBeNull();
    expect(JSON.parse(readFileSync(client, "utf8"))).toEqual({ url: "https://new.example" });
    serverConfigCommand(
      ["set", "ownerUrl", "https://owner.example", "docUrl", "https://*.docs.example"],
      server,
    );
    const before = readFileSync(server, "utf8");
    migrateClientConfig(root);
    expect(readFileSync(server, "utf8")).toBe(before);
    expect(readServerConfig(server)?.ownerUrl).toBe("https://owner.example");
    expect(JSON.parse(readFileSync(client, "utf8"))).toEqual({ url: "https://new.example" });
    writeFileSync(
      server,
      JSON.stringify({ ownerUrl: "https://owner.example", url: "https://old.example" }),
    );
    expect(() => readServerConfig(server)).toThrow();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("trash retention is configurable, bounded, and persists across config reads", () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-retention-")),
    path = join(root, "server.json");
  try {
    serverConfigCommand(["set", "trashTtlDays", "7"], path);
    const saved = readServerConfig(path)!;
    expect(config({}, saved, {}).trashTtlDays).toBe(7);
    expect(config({}, saved, { ALLGATHER_TRASH_TTL_DAYS: "14" }).trashTtlDays).toBe(14);
    expect(
      config({ trashTtlDays: 21 }, saved, { ALLGATHER_TRASH_TTL_DAYS: "14" }).trashTtlDays,
    ).toBe(21);
    for (const invalid of ["0", "36501", "1.5"])
      expect(() => serverConfigCommand(["set", "trashTtlDays", invalid], path)).toThrow();
    expect(readServerConfig(path)?.trashTtlDays).toBe(7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy archive retention settings still configure trash retention", () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-legacy-retention-")),
    path = join(root, "server.json");
  try {
    writeFileSync(path, JSON.stringify({ gitSyncSeconds: 60, archiveTtlDays: 9 }));
    const saved = readServerConfig(path) ?? {};
    expect(saved).toEqual({ gitSyncSeconds: 60, trashTtlDays: 9 });
    expect(config({}, saved, {}).trashTtlDays).toBe(9);
    expect(config({}, {}, { ALLGATHER_ARCHIVE_TTL_DAYS: "11" }).trashTtlDays).toBe(11);
    expect(
      config({}, {}, { ALLGATHER_ARCHIVE_TTL_DAYS: "11", ALLGATHER_TRASH_TTL_DAYS: "12" })
        .trashTtlDays,
    ).toBe(12);
    writeFileSync(path, JSON.stringify({ archiveTtlDays: 9, trashTtlDays: 4 }));
    expect(readServerConfig(path)).toEqual({ trashTtlDays: 4 });
    expect(() => serverConfigCommand(["set", "archiveTtlDays", "5"], path)).toThrow(
      "Unknown server setting",
    );
    writeFileSync(path, JSON.stringify({ archiveTtlDays: 9 }));
    serverConfigCommand(["set", "port", "4400"], path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ trashTtlDays: 9, port: 4400 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a saved artifactUrl moves to docUrl", () => {
  const root = mkdtempSync(join(tmpdir(), "allgather-legacy-doc-url-")),
    path = join(root, "server.json");
  try {
    writeFileSync(path, JSON.stringify({ artifactUrl: "https://*.docs.example" }));
    expect(readServerConfig(path)).toEqual({ docUrl: "https://*.docs.example" });
    expect(() => serverConfigCommand(["set", "artifactUrl", "https://*.x.example"], path)).toThrow(
      "Unknown server setting",
    );
    serverConfigCommand(["set", "port", "4400"], path);
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
      docUrl: "https://*.docs.example",
      port: 4400,
    });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
