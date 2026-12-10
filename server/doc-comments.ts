import type { Database } from "bun:sqlite";
import type { DocActor, DocComment } from "../shared/docs.ts";

// Trash creates an doc-level Comment in its transition transaction.
// It has no Thread status or native target; edits still require active.
export const DOC_COMMENT_SCHEMA = `
CREATE TABLE IF NOT EXISTS doc_comments (
  id TEXT PRIMARY KEY NOT NULL,
  doc_id TEXT NOT NULL REFERENCES docs(id) ON DELETE CASCADE,
  author TEXT NOT NULL CHECK(author IN ('human','agent')),
  agent_session_id TEXT REFERENCES agent_sessions(id),
  body TEXT NOT NULL CHECK(length(trim(body)) > 0),
  created_at TEXT NOT NULL,
  sent_at TEXT,
  revision INTEGER NOT NULL DEFAULT 0 CHECK(revision >= 0),
  CHECK ((author='human' AND agent_session_id IS NULL) OR
    (author='agent' AND agent_session_id IS NOT NULL))
) STRICT;
CREATE INDEX IF NOT EXISTS doc_comments_by_doc ON doc_comments(doc_id,created_at);
`;

type Row = {
  id: string;
  doc_id: string;
  author: "human" | "agent";
  agent_session_id: string | null;
  body: string;
  created_at: string;
  sent_at: string | null;
};

export function docComment(db: Database, id: string): DocComment | null {
  const row = db.query<Row, [string]>("SELECT * FROM doc_comments WHERE id=?").get(id);
  return row
    ? {
        id: row.id,
        docId: row.doc_id,
        threadId: null,
        author:
          row.author === "human"
            ? { role: "human", sessionId: null }
            : { role: "agent", sessionId: row.agent_session_id! },
        body: row.body,
        context: { versionSeq: null, representation: null },
        target: null,
        attachments: [],
        legacy: null,
        createdAt: row.created_at,
        sentAt: row.sent_at,
      }
    : null;
}

export function createDocComment(
  db: Database,
  id: string,
  docId: string,
  actor: DocActor,
  body: string,
  time: string,
): DocComment {
  db.query(`INSERT INTO doc_comments(id,doc_id,author,agent_session_id,body,created_at,sent_at)
    VALUES (?,?,?,?,?,?,?)`).run(
    id,
    docId,
    actor.role,
    actor.sessionId,
    body,
    time,
    actor.role === "agent" ? time : null,
  );
  return docComment(db, id)!;
}

export function docComments(db: Database, id: string): DocComment[] {
  return db
    .query<{ id: string }, [string]>(
      "SELECT id FROM doc_comments WHERE doc_id=? ORDER BY created_at,rowid",
    )
    .all(id)
    .map(({ id }) => docComment(db, id)!);
}

export function upgradeDocComments(db: Database, time: string): void {
  db.exec(DOC_COMMENT_SCHEMA);
  const columns = db.query<{ name: string }, []>("PRAGMA table_info(doc_events)").all();
  if (columns.some((column) => column.name === "comment_id")) return;
  db.exec("ALTER TABLE doc_events ADD COLUMN comment_id TEXT REFERENCES doc_comments(id)");
  // The original body remains immutable request evidence for operation replay.
  // The referenced Comment is the message users read and edit. Old human
  // trash delivery is unknown; never manufacture a delivery timestamp.
  db.exec(`DROP TRIGGER doc_event_is_immutable;
    INSERT INTO doc_comments(id,doc_id,author,agent_session_id,body,created_at,sent_at)
      SELECT 'comment_'||id,doc_id,actor,agent_session_id,message,created_at,
        CASE WHEN actor='agent' THEN created_at ELSE NULL END
      FROM doc_events WHERE message IS NOT NULL;
    UPDATE doc_events SET comment_id='comment_'||id WHERE message IS NOT NULL;
    CREATE TRIGGER doc_event_is_immutable BEFORE UPDATE ON doc_events BEGIN
      SELECT RAISE(ABORT, 'doc lifecycle history is immutable'); END;`);
  if (db.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='doc_activity'").get()) {
    db.exec(`INSERT INTO doc_activity SELECT occurred_at,'commentsAdded',count FROM doc_activity WHERE metric='threadsAdded'
      ON CONFLICT(occurred_at,metric) DO UPDATE SET count=count+excluded.count;
      INSERT INTO doc_activity SELECT created_at,'commentsAdded',count(*) FROM doc_comments GROUP BY created_at
      ON CONFLICT(occurred_at,metric) DO UPDATE SET count=count+excluded.count;`);
    // Already-deleted trash notes cannot be reconstructed as Comment activity.
    db.query("UPDATE doc_activity_coverage SET complete_since=? WHERE id=1").run(time);
  }
}
