import { keysSuspended } from "./keys.ts";

export function docComposerField(id: string): HTMLTextAreaElement | null {
  const fields = document.querySelectorAll<HTMLTextAreaElement>(
    `[data-doc-composer="${CSS.escape(id)}"]:not([data-comment-to]) textarea`,
  );
  return (
    [...fields].find(
      (field) => !field.disabled && !field.closest("[inert]") && field.getClientRects().length > 0,
    ) ?? null
  );
}

export function focusDocComposer(id: string): boolean {
  if (keysSuspended()) return false;
  const field = docComposerField(id);
  if (!field) return false;
  field.focus({ preventScroll: true });
  field.setSelectionRange(field.value.length, field.value.length);
  return true;
}
