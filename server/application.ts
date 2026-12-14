import { existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { documentIdPattern, docViewerPath } from "../shared/library.ts";
import docPage from "../web/doc.html";
import page from "../web/index.html";
import { createApp, Updates } from "./app.ts";
import { loadAssets, watchAssets } from "./assets.ts";
import { Auth } from "./auth.ts";
import { backupWorkspace } from "./backup.ts";
import type { Config } from "./config.ts";
import { controlActions } from "./control.ts";
import { NativeGit } from "./native-git.ts";
import { ReadPool } from "./read-pool.ts";
import { openDatabase } from "./storage.ts";
import { Tower } from "./tower.ts";
import { UpstreamSync } from "./upstream-sync.ts";
import { Workspace } from "./workspace.ts";

export type Surface = "private" | "public" | "preview" | "control";

export async function openApplication(settings: Config) {
  const { dataDir, managedSessions, trashTtlDays } = settings;
  const reads = new ReadPool({ dataDir, managedSessions, trashTtlDays });
  const database = openDatabase(join(dataDir, "allgather.sqlite"));
  let upstream: UpstreamSync | undefined;
  let tower: Tower | undefined;
  let unwatchAssets: (() => void) | undefined;
  try {
    for (const name of ["owner-key", "login-token"]) {
      const path = join(settings.dataDir, name);
      if (existsSync(path)) unlinkSync(path);
    }
    const updates = new Updates(),
      workspace = new Workspace(
        database,
        undefined,
        (...topics) => {
          updates.emit(topics);
          upstream?.wake();
          tower?.wake();
        },
        {
          reads,
          dataDir,
          managedSessions,
          trashTtlDays,
        },
      );
    upstream = new UpstreamSync(
      workspace,
      new NativeGit(join(settings.dataDir, "git-cache")),
      settings.gitSyncSeconds,
    );
    const [mainAssets, docAssets] = await Promise.all([
      loadAssets(page),
      loadAssets(
        docPage,
        (path) => path === docViewerPath || documentIdPattern.test(path.slice(1)),
      ),
    ]);
    const assets = async (request: Request) => {
      const response = await mainAssets(request);
      return response.status === 404 ? docAssets(request) : response;
    };
    if (process.env.ALLGATHER_DEV === "1" && !page.files)
      unwatchAssets = watchAssets(join(import.meta.dir, "..", "web"), [page, docPage]);
    const peers = new WeakMap<Request, string>();

    const docs = workspace.docs;
    if (!docs) throw new Error("Document storage unavailable");
    docs.previews.configure({
      docUrl: settings.docUrl,
      applicationOrigin: settings.ownerUrl,
    });
    const control = controlActions(workspace, settings.ownerUrl);
    const auth = new Auth(database, settings.ownerUrl, settings.mcpUrl ?? settings.ownerUrl);
    tower = new Tower(workspace, settings.ownerUrl);
    tower.start();
    const app = createApp(workspace, auth, updates, {
      assets,
      peer: (r) => peers.get(r) ?? "unknown",
      backup: () => backupWorkspace(workspace),
      docUrl: () => settings.docUrl,
    });
    const publicApp = settings.mcpUrl
      ? createApp(workspace, auth, updates, {
          surface: "public",
          peer: (r) => peers.get(r) ?? "unknown",
        })
      : undefined;
    workspace.approvals.recover();
    upstream.start();
    workspace.transcripts.start();
    workspace.mirror?.start();
    workspace.transcriptIndex?.start();
    docs.start();

    return {
      workspace,
      updates,
      tower,
      async fetch(request: Request, surface: Surface, peer: string) {
        if (surface === "control") return control(request);
        if (surface === "preview") return docs.previews.fetch(request);
        peers.set(request, peer);
        if (surface === "public")
          return publicApp?.fetch(request) ?? new Response("Not found", { status: 404 });
        return app.fetch(request);
      },
      async close() {
        reads.close();
        unwatchAssets?.();
        workspace.approvals.close();
        await workspace.transcripts.stop();
        workspace.transcriptIndex?.stop();
        docs.stop();
        await upstream?.stop();
        docs.watches.close();
        tower?.stop();
        docs.previews.close();
        workspace.db.close();
      },
    };
  } catch (error) {
    reads.close();
    unwatchAssets?.();
    await upstream?.stop();
    tower?.stop();
    database.close();
    throw error;
  }
}
