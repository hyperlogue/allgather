import { useQuery } from "@tanstack/react-query";
import { useId, useLayoutEffect, useRef, useState } from "react";
import type { Page } from "../../../shared/contracts.ts";
import {
  docSearchTerms,
  SEARCH_QUERY_LENGTH,
  searchTextMatches,
} from "../../../shared/doc-search.ts";
import type { Doc, DocDetail, DocSearchResponse, DocVersion } from "../../../shared/docs.ts";
import { documentIdPattern } from "../../../shared/library.ts";
import { call } from "../../api.ts";
import { docLocationSearch } from "../doc-navigation.ts";
import { useTranslation } from "../i18n.ts";
import { suspendKeys } from "../keys.ts";
import { previewLinkAction } from "../preview-links.ts";
import { Button, StrokeIcon } from "../ui.tsx";
import { DocKindIcon } from "./DocKindIcon.tsx";

type Target = { id: string; versionSeq: number | null };

export function pageLinkTarget(query: string, origin: string): Target | "invalid" | null {
  let [id, ...versions] = query.split("@");
  if (!documentIdPattern.test(id)) {
    if (!/^(?:[a-z][a-z\d+.-]*:|\/|\?)/i.test(query))
      return query.startsWith("doc_") && versions.length ? "invalid" : null;
    let url: URL;
    try {
      url = new URL(query, origin);
    } catch {
      return "invalid";
    }
    if (url.username || url.password) return "invalid";
    const link = previewLinkAction(url.href, false, origin);
    if (link?.kind !== "doc") return "invalid";
    id = link.id;
    versions = url.searchParams.getAll("version");
  }
  if (!versions.length) return { id, versionSeq: null };
  if (versions.length !== 1 || !/^[1-9]\d*$/.test(versions[0])) return "invalid";
  const versionSeq = Number(versions[0]);
  return Number.isSafeInteger(versionSeq) ? { id, versionSeq } : "invalid";
}

type Choice = { doc: Doc; version: DocVersion | null };

async function findLinks(
  query: string,
  target: Target | null,
  signal: AbortSignal,
): Promise<Choice[]> {
  if (target) {
    const doc = await call<DocDetail>("docs_get", { doc_id: target.id });
    if (doc.state !== "active") return [];
    const versions = doc.versions.toReversed().map((version) => ({ doc, version }));
    return target.versionSeq === null
      ? [{ doc, version: null }, ...versions]
      : versions.filter(({ version }) => version.seq === target.versionSeq);
  }
  if (!query) {
    const { items } = await call<Page<Doc>>("docs_list", { state: "active", limit: 12 });
    return items.map((doc) => ({ doc, version: null }));
  }
  const terms = docSearchTerms(query);
  if (!terms.length || query.length > SEARCH_QUERY_LENGTH) return [];
  await new Promise((resolve) => setTimeout(resolve, 150));
  signal.throwIfAborted();
  const { docs } = await call<DocSearchResponse>("docs_search", {
    query,
    state: "active",
    type: "content",
    limit: 50,
  });
  const titleHit = (doc: Doc) => Number(searchTextMatches(doc.title ?? "", terms));
  return docs.sort((a, b) => titleHit(b) - titleHit(a)).map((doc) => ({ doc, version: null }));
}

function showLinkDialog(node: HTMLDialogElement | null) {
  if (!node) return;
  node.showModal();
  const resume = suspendKeys();
  return () => {
    node.close();
    resume();
  };
}

export function PageLinkDialog({
  id,
  onInsert,
  onClose,
}: {
  id: string;
  onInsert: (title: string, href: string) => void;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const listId = useId();
  const input = useRef<HTMLInputElement>(null);
  const [value, setValue] = useState("");
  const [cursor, setCursor] = useState(0);
  const query = value.trim();
  const target = pageLinkTarget(query, location.origin);
  const results = useQuery({
    queryKey: ["page-links", target ?? { query }],
    queryFn: ({ signal }) => (target === "invalid" ? [] : findLinks(query, target, signal)),
    retry: false,
    networkMode: "always",
    gcTime: 0,
  });
  const choices = (results.data ?? []).filter(({ doc }) => target || doc.id !== id);
  const index = Math.min(cursor, choices.length - 1);
  const selected = index >= 0 ? `${listId}-${index}` : undefined;
  useLayoutEffect(() => {
    if (selected) document.getElementById(selected)?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const title = (doc: Doc) => doc.title || t("agents.untitledDocument");
  const insert = ({ doc, version }: Choice) =>
    onInsert(
      title(doc) + (version ? ` · v${version.seq}` : ""),
      `/${doc.id}${docLocationSearch({ versionSeq: version?.seq ?? null })}`,
    );
  const label = target
    ? t("pageLinks.target")
    : query
      ? t("pageLinks.results")
      : t("pageLinks.recent");
  const kinds = {
    page: t("pageLinks.page"),
    files: t("common.files"),
    diff: t("home.diff"),
    html: t("home.html"),
  };
  return (
    <dialog
      ref={showLinkDialog}
      className="page-links"
      aria-label={t("pageLinks.title")}
      onKeyDown={(event) => event.stopPropagation()}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <div className="page-links-search">
        <StrokeIcon className="size-4 shrink-0">
          <circle cx="10" cy="10" r="7" />
          <path d="m15 15 6 6" />
        </StrokeIcon>
        <input
          ref={input}
          role="combobox"
          aria-label={t("pageLinks.search")}
          placeholder={t("pageLinks.search")}
          aria-autocomplete="list"
          aria-controls={listId}
          aria-expanded="true"
          aria-activedescendant={selected}
          autoComplete="off"
          autoCapitalize="none"
          spellCheck={false}
          value={value}
          onChange={(event) => {
            setValue(event.target.value);
            setCursor(0);
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || !choices.length) return;
            if (event.key === "Enter") {
              event.preventDefault();
              insert(choices[index]);
            } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault();
              setCursor(
                (index + (event.key === "ArrowDown" ? 1 : -1) + choices.length) % choices.length,
              );
            }
          }}
        />
        <Button
          type="button"
          variant="ghost"
          className="size-8 justify-center px-0"
          aria-label={t("common.close")}
          onClick={onClose}
        >
          <StrokeIcon className="size-4">
            <path d="M6 6l12 12M18 6 6 18" />
          </StrokeIcon>
        </Button>
      </div>
      <div className="page-links-heading">{label}</div>
      <div id={listId} role="listbox" aria-label={label} aria-busy={results.isPending}>
        {choices.map((choice, i) => (
          <button
            key={`${choice.doc.id}@${choice.version?.seq ?? ""}`}
            id={`${listId}-${i}`}
            type="button"
            role="option"
            tabIndex={-1}
            aria-selected={index === i}
            title={`${title(choice.doc)} · ${choice.doc.id}`}
            onMouseMove={() => setCursor(i)}
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => insert(choice)}
          >
            <DocKindIcon kind={choice.doc.kind} />
            <span className="page-links-title truncate">{title(choice.doc)}</span>
            {choice.version && (
              <span className="font-mono text-2xs">
                {t("common.v", { seq: choice.version.seq })}
              </span>
            )}
            <span className="max-w-1/3 truncate text-2xs">
              {choice.version?.label || kinds[choice.doc.kind]}
            </span>
            <span className="page-links-return" aria-hidden="true" title={t("pageLinks.insert")}>
              ↵
            </span>
          </button>
        ))}
      </div>
      {!choices.length && (
        <div className="page-links-status" role="status">
          {results.isError ? (
            <>
              {t(target ? "pageLinks.unavailable" : "pageLinks.failed")}
              <Button
                type="button"
                onClick={() => {
                  input.current?.focus();
                  void results.refetch();
                }}
              >
                {t("common.retry")}
              </Button>
            </>
          ) : results.isPending ? (
            t("home.loadingDocs")
          ) : target === "invalid" ? (
            t("pageLinks.invalid")
          ) : target?.versionSeq ? (
            t("common.versionUnavailable", { selected: target.versionSeq })
          ) : target ? (
            t("pageLinks.unavailable")
          ) : query ? (
            t("pageLinks.noMatches")
          ) : (
            t("pageLinks.empty")
          )}
        </div>
      )}
    </dialog>
  );
}
