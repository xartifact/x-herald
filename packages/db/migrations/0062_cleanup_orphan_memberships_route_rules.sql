-- 清理历史删除留下的悬空关联。
--
-- 删除模型组 / 模型实例 / 接入模型此前只做软删（写 deleted_at），不清
-- model_group_memberships 与 route_rules，导致：
--   - 实例列表把已删组的 UUID 当组名显示（fetchGroupIdsByInstanceIds 现已过滤）；
--   - 已删接入模型的 active route_rules 仍留在内存路由缓存与列表查询里。
-- 写入路径已在 deleteGroup / deleteInstance / deleteAccessModel 中事务化清理；
-- 本迁移只清存量。幂等：可重复执行。

DELETE FROM model_group_memberships AS m
USING model_groups AS g
WHERE m.group_id = g.id AND g.deleted_at IS NOT NULL;
--> statement-breakpoint
DELETE FROM model_group_memberships AS m
USING model_instances AS i
WHERE m.instance_id = i.id AND i.deleted_at IS NOT NULL;
--> statement-breakpoint
DELETE FROM route_rules AS r
USING access_models AS am
WHERE r.access_model_id = am.id AND am.deleted_at IS NOT NULL;
