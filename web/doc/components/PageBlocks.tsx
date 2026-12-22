import type { BlockNoteEditor, PartialBlock } from "@blocknote/core";
import { filterSuggestionItems, insertOrUpdateBlockForSlashMenu } from "@blocknote/core/extensions";
import {
  SuggestionMenuController,
  type SuggestionMenuProps,
  useBlockNoteEditor,
  useSuggestionMenuKeyboardHandler,
} from "@blocknote/react";
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import { t, useTranslation } from "../i18n.ts";
import { StrokeIcon } from "../ui.tsx";

function heading(level: 1 | 2 | 3, numeral: string) {
  return {
    title: t("pageBlocks.heading", { level }),
    aliases: [`h${level}`, `heading ${level}`, "#".repeat(level)],
    icon: `M3 5v14M12 5v14M3 12h9${numeral}`,
    block: { type: "heading", props: { level } } as const,
  };
}

function choices(query: string) {
  return filterSuggestionItems(
    [
      {
        title: t("pageBlocks.paragraph"),
        aliases: ["text", "paragraph", "正文"],
        icon: "M4 8V5h16v3M12 5v14M9 19h6",
        block: { type: "paragraph" },
      },
      heading(1, "M16 13l3-2v8"),
      heading(2, "M16 13a2.4 2.4 0 1 1 4 1.5L16 19h5"),
      heading(3, "M16 11h5l-3 3a2.5 2.5 0 1 1-1.5 4.5"),
      {
        title: t("pageBlocks.bulletListItem"),
        aliases: ["bullet", "unordered list", "ul", "项目符号"],
        icon: "M4 6h.5M4 12h.5M4 18h.5M9 6h11M9 12h11M9 18h11",
        block: { type: "bulletListItem" },
      },
      {
        title: t("pageBlocks.numberedListItem"),
        aliases: ["number", "ordered list", "ol", "编号"],
        icon: "M3 5l2-1v5M3 15a1.6 1.6 0 1 1 3 1l-3 4h3M10 6h11M10 12h11M10 18h11",
        block: { type: "numberedListItem" },
      },
      {
        title: t("pageBlocks.checkListItem"),
        aliases: ["check", "todo", "task", "任务"],
        icon: "M8 12l3 3 5-6M6 4h12q2 0 2 2v12q0 2-2 2H6q-2 0-2-2V6q0-2 2-2Z",
        block: { type: "checkListItem" },
      },
      {
        title: t("pageBlocks.quote"),
        aliases: ["quote", "blockquote"],
        icon: "M5 4v16M10 7h10M10 12h10M10 17h6",
        block: { type: "quote" },
      },
      {
        title: t("pageBlocks.codeBlock"),
        aliases: ["code", "snippet"],
        icon: "M7 7l-5 5 5 5M17 7l5 5-5 5M14 4l-4 16",
        block: { type: "codeBlock" },
      },
      {
        title: t("pageBlocks.divider"),
        aliases: ["divider", "line", "hr", "---"],
        icon: "M3 12h18M10 5l2 2 2-2M10 19l2-2 2 2",
        block: { type: "divider" },
      },
      {
        title: t("pageBlocks.link"),
        aliases: ["link", "document", "page", "页面"],
        icon: "M9 15l6-6M10 7l2-2a5 5 0 0 1 7 7l-2 2M14 17l-2 2a5 5 0 0 1-7-7l2-2",
        block: null,
      },
    ] satisfies { title: string; aliases: string[]; icon: string; block: PartialBlock | null }[],
    query.trim(),
  );
}

type Choice = ReturnType<typeof choices>[number];

function BlockList({
  id = "bn-suggestion-menu",
  items,
  selectedIndex,
  loadingState,
  onItemClick,
}: SuggestionMenuProps<Choice> & { id?: string }) {
  const { t } = useTranslation();
  const selected = useRef<HTMLButtonElement>(null);
  const active = selectedIndex === undefined ? undefined : items[selectedIndex];
  const activeId = active && `${id}-item-${selectedIndex}`;
  useLayoutEffect(() => {
    if (activeId) selected.current?.scrollIntoView({ block: "nearest" });
  }, [activeId]);
  return (
    <div className="page-block-list" role="listbox" id={id} aria-label={t("pageBlocks.insert")}>
      {items.map((item, index) => (
        <button
          key={item.aliases[0]}
          type="button"
          role="option"
          tabIndex={-1}
          id={`${id}-item-${index}`}
          aria-selected={item === active}
          ref={item === active ? selected : undefined}
          onMouseDown={(event) => event.preventDefault()}
          onClick={() => onItemClick?.(item)}
        >
          <StrokeIcon strokeWidth={1.7}>
            <path d={item.icon} />
          </StrokeIcon>
          {item.title}
          <span aria-hidden="true">/{item.aliases[0]}</span>
        </button>
      ))}
      {loadingState === "loaded" && !items.length && (
        <div role="status">{t("pageBlocks.empty")}</div>
      )}
    </div>
  );
}

const slashChoices = async (query: string) => choices(query);

export function PageBlocks({ onLinkDocument }: { onLinkDocument: () => void }) {
  const editor = useBlockNoteEditor();
  return (
    <SuggestionMenuController
      triggerCharacter="/"
      shouldOpen={({ selection: { $from } }) =>
        !$from.parent.type.isInGroup("tableContent") &&
        (!$from.parentOffset || /\s$/.test($from.nodeBefore?.text ?? ""))
      }
      getItems={slashChoices}
      suggestionMenuComponent={BlockList}
      onItemClick={({ block }) => {
        if (block) insertOrUpdateBlockForSlashMenu(editor, block);
        else onLinkDocument();
      }}
      floatingUIOptions={{ useFloatingOptions: { strategy: "fixed" } }}
    />
  );
}

export function PageBlockTrigger({
  editor,
  onLinkDocument,
  className,
  children,
  disabled,
}: {
  editor: BlockNoteEditor;
  onLinkDocument: () => void;
  className: string;
  children: ReactNode;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);

  useLayoutEffect(() => {
    const button = trigger.current;
    const menu = panel.current;
    if (!button || !menu || !open) return;
    if (disabled) {
      menu.hidePopover();
      return;
    }
    const viewport = window.visualViewport;
    const place = () => {
      const rect = button.getBoundingClientRect();
      const width = viewport?.width ?? innerWidth;
      const height = viewport?.height ?? innerHeight;
      const top = viewport?.offsetTop ?? 0;
      const left = viewport?.offsetLeft ?? 0;
      const below = Math.max(top + 8, rect.bottom + 6);
      const above = Math.min(top + height - 8, rect.top - 6);
      const space = top + height - below - 8;
      const flip = space < 200 && above - top - 8 > space;
      menu.style.maxWidth = `${width - 16}px`;
      menu.style.maxHeight = `${flip ? above - top - 8 : space}px`;
      menu.style.left = `${Math.max(left + 8, Math.min(rect.left, left + width - menu.offsetWidth - 8))}px`;
      menu.style.top = `${flip ? above - menu.offsetHeight : below}px`;
    };
    place();
    const resize = new ResizeObserver(place);
    resize.observe(menu);
    menu.querySelector("input")?.focus({ preventScroll: true });
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    viewport?.addEventListener("resize", place);
    viewport?.addEventListener("scroll", place);
    return () => {
      resize.disconnect();
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
      viewport?.removeEventListener("resize", place);
      viewport?.removeEventListener("scroll", place);
    };
  }, [open, disabled]);

  const choose = ({ block }: Choice) => {
    panel.current?.hidePopover();
    if (!block) return onLinkDocument();
    const current = editor.getTextCursorPosition().block;
    if (current.type === "paragraph" && !current.content.length && block.type !== "paragraph") {
      editor.focus();
      insertOrUpdateBlockForSlashMenu(editor, block);
      return;
    }
    const [inserted] = editor.insertBlocks([block], current, "after");
    let cursor = inserted;
    if (inserted.type === "divider") {
      const next = editor.getNextBlock(inserted);
      cursor =
        next && Array.isArray(next.content)
          ? next
          : editor.insertBlocks([{ type: "paragraph" }], inserted, "after")[0];
    }
    editor.setTextCursorPosition(cursor, "start");
    editor.focus();
  };

  return (
    <>
      <button
        ref={trigger}
        type="button"
        className={className}
        disabled={disabled}
        aria-label={t("pageBlocks.insert")}
        title={t("pageBlocks.insert")}
        popoverTarget={id}
        aria-haspopup="dialog"
        aria-expanded={open}
      >
        {children}
      </button>
      <div
        id={id}
        ref={panel}
        className="page-block-popup"
        role="dialog"
        aria-label={t("pageBlocks.insert")}
        popover="auto"
        onToggle={(event) => setOpen(event.newState === "open")}
      >
        {open && <BlockSearch choose={choose} />}
      </div>
    </>
  );
}

function BlockSearch({ choose }: { choose: (item: Choice) => void }) {
  const { t } = useTranslation();
  const id = useId();
  const [query, setQuery] = useState("");
  const items = choices(query.replace(/^\//, ""));
  const { selectedIndex, setSelectedIndex, handler } = useSuggestionMenuKeyboardHandler(
    items,
    choose,
  );
  return (
    <>
      <input
        role="combobox"
        aria-label={t("pageBlocks.search")}
        placeholder={t("pageBlocks.search")}
        aria-controls={id}
        aria-expanded="true"
        aria-activedescendant={items.length ? `${id}-item-${selectedIndex}` : undefined}
        autoComplete="off"
        value={query}
        onChange={(event) => {
          setQuery(event.target.value);
          setSelectedIndex(0);
        }}
        onKeyDown={(event) => {
          if (!event.nativeEvent.isComposing) handler(event);
        }}
      />
      <BlockList
        id={id}
        items={items}
        selectedIndex={selectedIndex}
        loadingState="loaded"
        onItemClick={choose}
      />
    </>
  );
}
