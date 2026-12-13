import type { Database } from "bun:sqlite";

export function migratePublishEvents(db: Database) {
  db.transaction(() => {
    if (db.query("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='audit_events'").get())
      db.exec(`
      UPDATE audit_events SET change_kind='publish',before_value=NULL
        WHERE entity_type='doc_versions' AND change_kind='update'
          AND json_extract(before_value,'$.published_at') IS NULL
          AND json_extract(after_value,'$.published_at') IS NOT NULL;
      DELETE FROM audit_events
        WHERE entity_type='doc_versions' AND change_kind='insert' AND EXISTS(
          SELECT 1 FROM audit_events p WHERE p.operation_id=audit_events.operation_id
            AND p.entity_type='doc_versions' AND p.entity_id=audit_events.entity_id
            AND p.change_kind='publish');
      CREATE TEMP TABLE file_event_groups AS
        SELECT MIN(sequence) sequence,operation_id,change_kind,
          json_extract(COALESCE(after_value,before_value),'$.doc_id') doc_id,
          json_extract(COALESCE(after_value,before_value),'$.version_seq') seq,
          MIN(json_extract(COALESCE(after_value,before_value),'$.doc_kind')) kind,
          count(*) file_count
        FROM audit_events WHERE entity_type IN ('version_files','doc_version_files')
        GROUP BY operation_id,change_kind,doc_id,seq;
      UPDATE audit_events SET entity_type='doc_versions',entity_id=g.doc_id||'@'||g.seq,
          change_kind=CASE g.change_kind WHEN 'insert' THEN 'publish' ELSE g.change_kind END,
          before_value=CASE WHEN g.change_kind='insert' THEN NULL
            ELSE json_object('doc_id',g.doc_id,'seq',g.seq,'kind',g.kind,'file_count',g.file_count) END,
          after_value=CASE WHEN g.change_kind='insert'
            THEN json_object('doc_id',g.doc_id,'seq',g.seq,'kind',g.kind,'file_count',g.file_count) END
        FROM temp.file_event_groups g
        WHERE audit_events.sequence=g.sequence AND NOT EXISTS(
          SELECT 1 FROM audit_events v WHERE v.operation_id=g.operation_id
            AND v.entity_type='doc_versions' AND v.entity_id=g.doc_id||'@'||g.seq);
      DELETE FROM audit_events WHERE entity_type IN ('version_files','doc_version_files');
      DROP TABLE temp.file_event_groups;`);
    db.exec("PRAGMA user_version=63");
  }).immediate();
}
