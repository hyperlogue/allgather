import type { ComponentPropsWithRef, ReactNode } from "react";
import logoUrl from "../../brand/logo-small.svg";
import { useTranslation } from "../i18n.ts";
import { Button, cn, StrokeIcon } from "../ui.tsx";

export function HeaderIconButton({
  className,
  mobileMenu = false,
  children,
  ...props
}: ComponentPropsWithRef<"button"> & { mobileMenu?: boolean }) {
  const expanded = props["aria-expanded"];
  return (
    <Button
      type="button"
      variant={expanded === true || expanded === "true" ? "primary-outline" : "nav"}
      className={cn(
        "h-[calc(1.75rem-2px)] w-7 shrink-0 justify-center p-0!",
        mobileMenu
          ? "max-md:h-auto max-md:w-full max-md:justify-start max-md:gap-2 max-md:px-2! max-md:text-left"
          : "max-md:size-9",
        className,
      )}
      {...props}
    >
      {children}
      {mobileMenu && <span className="md:hidden">{props["aria-label"]}</span>}
    </Button>
  );
}

// Shared visual header; navigation and application-level tools belong to its host.
export function WorkspaceHeader({
  children,
  tools,
  homeHref = "/?view=library",
  onHome,
  embedded = false,
}: {
  children?: ReactNode;
  tools?: ReactNode;
  homeHref?: string;
  onHome?: () => void;
  embedded?: boolean;
}) {
  const { t } = useTranslation();
  return (
    <header
      data-app-header
      className={cn(
        "relative z-40 flex shrink-0 items-center gap-2 border-b border-neutral-300 bg-white py-[2px] pl-3 max-md:flex-wrap max-md:gap-0.5 max-md:pl-1 dark:border-neutral-700 dark:bg-neutral-950",
        embedded ? "min-h-11 pr-2" : "min-h-[calc(2rem+4px)]",
      )}
    >
      <nav
        aria-label={t("workspaceHeader.mainNavigation")}
        className="flex shrink-0 items-center gap-1.5 self-stretch"
      >
        <a
          href={homeHref}
          target="_top"
          title={t("workspaceHeader.docLibrary")}
          aria-label={t("workspaceHeader.docLibrary")}
          onClick={(event) => {
            if (
              event.metaKey ||
              event.ctrlKey ||
              event.shiftKey ||
              event.altKey ||
              event.button !== 0
            )
              return;
            if (onHome) {
              event.preventDefault();
              onHome();
            }
          }}
          className="flex items-center self-stretch text-sm font-semibold text-neutral-800 hover:text-primary-600 max-md:min-h-9 max-md:w-9 max-md:justify-center dark:text-neutral-100 dark:hover:text-primary-400"
        >
          {embedded ? (
            <>
              <StrokeIcon className="size-4">
                <path d="m10 5-7 7 7 7M3 12h18" />
              </StrokeIcon>
              <span className="ml-2 max-md:hidden">{t("workspaceHeader.docLibrary")}</span>
            </>
          ) : (
            <>
              <img src={logoUrl} alt="" className="size-5" />
              <span className="ml-2 max-md:hidden">AllGather</span>
            </>
          )}
        </a>
      </nav>
      {children ? (
        <>
          {!embedded && (
            <span
              aria-hidden="true"
              className="mx-1.5 h-4 w-px shrink-0 bg-neutral-200 max-md:hidden dark:bg-neutral-800"
            />
          )}
          {children}
        </>
      ) : (
        <div className="flex-1" />
      )}
      <div className="flex shrink-0 items-center self-stretch max-md:empty:hidden">{tools}</div>
    </header>
  );
}
