export const documentTaskLinks = `FROM tasks t
  JOIN relations r ON r.source_id=t.id AND r.type='references'
  JOIN entities e ON e.id=r.target_id AND e.kind IN ('doc','doc_version') AND e.deleted_at IS NULL
  JOIN doc_entities d ON d.entity_id=e.id`;

export const openReview = `t.closed_at IS NULL
  AND EXISTS (SELECT 1 FROM json_each(t.labels) WHERE value='review')`;
