import { openApplication } from "../server/application.ts";
import type { Config } from "../server/config.ts";
import { listen } from "../server/index.ts";

export async function startServer(overrides: Partial<Config> = {}) {
  const { app, ...running } = await listen(overrides, openApplication);
  return { ...running, workspace: app.workspace, updates: app.updates };
}
