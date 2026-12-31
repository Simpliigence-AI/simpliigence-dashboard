-- 091: delivery stage on Current Projects.
-- Set by dragging a project on the Current Projects board. Null = worked out from the plan's
-- phases (src/lib/projectStage.ts). Additive; nothing else writes it.
alter table public.pipeline_projects add column if not exists delivery_stage text;
alter table public.pipeline_projects drop constraint if exists pipeline_projects_delivery_stage_ck;
alter table public.pipeline_projects add constraint pipeline_projects_delivery_stage_ck
  check (delivery_stage is null or delivery_stage in ('Plan','Design','Build','UAT','Live'));
