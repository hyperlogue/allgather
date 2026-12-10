import { useQueryClient } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState } from "react";
import { DocApiError } from "../../../shared/doc-client.ts";
import { DOC_BULK_TRASH_LIMIT, type Doc } from "../../../shared/docs.ts";
import { type DocPageClient, useDocClient } from "../doc-ui-context.tsx";
import { t, useTranslation } from "../i18n.ts";
import { Button } from "../ui.tsx";
export type ActionDoc = Pick<Doc, "id" | "title" | "state">;
export interface DocActionResult {
  id: string;
  state: "done" | "skipped" | "failed";
  warning?: string;
}
export async function actOnDocs(
  items: ActionDoc[],
  action: "trash" | "delete",
  message: string,
  keys: Map<string, string>,
  api: Pick<DocPageClient, "delete" | "bulkTrash">,
): Promise<DocActionResult[]> {
  const results: DocActionResult[] = [];
  if (action === "trash") {
    for (let start = 0; start < items.length; start += DOC_BULK_TRASH_LIMIT) {
      const batch = items.slice(start, start + DOC_BULK_TRASH_LIMIT);
      for (const item of batch) if (!keys.has(item.id)) keys.set(item.id, crypto.randomUUID());
      try {
        const response = await api.bulkTrash({
          items: batch.map(({ id }) => ({ id, operationKey: keys.get(id)! })),
          comment: { body: message },
        });
        for (const result of response.results) {
          if (result.state === "failed")
            results.push({ id: result.id, state: "failed", warning: result.error });
          else if (result.state === "skipped") results.push({ id: result.id, state: "skipped" });
          else results.push({ id: result.id, state: "done" });
        }
      } catch (error) {
        for (const item of batch)
          results.push({
            id: item.id,
            state: "failed",
            warning: error instanceof Error ? error.message : t("actionDialog.actionFailed"),
          });
      }
    }
    return results;
  }
  for (const item of items) {
    try {
      await api.delete(item.id);
      results.push({ id: item.id, state: "done" });
    } catch (error) {
      if (error instanceof DocApiError && error.status === 404)
        results.push({ id: item.id, state: "skipped" });
      else
        results.push({
          id: item.id,
          state: "failed",
          warning: error instanceof Error ? error.message : t("actionDialog.actionFailed"),
        });
    }
  }
  return results;
}
export function DocActionDialog({
  items,
  action,
  onClose,
  onDone,
}: {
  items: ActionDoc[];
  action: "trash" | "delete";
  onClose: () => void;
  onDone: (results: DocActionResult[]) => void;
}) {
  const { t } = useTranslation();
  const api = useDocClient();
  const dialog = useRef<HTMLDialogElement>(null);
  const keys = useRef(new Map<string, string>());
  const [message, setMessage] = useState("");
  const [pending, setPending] = useState(false);
  const qc = useQueryClient();
  const heading =
    action === "delete"
      ? t("actionDialog.deleteDocPlural", { count: items.length })
      : t("actionDialog.trashDocPlural", { count: items.length });
  const actionLabel =
    action === "delete"
      ? t("actionDialog.deleteDocPlural2", { count: items.length })
      : t("actionDialog.trashDocPlural2", { count: items.length });
  useLayoutEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);
  return (
    <dialog
      ref={dialog}
      aria-label={actionLabel}
      onCancel={(event) => {
        event.preventDefault();
        if (!pending) onClose();
      }}
      className="m-auto max-h-[85dvh] w-[calc(100%-2rem)] max-w-lg overflow-y-auto rounded-xl border border-neutral-300 bg-white p-5 text-neutral-900 r3-modal backdrop:bg-black/40 dark:border-neutral-700 dark:bg-neutral-900 dark:text-neutral-100"
    >
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending) return;
          setPending(true);
          const results = await actOnDocs(items, action, message, keys.current, api);
          for (const key of ["docs", "doc", "doc-search", "doc-usage", "doc-gc"])
            void qc.invalidateQueries({ queryKey: [key] });
          setPending(false);
          onDone(results);
        }}
      >
        <h2 className="font-semibold">{heading}</h2>
        <p className="mt-2 text-sm text-neutral-500">
          {action === "delete"
            ? t("actionDialog.permanentlyRemoveEveryVersionAndConversationThis")
            : t("actionDialog.keepVersionsAndConversationsTrashedDocsBecome")}
        </p>
        <ul className="my-4 max-h-48 overflow-y-auto border-y border-neutral-200 py-2 text-sm dark:border-neutral-700">
          {items.map((item) => (
            <li key={item.id} className="py-1">
              <span className="break-words">{item.title ?? item.id}</span>
              <span className="ml-2 text-xs text-neutral-500">
                {t(item.state === "active" ? "actionDialog.active" : "common.trashed")}
              </span>
            </li>
          ))}
        </ul>
        {action === "trash" && (
          <textarea
            aria-label={t("actionDialog.sharedTrashMessageOptional")}
            placeholder={t("actionDialog.messageForEachListeningAgentOptional")}
            rows={3}
            value={message}
            disabled={pending}
            onChange={(event) => setMessage(event.target.value)}
            className="w-full border border-neutral-300 bg-transparent p-2 text-sm max-md:text-base dark:border-neutral-700"
          />
        )}
        <div className="mt-4 flex justify-end gap-2">
          <Button type="button" disabled={pending} onClick={onClose}>
            {t("common.cancel")}
          </Button>
          <Button
            type="submit"
            variant={action === "delete" ? "danger" : "primary"}
            disabled={pending}
          >
            {pending ? t("actionDialog.working") : actionLabel}
          </Button>
        </div>
      </form>
    </dialog>
  );
}
