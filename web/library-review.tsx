import { useEffect, useRef, useState } from "react";
import type { ArtifactDetail } from "../shared/artifacts.ts";
import type { AgentSession, Page, Role, Task } from "../shared/contracts.ts";
import { call } from "./api.ts";
import { AssignmentField, parseAssignment } from "./task-assignment.tsx";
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
    [roles, setRoles] = useState<Role[]>([]),
    [sessions, setSessions] = useState<AgentSession[]>([]),
    [pickerError, setPickerError] = useState(""),
    [assignee, setAssignee] = useState(""),
    [created, setCreated] = useState<Task | null>(null),
    key = useRef(crypto.randomUUID()),
    { busy, error, run } = useAction();
  useEffect(() => {
    let live = true;
    void Promise.all([
      call<Role[]>("roles_list"),
      call<Page<AgentSession>>("sessions_list", { limit: 100 }),
    ])
      .then(([r, s]) => {
        if (live) {
          setRoles(r);
          setSessions(s.items);
        }
      })
      .catch((e) => live && setPickerError(String(e)));
    return () => {
      live = false;
    };
  }, []);
  return (
    <Dialog title="Request review" close={close}>
      {created ? (
        <p>
          <a
            target="_top"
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
                  title: `Review ${doc.title ?? "Untitled document"} v${seq}`,
                  body: question,
                  assignee: parseAssignment(assignee),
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
          <AssignmentField value={assignee} set={setAssignee} roles={roles} sessions={sessions} />
          <ErrorText>{pickerError}</ErrorText>
          <ErrorText>{error}</ErrorText>
          <Button type="submit" disabled={busy || !seq}>
            Create review task
          </Button>
        </form>
      )}
    </Dialog>
  );
}
