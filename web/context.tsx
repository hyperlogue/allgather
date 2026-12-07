import { useEffect, useState } from "react";
import type { Page, Relation } from "../shared/contracts.ts";
import { call } from "./api.ts";
import { Banner, Button, Dialog, ErrorText } from "./ui.tsx";

interface Entity {
  id: string;
  kind: string;
  project_id: string | null;
  deleted_at: string | null;
  label: string | null;
  value: Record<string, unknown> | null;
}
interface Context {
  entity: Entity;
  neighbors: Entity[];
  relations: Page<Relation>;
}
function title(e: Entity) {
  if (e.deleted_at) return `${e.label ?? e.id} · Deleted`;
  return String(e.value?.title ?? e.value?.label ?? e.value?.name ?? e.value?.message ?? e.id);
}
function destination(e: Entity) {
  if (e.deleted_at) return null;
  const v = e.value;
  if (e.kind === "task")
    return `/?view=tasks&task=${encodeURIComponent(e.id)}&project=${encodeURIComponent(e.project_id ?? "")}`;
  if (e.kind === "session") return `/?view=sessions&session=${encodeURIComponent(e.id)}`;
  if (e.kind.startsWith("artifact")) {
    const id = e.kind === "artifact" ? e.id : String(v?.artifactId ?? e.id.split("@")[0]);
    return `/?view=library&doc=${encodeURIComponent(id)}${v?.seq ? `&version=${v.seq}` : ""}`;
  }
  return null;
}
export function ContextLink({ id, label = "View context" }: { id: string; label?: string }) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="quiet" onClick={() => setOpen(true)}>
        {label}
      </Button>
      {open && <ContextDialog id={id} close={() => setOpen(false)} />}
    </>
  );
}

export function ContextDialog({ id, close }: { id: string; close: () => void }) {
  const [selected, setSelected] = useState(id),
    [data, setData] = useState<Context | null>(null),
    [error, setError] = useState("");
  useEffect(() => {
    let live = true;
    setData(null);
    setError("");
    void call<Context>("links_context", { entity_id: selected, limit: 100 })
      .then((data) => live && setData(data))
      .catch((e) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [selected]);
  return (
    <Dialog title="Connected work" close={close}>
      <ErrorText>{error}</ErrorText>
      {!data && !error && (
        <p className="muted" role="status">
          Loading connected work…
        </p>
      )}
      {data && (
        <>
          <p className="muted small">{data.entity.kind.replaceAll("_", " ")}</p>
          <h2>{title(data.entity)}</h2>
          {destination(data.entity) && (
            <p>
              <a href={destination(data.entity)!}>Open {data.entity.kind.replaceAll("_", " ")}</a>
            </p>
          )}
          {data.entity.deleted_at && (
            <Banner>
              Deleted {new Date(data.entity.deleted_at).toLocaleString()}. Its identity and context
              links remain; the content is unavailable.
            </Banner>
          )}
          {data.entity.value?.body !== undefined && (
            <p className="context-body">{String(data.entity.value.body)}</p>
          )}
          <ul className="plain-list">
            {data.relations.items.map((r) => {
              const other = data.neighbors.find(
                (n) => n.id === (r.source_id === data.entity.id ? r.target_id : r.source_id),
              );
              return other ? (
                <li key={r.id}>
                  <span>
                    <small>
                      {r.type === "originated_from"
                        ? r.source_id === data.entity.id
                          ? "Origins"
                          : "Led to"
                        : r.type}{" "}
                      · {other.kind.replaceAll("_", " ")}
                    </small>
                    <Button variant="quiet" onClick={() => setSelected(other.id)}>
                      {title(other)}
                    </Button>
                    {r.reason && <p>{r.reason}</p>}
                  </span>
                </li>
              ) : null;
            })}
          </ul>
          {!data.relations.total && <p className="muted">No context links yet.</p>}
          <details>
            <summary>Record details</summary>
            <pre>{JSON.stringify(data.entity.value, null, 2)}</pre>
          </details>
        </>
      )}
    </Dialog>
  );
}
