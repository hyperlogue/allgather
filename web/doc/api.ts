import { DocApiError, DocClient } from "../../shared/doc-client.ts";
import type { ThemeStyle } from "../../shared/doc-presentation.ts";
import { applicationFetch } from "./application-fetch.ts";
import { draftImages } from "./attachment-drafts.ts";
import { docApi } from "./doc-api.ts";

// The doc workspace uses Allgather's owner session. Preserve cache epochs
// across the request so a concurrent logout cannot reactivate private content.
export async function loadDoc(id: string, signal: AbortSignal, opening: boolean) {
  const imageEpoch = opening ? await draftImages.epoch() : null;
  try {
    const detail = await docApi.detail(id, signal);
    if (imageEpoch && !signal.aborted) await draftImages.resume(imageEpoch);
    return detail;
  } catch (error) {
    if (error instanceof DocApiError && error.status === 401) await draftImages.clear();
    throw error;
  }
}

export const api = {
  themeStyle: (theme?: string) =>
    new DocClient({ url: location.origin, fetch: applicationFetch }).json<ThemeStyle>(
      "GET",
      `/api/theme-style${theme ? `?${new URLSearchParams({ theme })}` : ""}`,
    ),
};
