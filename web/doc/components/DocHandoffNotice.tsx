import { commentFetchCommand } from "../doc-handoff.ts";
import { useTranslation } from "../i18n.ts";
import type { useDocHandoff } from "../useDocHandoff.ts";
import { Notification } from "./Notifications.tsx";

export const AGENT_DELIVERY_HELP = "common.checkThatYourAgentSessionIsStill";

export function DocHandoffNotice({ handoff }: { handoff: ReturnType<typeof useDocHandoff> }) {
  const { t } = useTranslation();
  if (!handoff.notice && !handoff.error) return null;
  return (
    <Notification
      title={handoff.error ? t("handoffNotice.agentNotificationFailed") : "Notification submitted"}
      message={handoff.error ? t(AGENT_DELIVERY_HELP) : handoff.notice}
      tone={handoff.error ? "error" : "success"}
      details={handoff.error?.message}
      command={handoff.error ? commentFetchCommand(handoff.docId) : undefined}
      onDismiss={handoff.dismiss}
    />
  );
}
