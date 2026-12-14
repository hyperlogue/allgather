import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import type { DocDetail } from "../../../shared/docs.ts";
import { formatBytes } from "../../../shared/format-bytes.ts";
import { getLanguageTag, t as translate, useTranslation } from "../i18n.ts";
import { suspendKeys } from "../keys.ts";
import { CopyMeta, StrokeIcon, useEscape } from "../ui.tsx";
import { AgentName } from "./AgentName.tsx";

const OPEN_DELAY_MS = 350;
const CLOSE_DELAY_MS = 150;

function relativeDocTime(value: string, now: number): string {
  const seconds = (Date.parse(value) - now) / 1000;
  if (Math.abs(seconds) < 60) return translate("libraryRow.justNow");
  const [scale, unit] =
    Math.abs(seconds) < 3600
      ? ([60, "minute"] as const)
      : Math.abs(seconds) < 86400
        ? ([3600, "hour"] as const)
        : Math.abs(seconds) < 604800
          ? ([86400, "day"] as const)
          : Math.abs(seconds) < 2592000
            ? ([604800, "week"] as const)
            : Math.abs(seconds) < 31536000
              ? ([2592000, "month"] as const)
              : ([31536000, "year"] as const);
  return new Intl.RelativeTimeFormat(getLanguageTag(), { numeric: "auto" }).format(
    Math.trunc(seconds / scale),
    unit,
  );
}

function Time({ value, now }: { value: string; now: number }) {
  return (
    <time dateTime={value} title={new Date(value).toLocaleString(getLanguageTag())}>
      {relativeDocTime(value, now)}
    </time>
  );
}

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <>
      <dt className="min-w-0 text-neutral-500 [overflow-wrap:anywhere] dark:text-neutral-400">
        {label}
      </dt>
      <dd className="min-w-0 [overflow-wrap:anywhere]">{children}</dd>
    </>
  );
}

function TitleDetails({ detail }: { detail: DocDetail }) {
  const { t } = useTranslation();
  const latest = detail.versions.at(-1);
  const now = Date.now();
  const kind = {
    page: "Page",
    html: t("kindIcon.htmlDoc"),
    files: t("kindIcon.filesDoc"),
    diff: t("kindIcon.diffDoc"),
  }[detail.kind];
  return (
    <>
      {detail.title && (
        <p className="mb-2 text-sm font-semibold [overflow-wrap:anywhere]">{detail.title}</p>
      )}
      <dl className="grid grid-cols-[fit-content(40%)_minmax(0,1fr)] gap-x-3 gap-y-1 max-md:gap-y-2">
        <Row label={t("titleCard.id")}>
          <span className="font-mono">
            <CopyMeta hint={t("header.copyDocId")} value={detail.id}>
              {detail.id}
            </CopyMeta>
          </span>
        </Row>
        <Row label={t("titleCard.kind")}>{kind}</Row>
        {!!detail.tags?.length && (
          <Row label="Tags">
            <span className="[overflow-wrap:anywhere]">{detail.tags.join(" · ")}</span>
          </Row>
        )}
        {detail.state === "trashed" && (
          <Row label={t("titleCard.state")}>{t("common.trashed")}</Row>
        )}
        {latest && (
          <Row label={t("titleCard.latest")}>
            v{latest.seq} · <Time value={latest.publishedAt} now={now} />
          </Row>
        )}
        <Row label={t("titleCard.created")}>
          <Time value={detail.createdAt} now={now} />
        </Row>
        <Row label={t("titleCard.updated")}>
          <Time value={detail.updatedAt} now={now} />
        </Row>
        {detail.createdBy.role === "agent" && (
          <Row label={t("titleCard.publisher")}>
            <AgentName id={detail.createdBy.sessionId} labels={detail.agentLabels} />
          </Row>
        )}
        <Row label={t("titleCard.storage")}>{formatBytes(detail.storage.totalBytes)}</Row>
        {Object.entries(detail.meta).map(([key, value]) => (
          <Row key={key} label={key}>
            {value}
          </Row>
        ))}
      </dl>
    </>
  );
}

function TitleButton({
  detail,
  cardId,
  open,
  onOpen,
}: {
  detail: DocDetail;
  cardId: string;
  open: boolean;
  onOpen: () => void;
}) {
  const label = detail.title || detail.id;
  return (
    <button
      type="button"
      aria-controls={open ? cardId : undefined}
      aria-expanded={open}
      data-doc-title
      aria-haspopup="dialog"
      onClick={(event) => {
        event.currentTarget.focus({ preventScroll: true });
        onOpen();
      }}
      className="min-w-0 cursor-default truncate rounded-sm pr-2 text-left text-sm font-semibold focus-visible:outline-2 focus-visible:outline-primary-500 max-md:self-stretch"
    >
      <span className="block truncate">{label}</span>
      {!!detail.tags?.length && (
        <span className="block truncate text-xs font-normal text-neutral-600 dark:text-neutral-400">
          {detail.tags.join(" · ")}
        </span>
      )}
    </button>
  );
}

function showTitleDialog(node: HTMLDialogElement | null) {
  if (!node) return;
  const trigger = document.activeElement;
  node.showModal();
  const resume = suspendKeys();
  return () => {
    node.close();
    resume();
    if (
      trigger instanceof HTMLElement &&
      trigger.isConnected &&
      (document.activeElement === document.body || node.contains(document.activeElement))
    )
      trigger.focus({ preventScroll: true });
  };
}

function MobileTitleCard({ detail }: { detail: DocDetail }) {
  const { t } = useTranslation();
  const cardId = useId();
  const [open, setOpen] = useState(false);
  return (
    <>
      <TitleButton detail={detail} cardId={cardId} open={open} onOpen={() => setOpen(true)} />
      {open && (
        <dialog
          ref={showTitleDialog}
          id={cardId}
          aria-label={t("titleCard.label")}
          data-doc-title-card
          onKeyDown={(event) => event.stopPropagation()}
          onCancel={(event) => {
            event.preventDefault();
            setOpen(false);
          }}
          onClick={(event) => {
            if (event.target === event.currentTarget) setOpen(false);
          }}
          className="m-auto max-h-[calc(100dvh-2rem)] w-[calc(100%-2rem)] max-w-sm overflow-hidden rounded-xl border border-neutral-300 bg-white p-0 text-sm font-normal text-neutral-900 r3-modal open:flex open:flex-col backdrop:bg-black/40 dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
        >
          <div className="flex shrink-0 items-center justify-between border-b border-neutral-200 pl-4 pr-1 dark:border-neutral-800">
            <h2 className="font-semibold">{t("titleCard.label")}</h2>
            <button
              type="button"
              aria-label={t("common.close")}
              onClick={() => setOpen(false)}
              className="flex size-11 shrink-0 items-center justify-center rounded-md focus-visible:outline-2 focus-visible:outline-primary-500"
            >
              <StrokeIcon className="size-5">
                <path d="M6 6l12 12M18 6L6 18" />
              </StrokeIcon>
            </button>
          </div>
          <div className="overflow-y-auto overscroll-contain p-4">
            <TitleDetails detail={detail} />
          </div>
        </dialog>
      )}
    </>
  );
}

function DesktopTitleCard({ detail }: { detail: DocDetail }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cardId = useId();
  const schedule = (next: boolean, delay: number) => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => setOpen(next), delay);
  };
  useEffect(
    () => () => {
      if (timer.current) clearTimeout(timer.current);
    },
    [],
  );
  useEscape(open, () => setOpen(false));
  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: pointer hover and focus-within open the card; the title button is the keyboard control.
    <div
      className="relative flex min-w-0 items-center self-stretch"
      onPointerEnter={(event) => {
        if (event.pointerType === "mouse") schedule(true, OPEN_DELAY_MS);
      }}
      onPointerLeave={(event) => {
        if (event.pointerType === "mouse") schedule(false, CLOSE_DELAY_MS);
      }}
      onFocus={(event) => {
        if (event.target.matches(":focus-visible")) schedule(true, 0);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) schedule(false, 0);
      }}
    >
      <TitleButton detail={detail} cardId={cardId} open={open} onOpen={() => schedule(true, 0)} />
      {open && (
        <div
          id={cardId}
          role="dialog"
          aria-label={t("titleCard.label")}
          data-doc-title-card
          className="absolute left-0 top-full z-50 mt-1 w-80 max-w-[calc(100vw-1rem)] rounded-lg border border-neutral-300 bg-white p-3 text-xs font-normal text-neutral-900 r3-popover dark:border-neutral-700 dark:bg-neutral-950 dark:text-neutral-100"
        >
          <TitleDetails detail={detail} />
        </div>
      )}
    </div>
  );
}

export function DocTitleCard({ detail, mobile }: { detail: DocDetail; mobile: boolean }) {
  return mobile ? <MobileTitleCard detail={detail} /> : <DesktopTitleCard detail={detail} />;
}
