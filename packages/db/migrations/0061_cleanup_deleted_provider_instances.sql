-- Keep the original rows for historical request and attempt references.
UPDATE model_instances AS i
SET deleted_at = p.deleted_at, updated_at = CURRENT_TIMESTAMP
FROM providers AS p
WHERE i.provider_id = p.id AND p.deleted_at IS NOT NULL AND i.deleted_at IS NULL;
--> statement-breakpoint
DELETE FROM model_group_memberships AS m
USING model_instances AS i, providers AS p
WHERE m.instance_id = i.id AND i.provider_id = p.id AND p.deleted_at IS NOT NULL;
