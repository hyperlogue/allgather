import { useEffect, useState } from "react";
import type { Page, Relation } from "../shared/contracts.ts";
import { call } from "./api.ts";
import { docHref, sessionHref, taskHref } from "./route.ts";
import { Banner, Button, Dialog, ErrorText, IconButton } from "./ui.tsx";

interface Entity {
  id: string;
  kind: string;
  project_id: string | null;
  deleted_at: string | null;
  in_trash?: boolean;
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
  if (e.in_trash) return `${e.value?.title ?? e.label ?? e.id} · In Trash`;
  return String(e.value?.title ?? e.value?.label ?? e.value?.name ?? e.value?.message ?? e.id);
}
function destination(e: Entity) {
  if (e.deleted_at) return null;
  const v = e.value;
  if (e.kind === "project") return `/?view=tasks&project=${encodeURIComponent(e.id)}`;
  if (e.kind === "task") return taskHref(e.id);
  if (e.kind === "session") return sessionHref(e.id);
  if (e.kind.startsWith("doc")) {
    const id = e.kind === "doc" ? e.id : String(v?.docId ?? e.id.split("@")[0]);
    if (e.kind === "doc_thread") return `${docHref(id)}?thread=${encodeURIComponent(e.id)}`;
    return `/?view=library&doc=${encodeURIComponent(id)}${v?.seq ? `&version=${v.seq}` : ""}`;
  }
  return null;
}
export function ContextLink({
  id,
  label = "View context",
  compact = false,
}: {
  id: string;
  label?: string;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      {compact ? (
        <IconButton icon="connections" label={label} onClick={() => setOpen(true)} />
      ) : (
        <Button variant="quiet" onClick={() => setOpen(true)}>
          {label}
        </Button>
      )}
      {open && <ContextDialog id={id} close={() => setOpen(false)} />}
    </>
  );
}

export function LinkTarget({
  target,
  setTarget,
}: {
  target: string;
  setTarget: (id: string) => void;
}) {
  const match = /^(doc_[A-Za-z0-9]{22})(?:@(\d+))?$/.exec(target);
  const docId = match?.[1];
  const [versions, setVersions] = useState<{ seq: number; label: string | null }[]>([]);
  useEffect(() => {
    let live = true;
    setVersions([]);
    if (docId)
      void call<{ versions: { seq: number; label: string | null }[] }>("docs_get", {
        doc_id: docId,
      })
        .then((detail) => live && setVersions(detail.versions))
        .catch(() => {});
    return () => {
      live = false;
    };
  }, [docId]);
  return (
    <>
      <label>
        Target entity ID
        <input
          required
          value={target}
          placeholder="Document, task or project ID"
          onChange={(e) => setTarget(e.target.value)}
        />
      </label>
      {docId && versions.length > 0 && (
        <label>
          Document target
          <select
            value={match?.[2] ?? ""}
            onChange={(e) => setTarget(e.target.value ? `${docId}@${e.target.value}` : docId)}
          >
            <option value="">Current document</option>
            {versions.map((v) => (
              <option key={v.seq} value={v.seq}>
                v{v.seq}
                {v.label && ` · ${v.label}`}
              </option>
            ))}
          </select>
        </label>
      )}
    </>
  );
}
export function ContextDialog({ id, close }: { id: string; close: () => void }) {
  const [selected, setSelected] = useState(id),
    [data, setData] = useState<Context | null>(null),
    [revision, setRevision] = useState(0),
    [target, setTarget] = useState(""),
    [label, setLabel] = useState("relates_to"),
    [saving, setSaving] = useState(false),
    [error, setError] = useState("");
  // biome-ignore lint/correctness/useExhaustiveDependencies: Reload the graph after a link is saved.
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
  }, [selected, revision]);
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
              <a target="_top" href={destination(data.entity)!}>
                Open {data.entity.kind.replaceAll("_", " ")}
              </a>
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
          {!data.entity.deleted_at && !data.entity.in_trash && (
            <form
              onSubmit={async (e) => {
                e.preventDefault();
                setSaving(true);
                setError("");
                try {
                  await call("links_add", {
                    source_id: selected,
                    target_id: target,
                    type: label,
                    operation_key: crypto.randomUUID(),
                  });
                  setRevision((v) => v + 1);
                  setTarget("");
                } catch (e) {
                  setError(String(e));
                } finally {
                  setSaving(false);
                }
              }}
            >
              <LinkTarget target={target} setTarget={setTarget} />
              <label>
                Relationship{" "}
                <input
                  required
                  list="relation-labels"
                  maxLength={64}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
              </label>
              <datalist id="relation-labels">
                <option value="relates_to" />
                <option value="originated_from" />
                <option value="references" />
              </datalist>
              <Button type="submit" disabled={saving}>
                Add link
              </Button>
            </form>
          )}
          <details>
            <summary>Record details</summary>
            <pre>{JSON.stringify(data.entity.value, null, 2)}</pre>
          </details>
        </>
      )}
    </Dialog>
  );
}
