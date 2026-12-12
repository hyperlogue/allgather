import { useMutation } from "@tanstack/react-query";
import { useState } from "react";
import type { Doc } from "../../../shared/docs.ts";
import { call } from "../../api.ts";
import { useTranslation } from "../i18n.ts";
import { Button } from "../ui.tsx";

export function DocTags({ doc, updated }: { doc: Doc; updated: () => Promise<void> }) {
  const { t } = useTranslation();
  const [name, setName] = useState("");
  const change = useMutation({
    mutationFn: ({ tag, assigned }: { tag: string; assigned: boolean }) =>
      call("docs_tag", { doc_id: doc.id, tag, assigned, operation_key: crypto.randomUUID() }),
    onSuccess: async (_, { assigned }) => {
      if (assigned) setName("");
      await updated();
    },
  });
  return (
    <details className="mb-3 border-b border-(--border) pb-3 text-sm">
      <summary className="cursor-pointer font-medium">
        {t("agents.tags")}
        {doc.tags?.length ? ` (${doc.tags.length})` : ""}
      </summary>
      <div className="mt-2 flex flex-wrap gap-1">
        {doc.tags?.map((tag) => (
          <span
            key={tag}
            className="inline-flex items-center gap-1 rounded bg-(--bg-raised) px-2 py-1 text-xs"
          >
            {tag}
            {doc.state === "active" && (
              <button
                type="button"
                disabled={change.isPending}
                aria-label={t("agents.removeTag", { tag })}
                onClick={() => change.mutate({ tag, assigned: false })}
              >
                ×
              </button>
            )}
          </span>
        ))}
      </div>
      {doc.state === "active" && (
        <form
          className="mt-2 flex gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (name.trim()) change.mutate({ tag: name.trim(), assigned: true });
          }}
        >
          <input
            aria-label={t("agents.newTag")}
            placeholder={t("agents.newTag")}
            className="min-w-0 flex-1 rounded border border-(--border-control) bg-(--bg-field) px-2"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={256}
          />
          <Button type="submit" disabled={change.isPending || !name.trim()}>
            {t("agents.addTag")}
          </Button>
        </form>
      )}
      {change.error && (
        <p role="alert" className="text-(--danger)">
          {change.error.message}
        </p>
      )}
    </details>
  );
}
