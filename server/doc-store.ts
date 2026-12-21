import type { Database } from "bun:sqlite";
import { customAlphabet } from "nanoid";
import type { Project } from "../shared/contracts.ts";
import { PUBLICATION_LIMITS, UPLOAD_LIMITS } from "../shared/doc-limits.ts";
import {
  canonicalJson,
  DocError,
  jsonObject,
  optionalText,
  requireActor,
  requireDocPath,
  requireObject,
  requireSequence,
  requireString,
} from "../shared/doc-validation.ts";
import type {
  Doc,
  DocActor,
  DocFile,
  DocKind,
  DocProject,
  DocState,
  DocStorageUsage,
  DocUpload,
  DocVersion,
} from "../shared/docs.ts";
import type { LibraryFilter } from "../shared/library.ts";
import { documentIdPattern } from "../shared/library.ts";
import { BlobSpaceError, type BlobStore, hashBytes, type StoredBlob } from "./blobs.ts";
import { DocAttachments } from "./doc-attachments.ts";
import { nowIso } from "./doc-clock.ts";
import { DocProjects } from "./doc-projects.ts";
import type { StoredResource } from "./doc-resources.ts";
import { LibraryPages } from "./library-pages.ts";
import { LibraryTags, tagClause } from "./library-tags.ts";
import {
  completePublication,
  type DocumentRenderer,
  type PublicationPlan,
  planPublication,
  prepareFiles,
  type ValidatedPublication,
} from "./publication.ts";

// Async preparation supplies one synchronous metadata commit to the application.
export type DocCommit = <T>(work: () => T) => T;

type DocRow = {
  id: string;
  kind: DocKind;
  state: DocState;
  project_id: string | null;
  title: string | null;
  meta_json: string;
  legacy_json: string | null;
  created_by: "human" | "agent";
  creator_session_id: string | null;
  next_seq: number;
  created_at: string;
  updated_at: string;
  trashed_at: string | null;
  purge_after: string | null;
  working: number;
  unhandled_count: number;
  is_project_readme: number;
};

export type ReadmeProject = Pick<Project, "id" | "name" | "body" | "created_at">;

type VersionRow = {
  doc_id: string;
  seq: number;
  kind: DocKind;
  publication_key: string;
  content_hash: string;
  label: string | null;
  summary: string | null;
  published_by: "human" | "agent";
  publisher_session_id: string | null;
  provenance_json: string;
  entrypoint: "index.html" | "index.md" | null;
  file_count: number | null;
  created_at: string;
  published_at: string;
};

const VERSION_COLUMNS = `SELECT doc_id, seq, kind, publication_key, content_hash, label, summary,
  published_by, publisher_session_id, provenance_json, entrypoint, file_count, created_at, published_at
  FROM doc_versions`;

const FILE_COLUMNS = `SELECT f.path, f.media_type AS mediaType,
  f.blob_hash AS hash, b.byte_length AS byteLength, f.rendered_blob_hash AS renderedHash,
  f.renderer_revision AS rendererRevision FROM doc_version_files f JOIN blobs b ON b.hash = f.blob_hash
  WHERE f.doc_id = ? AND f.version_seq = ?`;

function actor(role: "human" | "agent", sessionId: string | null): DocActor {
  return role === "human" ? { role, sessionId: null } : { role, sessionId: sessionId! };
}

function versionFromRow(row: VersionRow): DocVersion {
  const metadata = {
    docId: row.doc_id,
    seq: row.seq,
    publicationKey: row.publication_key,
    contentHash: row.content_hash,
    label: row.label,
    summary: row.summary,
    publishedBy: actor(row.published_by, row.publisher_session_id),
    provenance: JSON.parse(row.provenance_json),
    createdAt: row.created_at,
    publishedAt: row.published_at,
  };
  switch (row.kind) {
    case "files":
      return { ...metadata, kind: row.kind, entrypoint: null, fileCount: row.file_count! };
    case "html":
      return {
        ...metadata,
        kind: row.kind,
        entrypoint: row.entrypoint!,
        fileCount: row.file_count!,
      };
    case "page":
    case "diff":
      return { ...metadata, kind: row.kind, entrypoint: null, fileCount: null };
  }
}

export interface DocFilter extends LibraryFilter {
  state?: DocState;
  kind?: DocKind;
  projectId?: string;
  projectIds?: string[];
  meta?: Record<string, string>;
}

const docIdSuffix = customAlphabet(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789",
  22,
);

// Owns publication visibility. Callers inject the store and renderer; importing
// this module never opens a database or resolves a publisher's working tree.
// The supplied connection has the doc schema and foreign_keys enabled.
export class DocStore {
  readonly pages: LibraryPages;
  readonly tags: LibraryTags;
  readonly attachments: DocAttachments;
  orphaned = false;
  uploadLimits: { clientBytes: number; clientParts: number; totalBytes: number } = UPLOAD_LIMITS;
  private readonly projectStore: DocProjects;
  constructor(
    private readonly db: Database,
    private readonly blobs: BlobStore,
    private readonly renderDocument: DocumentRenderer,
    private readonly clock: () => string = nowIso,
    private readonly isWatching: (id: string) => boolean = () => false,
    private readonly generateDocId: () => string = () => `doc_${docIdSuffix()}`,
    private readonly access?: {
      doc(id: string): boolean;
      project(id: string | null): boolean;
      session(id: string): boolean;
    },
  ) {
    this.pages = new LibraryPages(db, this, clock);
    this.tags = new LibraryTags(db);
    this.attachments = new DocAttachments(db, blobs, clock);
    this.projectStore = new DocProjects(db);
  }

  sessionLabels(ids: string[]): Record<string, string | null> {
    const query = this.db.query<{ label: string | null }, [string]>(
      "SELECT label FROM agent_sessions WHERE id = ?",
    );
    return Object.fromEntries(
      ids.map((id) => [
        id,
        !this.access || this.access.session(id) ? (query.get(id)?.label ?? null) : null,
      ]),
    );
  }

  projects(): DocProject[] {
    return this.projectStore
      .list()
      .filter((project) => !this.access || this.access.project(project.id));
  }

  viewed(id: string): string[] {
    this.header(id);
    return this.db
      .query<{ key: string }, [string]>(
        "SELECT key FROM viewed_marks WHERE doc_id = ? ORDER BY key",
      )
      .all(id)
      .map((row) => row.key);
  }

  setViewed(id: string, value: unknown): void {
    this.header(id);
    const input = requireObject(value, "Viewed mark");
    const key = requireString(input.key, "Viewed key", 8192);
    if (typeof input.viewed !== "boolean")
      throw new DocError("Viewed mark requires a boolean viewed value");
    if (input.viewed)
      this.db
        .query("INSERT INTO viewed_marks(doc_id, key) VALUES (?, ?) ON CONFLICT DO NOTHING")
        .run(id, key);
    else this.db.query("DELETE FROM viewed_marks WHERE doc_id = ? AND key = ?").run(id, key);
  }

  validateActor(value: unknown): DocActor {
    // The host derives attribution from its authenticated request and registers
    // the session inside the same audit transaction as this operation's commit.
    return requireActor(value);
  }

  create(value: unknown): Doc {
    return this.createDocument(value);
  }

  createProjectReadme(project: ReadmeProject, actor: DocActor) {
    return this.createDocument({ kind: "page", title: `${project.name} · README`, actor }, project);
  }

  private createDocument(value: unknown, readme?: ReadmeProject): Doc {
    const body = requireObject(value, "Doc");
    if (
      body.kind !== "files" &&
      body.kind !== "html" &&
      body.kind !== "diff" &&
      body.kind !== "page"
    ) {
      throw new DocError("Document kind must be files, html, diff, or page");
    }
    const kind = body.kind;
    const author = this.validateActor(body.actor);
    const title = optionalText(body.title, "title", 1000);
    if ("summary" in body)
      throw new DocError("Doc overview was removed; publish a version summary instead");
    const meta = jsonObject(body.meta === undefined ? {} : body.meta, "meta");
    if (Object.values(meta).some((value) => typeof value !== "string")) {
      throw new DocError("Doc metadata values must be strings");
    }
    const time = readme?.created_at ?? this.clock();
    return this.db
      .transaction(() => {
        const projectId = readme?.id ?? this.projectStore.resolve(body);
        const insert = this.db.query(`INSERT INTO docs
      (id, kind, project_id, title, meta_json, created_by, creator_session_id, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`);
        // Only ID collisions retry. Other constraints fail normally, and an
        // exhausted retry rolls back project grouping and all creation effects.
        for (let attempt = 0; attempt < 5; attempt++) {
          const id = this.generateDocId();
          if (
            insert.run(
              id,
              kind,
              projectId,
              title,
              canonicalJson(meta),
              author.role,
              author.sessionId,
              time,
              time,
            ).changes
          ) {
            if (readme) {
              this.pages.create(id, [
                { type: "heading", props: { level: 1 }, content: readme.name },
                { type: "paragraph", content: readme.body },
                { type: "heading", props: { level: 2 }, content: "Key documents" },
                { type: "paragraph" },
              ]);
              this.db
                .query("INSERT INTO project_readmes(project_id,doc_id) VALUES(?,?)")
                .run(readme.id, id);
            } else if (kind === "page") this.pages.create(id);
            for (const tag of (body.tags as string[] | undefined) ?? [])
              this.tags.set(id, tag, true);
            return this.get(id);
          }
        }
        throw new DocError("Unable to allocate a unique doc ID", 503);
      })
      .immediate();
  }

  private readDoc<T>(id: string, sql: string, ...params: string[]): T {
    if (!documentIdPattern.test(id)) throw new DocError("Document not found", 404);
    if (this.access && !this.access.doc(id)) throw new DocError("Doc access is not granted", 403);
    const row = this.db.query<T, string[]>(sql).get(...params, id);
    if (!row) {
      const deleted = this.db
        .query<{ label: string | null; deleted_at: string }, [string]>(
          "SELECT label,deleted_at FROM entities WHERE id=? AND kind='doc' AND deleted_at IS NOT NULL",
        )
        .get(id);
      if (deleted)
        throw new DocError(
          `${deleted.label ?? id} was permanently deleted on ${deleted.deleted_at}`,
          410,
          "document_deleted",
        );
      throw new DocError("Document not found", 404);
    }
    return row;
  }

  header(id: string) {
    return this.readDoc<
      Pick<Doc, "id" | "kind" | "state" | "title" | "projectId"> & { discussionRevision: number }
    >(
      id,
      "SELECT id, kind, state, title, project_id AS projectId, discussion_revision AS discussionRevision FROM docs WHERE id=?",
    );
  }

  get(id: string): Doc {
    const row = this.readDoc<DocRow>(
      id,
      `SELECT a.*, EXISTS (
      SELECT 1 FROM threads f JOIN thread_claims c ON c.thread_id = f.id
      WHERE f.doc_id = a.id AND c.expires_at > ?
    ) AS working, (
      SELECT count(*) FROM threads f WHERE f.doc_id = a.id AND f.status = 'open'
      AND COALESCE((SELECT r.author FROM comments r WHERE r.thread_id = f.id
        ORDER BY r.created_at DESC, r.rowid DESC LIMIT 1), f.author) = 'agent'
    ) AS unhandled_count,
      EXISTS (SELECT 1 FROM project_readmes WHERE doc_id=a.id) AS is_project_readme
    FROM docs a WHERE a.id = ?`,
      this.clock(),
    );
    return {
      latestVersion: this.db
        .query<NonNullable<Doc["latestVersion"]>, [string]>(
          "SELECT seq, label, summary, published_at AS publishedAt FROM doc_versions WHERE doc_id = ? AND published_at IS NOT NULL ORDER BY seq DESC LIMIT 1",
        )
        .get(id),
      id: row.id,
      kind: row.kind,
      state: row.state,
      projectId: row.project_id,
      ...(row.is_project_readme && { isProjectReadme: true }),
      title: row.title,
      tags: this.tags.forDocument(id),
      meta: JSON.parse(row.meta_json),
      createdBy: actor(row.created_by, row.creator_session_id),
      nextSeq: row.next_seq,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      trashedAt: row.trashed_at,
      purgeAfter: row.purge_after,
      watching: this.isWatching(id),
      working: !!row.working,
      unhandledCount: row.unhandled_count,
      storage: {
        ...this.storageUsage(id),
        ...this.attachmentUsage(id),
      },
      legacy: row.legacy_json === null ? null : JSON.parse(row.legacy_json),
    };
  }

  private attachmentUsage(id: string): { attachmentBytes?: number } {
    const bytes = this.db
      .query<{ bytes: number }, [string]>(
        "SELECT COALESCE(SUM(byte_length), 0) AS bytes FROM blobs WHERE hash IN (SELECT blob_hash FROM message_attachments WHERE doc_id = ?1 UNION SELECT blob_hash FROM thread_anchor_frames WHERE doc_id = ?1)",
      )
      .get(id)!.bytes;
    return bytes ? { attachmentBytes: bytes } : {};
  }

  private storageUsage(id: string): DocStorageUsage {
    // Read committed membership and blob lengths only; never open file bytes.
    // The last reference identifies hashes present in the latest publication,
    // even when the same bytes appear under multiple paths or representations.
    return this.db
      .query<DocStorageUsage, [string, string]>(`WITH published AS (
        SELECT seq, octet_length(patch_body) AS patch_bytes FROM doc_versions
        WHERE doc_id = ? AND published_at IS NOT NULL
      ), files AS (
        SELECT f.version_seq, f.blob_hash, f.rendered_blob_hash FROM doc_version_files f JOIN published p ON p.seq = f.version_seq
        WHERE f.doc_id = ?
      ), references_by_hash AS (
        SELECT hash, MAX(seq) AS last_seq FROM (
          SELECT blob_hash AS hash, version_seq AS seq FROM files
          UNION ALL
          SELECT rendered_blob_hash, version_seq FROM files WHERE rendered_blob_hash IS NOT NULL
        ) GROUP BY hash
      ), sizes AS (
        SELECT b.byte_length, r.last_seq FROM references_by_hash r JOIN blobs b ON b.hash = r.hash
        UNION ALL
        SELECT patch_bytes, seq FROM published WHERE patch_bytes IS NOT NULL
      ) SELECT COALESCE(SUM(byte_length), 0) AS totalBytes,
        COALESCE(SUM(CASE WHEN last_seq = (SELECT MAX(seq) FROM published)
          THEN byte_length ELSE 0 END), 0) AS latestVersionBytes FROM sizes`)
      .get(id, id)!;
  }

  list(filter: DocFilter = {}): Doc[] {
    const clauses: string[] = [];
    const args: string[] = [];
    for (const [column, value] of [
      ["state", filter.state ?? "active"],
      ["kind", filter.kind],
      ["project_id", filter.projectId],
    ]) {
      if (value !== undefined) {
        clauses.push(`${column} = ?`);
        args.push(value);
      }
    }
    const tag = tagClause(filter, args);
    if (tag) clauses.push(tag);
    if (filter.projectIds) {
      clauses.push("project_id IN (SELECT value FROM json_each(?))");
      args.push(JSON.stringify(filter.projectIds));
    } else if (filter.projectId === undefined) {
      clauses.push(
        "(project_id IS NULL OR project_id NOT IN (SELECT id FROM projects WHERE archived_at IS NOT NULL))",
      );
    }
    for (const [key, value] of Object.entries(filter.meta ?? {})) {
      clauses.push("EXISTS (SELECT 1 FROM json_each(meta_json) WHERE key = ? AND value = ?)");
      args.push(key, value);
    }
    return this.db
      .query<{ id: string }, string[]>(
        `SELECT id FROM docs ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY updated_at DESC, id`,
      )
      .all(...args)
      .filter(({ id }) => documentIdPattern.test(id) && (!this.access || this.access.doc(id)))
      .map(({ id }) => this.get(id));
  }

  requireActive(id: string) {
    const doc = this.header(id);
    if (doc.state !== "active") throw new DocError("Doc is trashed", 409);
    return doc;
  }

  edit(id: string, value: unknown): Doc {
    const current = this.get(id);
    if (current.state !== "active") throw new DocError("Doc is trashed", 409);
    const body = requireObject(value, "Doc edit");
    const title =
      body.title === undefined ? current.title : optionalText(body.title, "title", 1000);
    if ("summary" in body)
      throw new DocError("Doc overview was removed; publish a version summary instead");
    const meta = body.meta === undefined ? current.meta : jsonObject(body.meta, "meta");
    if (Object.values(meta).some((value) => typeof value !== "string"))
      throw new DocError("Doc metadata values must be strings");
    this.db
      .query("UPDATE docs SET title = ?, meta_json = ?, updated_at = ? WHERE id = ?")
      .run(title, canonicalJson(meta), this.clock(), id);
    return this.get(id);
  }

  copyLatest(id: string, seq: number, createdBy: DocActor, key: string): Doc {
    const source = this.get(id);
    if (source.state !== "active" || source.latestVersion?.seq !== seq)
      throw new DocError("The source document or its latest version changed", 409);
    const copy = this.create({
      kind: source.kind,
      projectId: source.projectId,
      title: source.title,
      tags: source.tags,
      meta: source.meta,
      actor: createdBy,
    });
    const now = this.clock();
    this.db.query("UPDATE docs SET next_seq=2 WHERE id=?").run(copy.id);
    this.db
      .query(`INSERT INTO doc_versions
      (doc_id,seq,kind,publication_key,content_hash,label,summary,published_by,publisher_session_id,provenance_json,entrypoint,patch_body,file_count,created_at)
      SELECT ?,1,kind,?,content_hash,label,summary,published_by,publisher_session_id,json_object('originated_from',?),entrypoint,patch_body,file_count,?
      FROM doc_versions WHERE doc_id=? AND seq=?`)
      .run(copy.id, key, `${id}@${seq}`, now, id, seq);
    this.db
      .query(`INSERT INTO doc_version_files(doc_id,version_seq,doc_kind,path,media_type,blob_hash,rendered_blob_hash,renderer_revision)
      SELECT ?,1,doc_kind,path,media_type,blob_hash,rendered_blob_hash,renderer_revision FROM doc_version_files WHERE doc_id=? AND version_seq=?`)
      .run(copy.id, id, seq);
    this.db
      .query("UPDATE doc_versions SET published_at=? WHERE doc_id=? AND seq=1")
      .run(now, copy.id);
    if (source.kind === "page") this.pages.copy(id, seq, copy.id);
    return this.get(copy.id);
  }

  delete(id: string): void {
    if (this.get(id).state !== "trashed")
      throw new DocError("Move the document to Trash before permanently deleting it", 409);
    // Includes the deferred HTML entrypoint cycle and every owned conversation
    // record. Blob reclamation is coordinated separately, after references go.
    this.db.transaction(() => this.db.query("DELETE FROM docs WHERE id = ?").run(id)).immediate();
  }

  promptInfo(id: string) {
    const doc = this.header(id);
    const latest = this.db
      .query<{ seq: number }, [string]>(
        "SELECT seq FROM doc_versions WHERE doc_id=? AND published_at IS NOT NULL ORDER BY seq DESC LIMIT 1",
      )
      .get(id);
    return { ...doc, latestSeq: latest?.seq };
  }

  versions(id: string): DocVersion[] {
    this.header(id);
    return this.db
      .query<VersionRow, [string]>(
        `${VERSION_COLUMNS} WHERE doc_id = ? AND published_at IS NOT NULL ORDER BY seq`,
      )
      .all(id)
      .map(versionFromRow);
  }

  private versionRow(id: string, seq: number): VersionRow {
    if (!documentIdPattern.test(id)) throw new DocError("Document not found", 404);
    requireSequence(seq);
    const row = this.db
      .query<VersionRow, [string, number]>(
        `${VERSION_COLUMNS} WHERE doc_id = ? AND seq = ? AND published_at IS NOT NULL`,
      )
      .get(id, seq);
    if (!row) throw new DocError("Published version not found", 404);
    return row;
  }

  version(id: string, seq: number): DocVersion {
    return versionFromRow(this.versionRow(id, seq));
  }

  private retry(id: string, publication: ValidatedPublication): DocVersion | null {
    const row = this.db
      .query<VersionRow, [string, string]>(
        `${VERSION_COLUMNS} WHERE doc_id = ? AND publication_key = ? AND published_at IS NOT NULL`,
      )
      .get(id, publication.publicationKey);
    if (!row) return null;
    if (
      row.content_hash !== publication.contentHash ||
      row.label !== publication.label ||
      row.summary !== publication.summary ||
      row.published_by !== publication.actor.role ||
      row.publisher_session_id !== publication.actor.sessionId ||
      canonicalJson(JSON.parse(row.provenance_json)) !== canonicalJson(publication.provenance)
    ) {
      throw new DocError("Publication key was already used for different content or metadata", 409);
    }
    this.releaseUploads(id, row.seq);
    return versionFromRow(row);
  }

  private releaseUploads(id: string, seq: number) {
    this.db
      .query(
        `DELETE FROM doc_uploads WHERE doc_id = ?1 AND blob_hash IN (
        SELECT blob_hash FROM doc_version_files WHERE doc_id = ?1 AND version_seq = ?2
        UNION SELECT rendered_blob_hash FROM doc_version_files WHERE doc_id = ?1 AND version_seq = ?2)`,
      )
      .run(id, seq);
  }

  private publicationGate(
    id: string,
    publication: Pick<ValidatedPublication, "kind" | "expectedSeq">,
  ): Doc {
    const doc = this.get(id);
    if (doc.kind !== publication.kind) throw new DocError("Publication kind must match the doc");
    if (doc.state !== "active") throw new DocError("Doc is trashed", 409);
    const latest = this.db
      .query<{ seq: number }, [string]>(
        "SELECT COALESCE(MAX(seq), 0) AS seq FROM doc_versions WHERE doc_id = ? AND published_at IS NOT NULL",
      )
      .get(id)!.seq;
    if (latest !== publication.expectedSeq)
      throw new DocError(`Publication conflict: latest version is ${latest}`, 409);
    return doc;
  }

  async upload(id: string, uploader: string, bytes: Buffer): Promise<DocUpload> {
    this.get(id);
    if (!bytes.byteLength || bytes.byteLength > UPLOAD_LIMITS.partBytes)
      throw new DocError(`An upload part holds 1 to ${UPLOAD_LIMITS.partBytes} bytes`, 413);
    const hash = hashBytes(bytes);
    this.uploadQuota(id, uploader, hash, bytes.byteLength);
    return this.blobs.publishing(async () => {
      await this.reserve(bytes.byteLength);
      const blob = await this.blobs.put(bytes);
      try {
        return this.db
          .transaction(() => {
            this.uploadQuota(id, uploader, hash, bytes.byteLength);
            const time = this.clock();
            const expiresAt = new Date(Date.parse(time) + UPLOAD_LIMITS.ttlMs).toISOString();
            this.db
              .query(
                "INSERT INTO blobs(hash, byte_length, created_at) VALUES (?, ?, ?) ON CONFLICT(hash) DO NOTHING",
              )
              .run(blob.hash, blob.byteLength, time);
            this.db
              .query(
                "INSERT INTO doc_uploads VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET expires_at = excluded.expires_at",
              )
              .run(id, uploader, blob.hash, expiresAt);
            return { hash: blob.hash, byteLength: blob.byteLength, expiresAt };
          })
          .immediate();
      } catch (error) {
        this.orphaned = true;
        throw error;
      }
    });
  }

  private uploadQuota(id: string, uploader: string, hash: string, byteLength: number) {
    const now = this.clock();
    const live = this.db
      .query<{ bytes: number; parts: number; staged: number }, [string, string, string, string]>(
        `SELECT COALESCE(SUM(b.byte_length), 0) AS bytes, COUNT(*) AS parts,
        COALESCE(MAX(u.doc_id = ? AND u.blob_hash = ?), 0) AS staged
        FROM doc_uploads u JOIN blobs b ON b.hash = u.blob_hash
        WHERE u.uploader = ? AND u.expires_at > ?`,
      )
      .get(id, hash, uploader, now)!;
    if (live.staged) return;
    if (
      live.parts + 1 > this.uploadLimits.clientParts ||
      live.bytes + byteLength > this.uploadLimits.clientBytes
    )
      throw new DocError(
        "Staged uploads for this client are at their limit; publish or wait for them to expire",
        429,
        "upload_quota",
      );
    const total = this.db
      .query<{ bytes: number }, [string]>(
        "SELECT COALESCE(SUM(b.byte_length), 0) AS bytes FROM doc_uploads u JOIN blobs b ON b.hash = u.blob_hash WHERE u.expires_at > ?",
      )
      .get(now)!.bytes;
    if (total + byteLength > this.uploadLimits.totalBytes)
      throw new DocError(
        "Staged uploads are at the server limit; try again later",
        429,
        "upload_quota",
      );
  }

  private async reserve(bytes: number) {
    try {
      await this.blobs.ensureSpace(bytes);
    } catch (error) {
      if (error instanceof BlobSpaceError)
        throw new DocError("The server is low on storage space", 507, "insufficient_storage");
      throw error;
    }
  }

  private stagedSizes(id: string, uploader: string, parts: string[]): number[] {
    const now = this.clock();
    const query = this.db.query<{ byteLength: number }, [string, string, string, string]>(
      `SELECT byte_length AS byteLength FROM blobs WHERE hash = ?3 AND (
        EXISTS (SELECT 1 FROM doc_uploads WHERE doc_id = ?1 AND uploader = ?2 AND blob_hash = ?3 AND expires_at > ?4)
        OR EXISTS (SELECT 1 FROM doc_version_files WHERE blob_hash = ?3 AND doc_id = ?1)
        OR EXISTS (SELECT 1 FROM doc_version_files WHERE rendered_blob_hash = ?3 AND doc_id = ?1))`,
    );
    return parts.map((part) => {
      const row = query.get(id, uploader, part, now);
      if (!row)
        throw new DocError(
          `Part ${part} is not an unexpired upload for this doc; upload it again`,
          409,
        );
      return row.byteLength;
    });
  }

  private async assemble(parts: string[]): Promise<StoredBlob> {
    if (parts.length === 1) {
      const [hash] = parts as [string];
      const row = this.db
        .query<{ byteLength: number }, [string]>(
          "SELECT byte_length AS byteLength FROM blobs WHERE hash = ?",
        )
        .get(hash)!;
      return { hash, byteLength: row.byteLength };
    }
    const blobs = this.blobs;
    return blobs.putStream(
      (async function* () {
        for (const part of parts) yield* blobs.stream(part);
      })(),
      PUBLICATION_LIMITS.fileBytes,
    );
  }

  private retryManifest(id: string, plan: PublicationPlan) {
    const row = this.db
      .query<{ seq: number }, [string, string]>(
        "SELECT seq FROM doc_versions WHERE doc_id = ? AND publication_key = ? AND published_at IS NOT NULL",
      )
      .get(id, plan.publicationKey);
    if (!row) return false;
    const committed = this.db
      .query<{ path: string; mediaType: string; byteLength: number }, [string, number]>(
        "SELECT f.path, f.media_type AS mediaType, b.byte_length AS byteLength FROM doc_version_files f JOIN blobs b ON b.hash = f.blob_hash WHERE f.doc_id = ? AND f.version_seq = ? ORDER BY f.path",
      )
      .all(id, row.seq);
    const sorted = [...committed].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (
      sorted.length !== plan.files.length ||
      sorted.some(
        (file, i) =>
          file.path !== plan.files[i]!.path ||
          file.mediaType !== plan.files[i]!.mediaType ||
          file.byteLength !== plan.files[i]!.byteLength,
      )
    )
      throw new DocError("Publication key was already used for different content or metadata", 409);
    return true;
  }

  async publish(
    id: string,
    value: unknown,
    commit: DocCommit,
    uploader?: string,
  ): Promise<DocVersion> {
    return this.blobs.publishing(() => this.publishHeld(id, value, commit, uploader));
  }

  private async publishHeld(
    id: string,
    value: unknown,
    commit: DocCommit,
    uploader?: string,
  ): Promise<DocVersion> {
    const plan = planPublication(
      value,
      undefined,
      uploader === undefined ? undefined : (parts) => this.stagedSizes(id, uploader, parts),
    );
    this.validateActor(plan.actor);
    this.get(id);
    if (this.retryManifest(id, plan)) {
      const previous = this.retry(
        id,
        await completePublication(plan, (parts) => this.blobs.digest(parts)),
      );
      if (previous) return previous;
    }
    this.publicationGate(id, plan);
    const assembled = plan.files
      .filter((file) => (file.parts?.length ?? 0) > 1)
      .reduce((sum, file) => sum + file.byteLength, 0);
    if (assembled) await this.reserve(assembled);
    let publication: ValidatedPublication;
    try {
      publication = await completePublication(plan, (parts) => this.assemble(parts));
    } catch (error) {
      if (assembled) this.orphaned = true;
      throw error;
    }
    try {
      return await this.commitPublication(id, publication, commit);
    } catch (error) {
      if (assembled) this.orphaned = true;
      throw error;
    }
  }

  private async commitPublication(
    id: string,
    publication: ValidatedPublication,
    commit: DocCommit,
  ): Promise<DocVersion> {
    this.publicationGate(id, publication);
    const files = await prepareFiles(
      publication,
      this.blobs,
      this.renderDocument,
      (hash, path, revision) =>
        this.db
          .query<{ hash: string; byteLength: number }, [string, string, string]>(`
        SELECT b.hash, b.byte_length AS byteLength FROM doc_version_files f
        JOIN blobs b ON b.hash = f.rendered_blob_hash
        JOIN doc_versions v ON v.doc_id = f.doc_id AND v.seq = f.version_seq
        WHERE f.blob_hash = ? AND f.path = ? AND f.renderer_revision = ?
          AND v.published_at IS NOT NULL LIMIT 1`)
          .get(hash, path, revision),
    );
    return commit(() =>
      this.db
        .transaction(() => {
          // State and expected sequence may have changed during preparation. A retry
          // also may have completed while this upload was rendering its documents.
          const previous = this.retry(id, publication);
          if (previous) return previous;
          const doc = this.publicationGate(id, publication);
          const seq = doc.nextSeq;
          if (!Number.isSafeInteger(seq + 1)) throw new DocError("Version sequence exhausted", 409);
          const time = this.clock();
          this.db
            .query("UPDATE docs SET next_seq = ?, updated_at = ? WHERE id = ?")
            .run(seq + 1, time, id);
          this.db
            .query(`INSERT INTO doc_versions
        (doc_id, seq, kind, publication_key, content_hash, label, summary, published_by,
         publisher_session_id, provenance_json, entrypoint, patch_body, file_count, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
            .run(
              id,
              seq,
              publication.kind,
              publication.publicationKey,
              publication.contentHash,
              publication.label,
              publication.summary,
              publication.actor.role,
              publication.actor.sessionId,
              canonicalJson(publication.provenance),
              publication.entrypoint,
              publication.patch,
              publication.kind === "diff" ? null : files.length,
              time,
            );
          for (const file of files) {
            for (const blob of [file, file.rendered]) {
              if (blob)
                this.db
                  .query(
                    "INSERT INTO blobs(hash, byte_length, created_at) VALUES (?, ?, ?) ON CONFLICT(hash) DO NOTHING",
                  )
                  .run(blob.hash, blob.byteLength, time);
            }
            this.db
              .query(`INSERT INTO doc_version_files
          (doc_id, version_seq, doc_kind, path, media_type, blob_hash, rendered_blob_hash, renderer_revision)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
              .run(
                id,
                seq,
                publication.kind,
                file.path,
                file.mediaType,
                file.hash,
                file.rendered?.hash ?? null,
                file.rendered?.revision ?? null,
              );
          }
          this.db
            .query("UPDATE doc_versions SET published_at = ? WHERE doc_id = ? AND seq = ?")
            .run(time, id, seq);
          this.releaseUploads(id, seq);
          return this.version(id, seq);
        })
        .immediate(),
    );
  }

  files(id: string, seq: number): DocFile[] {
    if (this.versionRow(id, seq).kind === "diff")
      throw new DocError("Diff versions contain a patch, not files");
    return this.db.query<DocFile, [string, number]>(`${FILE_COLUMNS} ORDER BY f.path`).all(id, seq);
  }

  file(id: string, seq: number, path: string): DocFile {
    requireDocPath(path);
    this.versionRow(id, seq);
    const file = this.db
      .query<DocFile, [string, number, string]>(`${FILE_COLUMNS} AND f.path = ?`)
      .get(id, seq, path);
    if (!file) throw new DocError("File is absent from this version", 404);
    return file;
  }

  async readFile(id: string, seq: number, path: string, rendered = false): Promise<Buffer> {
    const file = this.file(id, seq, path);
    if (rendered && !file.renderedHash)
      throw new DocError("File has no retained document rendering", 404);
    return this.blobs.read(rendered ? file.renderedHash! : file.hash);
  }

  resource(id: string, seq: number, path: string, rendered = false) {
    const file = this.file(id, seq, path);
    if (rendered && !file.renderedHash && file.mediaType.split(";")[0] !== "text/html") {
      throw new DocError("File has no rendered document representation", 404);
    }
    if (!rendered) return this.stored(file.hash, file.byteLength, file.mediaType);
    const hash = file.renderedHash ?? file.hash;
    const length = this.db
      .query<{ byte_length: number }, [string]>("SELECT byte_length FROM blobs WHERE hash = ?")
      .get(hash);
    if (!length) throw new Error("Published resource is missing its blob metadata");
    return this.stored(hash, length.byte_length, "text/html; charset=utf-8");
  }

  private stored(hash: string, byteLength: number, mediaType: string): StoredResource {
    return {
      hash,
      byteLength,
      mediaType,
      read: () => this.blobs.read(hash),
      readRange: (start, end) => this.blobs.readRange(hash, byteLength, start, end),
    };
  }

  patch(id: string, seq: number): string {
    const row = this.versionRow(id, seq);
    if (row.kind !== "diff") throw new DocError("Only diff versions contain patches");
    return this.db
      .query<{ patch_body: string }, [string, number]>(
        "SELECT patch_body FROM doc_versions WHERE doc_id=? AND seq=? AND published_at IS NOT NULL",
      )
      .get(id, seq)!.patch_body;
  }
}
