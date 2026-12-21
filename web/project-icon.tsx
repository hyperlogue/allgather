import { useEffect, useRef, useState } from "react";
import type { Project, ProjectDeletePreview } from "../shared/contracts.ts";
import {
  PROJECT_ICON_PREVIEW_SIDE,
  type ProjectIconUpload,
  projectIconUrl,
} from "../shared/project-icon.ts";
import { call, mutation } from "./api.ts";
import { ContextLink } from "./context.tsx";
import { docHref } from "./route.ts";
import { Button, Checkbox, Dialog, ErrorText, FileInput, useAction } from "./ui.tsx";

export function ProjectIcon({ project }: { project: Project }) {
  const src = projectIconUrl(project);
  return src ? (
    <img className="project-icon" src={src} alt="" width={20} height={20} />
  ) : (
    <span className="project-dot" aria-hidden="true" />
  );
}
async function prepareIcon(file: File): Promise<ProjectIconUpload> {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type) || file.size > 5 * 1024 * 1024)
    throw new Error("Choose a PNG, JPEG, or WebP image up to 5 MiB.");
  let image: ImageBitmap;
  try {
    image = await createImageBitmap(file);
  } catch {
    throw new Error("This image could not be opened. Choose another image.");
  }
  try {
    if (!image.width || !image.height || image.width * image.height > 20_000_000)
      throw new Error("Choose an image up to 20 megapixels.");
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = PROJECT_ICON_PREVIEW_SIDE;
    const context = canvas.getContext("2d");
    if (!context) throw new Error("Image resizing is unavailable in this browser.");
    const scale = PROJECT_ICON_PREVIEW_SIDE / Math.max(image.width, image.height);
    const width = image.width * scale,
      height = image.height * scale;
    context.drawImage(
      image,
      (canvas.width - width) / 2,
      (canvas.height - height) / 2,
      width,
      height,
    );
    return { media_type: "image/png", base64: canvas.toDataURL("image/png").split(",")[1] };
  } finally {
    image.close();
  }
}
export function ProjectIconInput({
  project,
  value,
  change,
  pending,
  disabled,
}: {
  project?: Project;
  value: ProjectIconUpload | null | undefined;
  change: (value: ProjectIconUpload | null) => void;
  pending: (value: boolean) => void;
  disabled: boolean;
}) {
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const generation = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  useEffect(
    () => () => {
      generation.current++;
    },
    [],
  );
  const src =
    value === undefined
      ? project
        ? projectIconUrl(project)
        : null
      : value
        ? `data:${value.media_type};base64,${value.base64}`
        : null;
  return (
    <fieldset className="project-icon-field" disabled={disabled}>
      <legend>Project icon</legend>
      <div className="project-icon-controls">
        <div className="project-icon-preview">
          {src ? (
            <img src={src} alt="Project icon preview" />
          ) : (
            <span className="project-dot" aria-hidden="true" />
          )}
        </div>
        <div className="project-icon-upload">
          <FileInput
            summary={src ? "Replace image" : "Choose an image"}
            ref={input}
            onClick={(event) => {
              event.currentTarget.value = "";
            }}
            accept="image/png,image/jpeg,image/webp"
            disabled={disabled || loading}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (!file) return;
              const token = ++generation.current;
              setError("");
              setLoading(true);
              pending(true);
              void prepareIcon(file)
                .then((icon) => {
                  if (token === generation.current) change(icon);
                })
                .catch((error) => {
                  if (token === generation.current) setError(error.message);
                })
                .finally(() => {
                  if (token === generation.current) {
                    setLoading(false);
                    pending(false);
                  }
                });
            }}
          />
          <Button
            variant="quiet"
            disabled={disabled || (!src && !loading)}
            onClick={() => {
              generation.current++;
              if (input.current) input.current.value = "";
              setLoading(false);
              pending(false);
              setError("");
              change(null);
            }}
          >
            Remove icon
          </Button>
        </div>
      </div>
      <p className="muted small">
        PNG, JPEG, or WebP up to 5 MiB. Images fit inside a 128 × 128 square.
      </p>
      {loading && <p role="status">Preparing image…</p>}
      <ErrorText>{error}</ErrorText>
    </fieldset>
  );
}
interface ProjectEditorProps {
  project: Project;
  close: () => void;
  saved: () => void;
}
function DeleteProjectDialog({
  project,
  preview,
  close,
  saved,
}: ProjectEditorProps & { preview: ProjectDeletePreview }) {
  const [slug, setSlug] = useState("");
  const { busy, error, run } = useAction();
  const ready = slug === project.slug;
  return (
    <Dialog
      title={`Delete ${project.name}?`}
      close={() => {
        if (!busy) close();
      }}
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (!ready) return;
          void run(async () => {
            await call("projects_delete", {
              project_id: project.id,
              expected_revision: project.revision,
              confirm_slug: slug,
              preview_token: preview.preview_token,
              ...mutation(),
            });
            saved();
          });
        }}
      >
        <p>
          This permanently deletes the project, its icon and the work listed below.
          <strong> You can’t undo this.</strong>
        </p>
        <dl className="project-impact">
          <div>
            <dt>Tasks</dt>
            <dd>{preview.tasks}</dd>
          </div>
          <div>
            <dt>Documents</dt>
            <dd>{preview.documents}</dd>
          </div>
          <div>
            <dt>Sessions</dt>
            <dd>{preview.sessions}</dd>
          </div>
          <div>
            <dt>Repositories</dt>
            <dd>{preview.repositories}</dd>
          </div>
          <div>
            <dt>Links</dt>
            <dd>{preview.links}</dd>
          </div>
        </dl>
        <p className="muted small">
          Sessions and repositories shared with other projects will remain. Deletion only affects
          Allgather records and files. Your Git remotes and local checkouts stay intact.
        </p>
        {preview.external_blockers > 0 && (
          <p>
            This also removes{" "}
            {preview.external_blockers === 1
              ? "one blocker"
              : `${preview.external_blockers} blockers`}{" "}
            from tasks in other projects.
          </p>
        )}
        <label className="project-confirmation">
          Type <strong>{project.slug}</strong> to confirm
          <input
            required
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            disabled={busy}
            value={slug}
            onChange={(event) => setSlug(event.target.value)}
          />
        </label>
        <ErrorText>{error}</ErrorText>
        <div className="actions">
          <Button onClick={close} disabled={busy}>
            {error ? "Back to project" : "Cancel"}
          </Button>
          <Button type="submit" variant="danger" disabled={busy || !ready}>
            {busy ? "Deleting…" : "Permanently delete"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
export function ProjectEditorDialog(props: ProjectEditorProps) {
  const { project, close, saved } = props;
  const [name, setName] = useState(project.name);
  const [body, setBody] = useState(project.body);
  const [fallback, setFallback] = useState(project.is_fallback);
  const [icon, setIcon] = useState<ProjectIconUpload | null | undefined>();
  const [loading, setLoading] = useState(false);
  const [preview, setPreview] = useState<ProjectDeletePreview | null>(null);
  const { busy, error, run } = useAction();
  const dirty =
    icon !== undefined ||
    name !== project.name ||
    body !== project.body ||
    fallback !== project.is_fallback;
  const archived = !!project.archived_at;
  const revision = { project_id: project.id, expected_revision: project.revision };
  if (preview)
    return <DeleteProjectDialog {...props} preview={preview} close={() => setPreview(null)} />;
  const actions = (
    <section className="dialog-section">
      {project.is_fallback ? (
        <p className="muted small">
          To archive or delete this project, choose another fallback project first. Existing tasks
          stay here.
        </p>
      ) : (
        <>
          <p className="muted small">
            {archived
              ? "Restore this project to show it in the project filter and include its work in default lists again."
              : "Archiving hides this project and its work from default lists. You can restore it under Archived projects in the project filter."}
          </p>
          {dirty && (
            <p className="muted small">Save or cancel your edits before managing this project.</p>
          )}
          <div className="project-actions">
            <Button
              variant={archived ? "primary" : "default"}
              disabled={busy || loading || dirty}
              onClick={() =>
                void run(async () => {
                  await call(archived ? "projects_restore" : "projects_archive", {
                    ...revision,
                    ...mutation(),
                  });
                  saved();
                })
              }
            >
              {archived ? "Restore project" : "Archive project"}
            </Button>
            <Button
              variant="danger"
              disabled={busy || loading || dirty}
              onClick={() =>
                void run(async () => {
                  const result = await call<ProjectDeletePreview>("projects_delete_preview", {
                    project_id: project.id,
                  });
                  setPreview(result);
                })
              }
            >
              Delete project…
            </Button>
          </div>
        </>
      )}
    </section>
  );
  if (archived)
    return (
      <Dialog title={`Archived project · ${project.name}`} close={close}>
        <ContextLink id={project.id} label="Related work" />
        {actions}
        <ErrorText>{error}</ErrorText>
      </Dialog>
    );
  return (
    <Dialog title={`Edit ${project.name}`} close={close}>
      {project.readme_doc_id && (
        <a
          className="button-link"
          href={docHref(project.readme_doc_id)}
          target="_blank"
          rel="noopener"
        >
          Open README
        </a>
      )}
      <ContextLink id={project.id} label="Related work" />
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (loading || !dirty) return;
          void run(async () => {
            await call("projects_update", {
              ...revision,
              name,
              body,
              is_fallback: fallback !== project.is_fallback ? fallback : undefined,
              icon,
              ...mutation(),
            });
            saved();
          });
        }}
      >
        <label>
          Name
          <input required maxLength={300} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label>
          Description
          <textarea rows={5} value={body} onChange={(e) => setBody(e.target.value)} />
        </label>
        <p className="muted small">
          Task ID prefix: {project.slug}. This cannot change after creation.
        </p>
        <Checkbox
          label="Use when no project can be inferred"
          checked={fallback}
          disabled={project.is_fallback}
          onChange={(e) => setFallback(e.target.checked)}
        />
        <ProjectIconInput
          project={project}
          value={icon}
          change={setIcon}
          pending={setLoading}
          disabled={busy}
        />
        {actions}
        <ErrorText>{error}</ErrorText>
        <div className="actions">
          <Button onClick={close}>Cancel</Button>
          <Button type="submit" variant="primary" disabled={busy || loading || !dirty}>
            Save changes
          </Button>
        </div>
      </form>
    </Dialog>
  );
}
