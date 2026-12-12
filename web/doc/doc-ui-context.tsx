import { createContext, type ReactNode, type RefObject, useContext } from "react";
import type { DocDetail } from "../../shared/docs.ts";
import type { api } from "./api.ts";
import { useDiscussionOutbox } from "./discussion-outbox-ui.tsx";
import type { docApi } from "./doc-api.ts";

// Type-only references keep the HTTP clients out of the reusable UI bundle.
// The same contracts are implemented by the connected app and in-memory hosts.
export type DocPageData = Pick<
  typeof docApi,
  | "anchorResolution"
  | "detail"
  | "files"
  | "source"
  | "diff"
  | "context"
  | "viewed"
  | "watchers"
  | "download"
  | "downloadUrl"
  | "videoUrl"
  | "attachment"
> &
  Pick<typeof api, "themeStyle">;
export type DocPageActions = Pick<
  typeof docApi,
  | "edit"
  | "delete"
  | "lifecycle"
  | "keepLatest"
  | "bulkTrash"
  | "addThread"
  | "editThread"
  | "deleteThread"
  | "comment"
  | "editComment"
  | "submit"
  | "setViewed"
>;
export type DocPageClient = DocPageData & DocPageActions;
export interface DocTourWorkspace {
  commentModeAvailable: boolean;
  detail: DocDetail;
  root: RefObject<HTMLDivElement | null>;
  ready: boolean;
  revealDiscussion: (visible: boolean) => void;
}
export interface DocPageChrome {
  tour?: (props: DocTourWorkspace) => ReactNode;
  header?: (children: ReactNode) => ReactNode;
  separateViewHref?: string;
  actions?: (close: () => void) => ReactNode;
  settings?: (props: {
    onClose: () => void;
    trigger: RefObject<HTMLButtonElement | null>;
  }) => ReactNode;
  onDeleted?: () => void;
  onOpenDoc?: (id: string, href: string) => void;
}
export interface DocUIEnvironment {
  client: DocPageClient;
  chrome?: DocPageChrome;
}
const Environment = createContext<DocUIEnvironment | null>(null);

export function DocUIProvider({
  value,
  children,
}: {
  value: DocUIEnvironment;
  children: ReactNode;
}) {
  useDiscussionOutbox(value.client);
  return <Environment value={value}>{children}</Environment>;
}
export function useDocUI(): DocUIEnvironment {
  const environment = useContext(Environment);
  if (!environment) throw new Error("Supply DocPage data and actions, or an DocUIProvider");
  return environment;
}
export const useDocClient = () => useDocUI().client;
