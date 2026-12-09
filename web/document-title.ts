import { useEffect } from "react";

export const documentTitle = (title: string | null | undefined) =>
  `${title || "Untitled document"} · AllGather`;

export function useDocumentTitle(title: string | null) {
  useEffect(() => {
    if (title === null) return;
    const previous = document.title;
    document.title = title;
    return () => {
      document.title = previous;
    };
  }, [title]);
}
