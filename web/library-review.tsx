import { useRef, useState } from "react";
import type { ArtifactDetail } from "../shared/artifacts.ts";
import type { Task } from "../shared/contracts.ts";
import { call } from "./api.ts";
import { Button, Dialog, ErrorText, useAction } from "./ui.tsx";
export function ReviewForm({
  doc,
  initial,
  close,
}: {
  doc: ArtifactDetail;
  initial?: number;
  close: () => void;
}) {
  const [seq, setSeq] = useState(initial ?? doc.latestVersion?.seq),
    [question, setQuestion] = useState(""),
    [kind, setKind] = useState(""),
    [assignee, setAssignee] = useState(""),
    [created, setCreated] = useState<Task | null>(null),
    key = useRef(crypto.randomUUID()),
    { busy, error, run } = useAction();
  return (
    <Dialog title="Request review" close={close}>
      {created ? (
        <p>
          <a
            href={`/?view=tasks&task=${encodeURIComponent(created.id)}&project=${encodeURIComponent(created.project_id)}`}
          >
            Open review task {created.id}
          </a>
        </p>
      ) : (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void run(async () =>
              setCreated(
                await call<Task>("tasks_create", {
                  operation_key: key.current,
                  review_version_id: `${doc.id}@${seq}`,
                  title: question,
                  assignee: kind ? { kind, id: kind === "owner" ? "owner" : assignee } : null,
                }),
              ),
            );
          }}
        >
          <label>
            Version
            <select value={seq} onChange={(e) => setSeq(Number(e.target.value))}>
              {doc.versions.map((v) => (
                <option key={v.seq} value={v.seq}>
                  v{v.seq}
                  {v.label && ` · ${v.label}`}
                </option>
              ))}
            </select>
          </label>
          <label>
            Review question
            <input required value={question} onChange={(e) => setQuestion(e.target.value)} />
          </label>
          <label>
            Assign to
            <select value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">Unassigned</option>
              <option value="owner">Workspace owner</option>
              <option value="session">Agent session</option>
              <option value="role">Role</option>
            </select>
          </label>
          {(kind === "session" || kind === "role") && (
            <label>
              {kind === "role" ? "Role ID" : "Session ID"}
              <input required value={assignee} onChange={(e) => setAssignee(e.target.value)} />
            </label>
          )}
          <ErrorText>{error}</ErrorText>
          <Button type="submit" disabled={busy || !seq}>
            Create review task
          </Button>
        </form>
      )}
    </Dialog>
  );
}
