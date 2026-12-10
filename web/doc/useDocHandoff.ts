import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { type DocDetail, type DocNotification, hasUnsentDocThread } from "../../shared/docs.ts";
import { call } from "../api.ts";
import { useOutgoingCount } from "./discussion-outbox-ui.tsx";
import { useDocDraftCount } from "./doc-drafts.ts";
import { useDiscussionHandoffReceipt } from "./doc-handoff.ts";
import { useThreadStatusPending } from "./doc-thread-status.ts";
import { useDocClient } from "./doc-ui-context.tsx";
import { useTranslation } from "./i18n.ts";
import { useCopyFlash } from "./ui.tsx";

// The navbar and panel share delivery rules, receipts, and a mutation key so
// either control can send a batch without duplicating an in-flight handoff.
export function useDocHandoff(detail: DocDetail, version?: number | null) {
  const { t } = useTranslation();
  const docApi = useDocClient();
  const qc = useQueryClient();
  const mutationKey = ["doc-handoff", detail.id];
  const isPending = useIsMutating({ mutationKey }) > 0;
  const draftCount = useDocDraftCount(detail.id);
  const outgoing = useOutgoingCount(detail.id);
  const savingStatus = useThreadStatusPending(detail.id);
  const comments = useMemo(
    () => detail.events.flatMap((event) => (event.comment ? [event.comment] : [])),
    [detail.events],
  );
  const receipt = useDiscussionHandoffReceipt(detail.id, detail.threads, comments);
  const { flash: showSent } = useCopyFlash(3000);
  const [notice, setNotice] = useState("");
  const { data: watchers = [], isPending: loadingWatchers } = useQuery({
    queryKey: ["doc-watchers", detail.id],
    queryFn: () => docApi.watchers(detail.id),
  });
  const pending =
    detail.threads.filter(hasUnsentDocThread).length +
    comments.filter((comment) => comment.author.role === "human" && comment.sentAt === null).length;
  const disabledReason =
    detail.state === "trashed"
      ? t("useDocHandoff.restoreTheDocToSendComments")
      : outgoing
        ? t("outbox.waitForMessages")
        : loadingWatchers
          ? t("useDocHandoff.checkingForAnAgent")
          : !watchers.length
            ? null
            : savingStatus
              ? t("useDocHandoff.savingThreadStatus")
              : draftCount
                ? t("useDocHandoff.postOrDiscardDraftsBeforeSendingComments")
                : !pending
                  ? t("useDocHandoff.noNewCommentsOrStatusChangesTo")
                  : receipt.hashes === null
                    ? t("useDocHandoff.checkingPendingComments")
                    : receipt.covered
                      ? t("useDocHandoff.alreadySentAddOrUpdateAComment")
                      : null;
  const mutation = useMutation({
    mutationKey,
    mutationFn: async (recipients: string[]) => {
      setNotice("");
      if (recipients.length) {
        const snapshot = receipt.begin();
        if (!snapshot) throw new Error(t("useDocHandoff.pendingCommentsAreStillLoadingTryAgain"));
        const result = await call<{ notification: DocNotification }>("docs_submit", {
          doc_id: detail.id,
          recipients,
          operation_key: crypto.randomUUID(),
        });
        if (result.notification.state !== "sent" && result.notification.state !== "queued")
          throw new Error(
            result.notification.state === "failed"
              ? result.notification.error
              : t("useDocHandoff.noAgentAcceptedTheNotification"),
          );
        receipt.remember(snapshot);
        setNotice(
          "Notification submitted. Check the delivery details above the doc; model processing is unconfirmed.",
        );
        showSent();
        return result;
      }
    },
    onSettled: () =>
      Promise.all([
        qc.invalidateQueries({ queryKey: ["doc", detail.id] }),
        qc.invalidateQueries({ queryKey: ["doc-watchers", detail.id] }),
      ]),
  });
  return {
    docId: detail.id,
    version,
    watchers,
    draftCount,
    pending,
    disabledReason,
    isPending,
    showAction: detail.state === "active",
    label: "Send to agents",
    notice,
    error: mutation.error,
    dismiss: () => {
      setNotice("");
      mutation.reset();
    },
    send: (recipients: string[]) => mutation.mutateAsync(recipients),
  };
}
