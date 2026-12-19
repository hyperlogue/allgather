import type { DocReview } from "../../../shared/docs.ts";
import { cn } from "../ui.tsx";

export function reviewState(reviews: DocReview[]) {
  if (reviews.some((r) => r.status === "open" && r.assignee.kind === "owner")) return "pending";
  if (reviews.some((r) => r.status === "open")) return "agent";
  return reviews.length > 0 ? "approved" : "request";
}

const colors = {
  request: "",
  pending: "text-(--accent)",
  agent: "text-[#7151bb] dark:text-[#b6a0ff]",
  approved: "text-[#12774d] dark:text-[#69d6a3]",
};

export function ReviewIcon({
  state,
  className = "size-4",
}: {
  state: ReturnType<typeof reviewState>;
  className?: string;
}) {
  return (
    <svg
      aria-hidden="true"
      className={cn(className, colors[state])}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {state === "pending" ? (
        <>
          <path
            fill="currentColor"
            stroke="none"
            fillRule="evenodd"
            d="M6.3.65h3.4c1 0 1.65.56 1.75 1.4h.5a2.3 2.3 0 0 1 2.3 2.3v8.55a2.3 2.3 0 0 1-2.3 2.3h-7.9a2.3 2.3 0 0 1-2.3-2.3V4.35a2.3 2.3 0 0 1 2.3-2.3h.5c.1-.84.75-1.4 1.75-1.4ZM6.7 2a.65.65 0 0 0 0 1.3h2.6a.65.65 0 0 0 0-1.3ZM12.28 9.23a4.28 4.28 0 1 1-8.56 0 4.28 4.28 0 1 1 8.56 0Z"
          />
          <path d="M8 6.85v2.5l1.7 1" strokeWidth="1.35" />
        </>
      ) : (
        <>
          <path d="M5.25 2.75H4.1A1.6 1.6 0 0 0 2.5 4.35v8.55a1.6 1.6 0 0 0 1.6 1.6h7.8a1.6 1.6 0 0 0 1.6-1.6V4.35a1.6 1.6 0 0 0-1.6-1.6h-1.15" />
          <rect x="5.35" y="1.35" width="5.3" height="2.8" rx="1.05" />
          {state === "request" && <path d="M5.8 9.2h4.4M8 7v4.4" strokeWidth="1.55" />}
          {state === "approved" && <path d="M5.1 9.05l1.97 2.05L11 7.05" strokeWidth="1.7" />}
          {state === "agent" && (
            <>
              <path d="M8 6v1.5" />
              <path
                fill="currentColor"
                stroke="none"
                fillRule="evenodd"
                d="M6.1 7.1h3.8q1.7 0 1.7 1.7v2q0 1.7-1.7 1.7H6.1q-1.7 0-1.7-1.7v-2q0-1.7 1.7-1.7ZM6 9.35a.65.65 0 0 1 1.3 0v.9a.65.65 0 0 1-1.3 0ZM8.7 9.35a.65.65 0 0 1 1.3 0v.9a.65.65 0 0 1-1.3 0Z"
              />
            </>
          )}
        </>
      )}
    </svg>
  );
}
