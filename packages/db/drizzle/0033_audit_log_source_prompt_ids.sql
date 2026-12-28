-- Every knowledge-base (source) prompt composed into an answer's system
-- prompt, in block order. An answer drawing on several sources carries one
-- block per source, which the single source_prompt_id (0028) cannot record;
-- source_prompt_id is still written when exactly one applied. Null when no
-- model was called and on /search. No foreign key: audit rows outlive the
-- prompts they point at. Additive, forward-only.
ALTER TABLE "audit_log" ADD COLUMN IF NOT EXISTS "source_prompt_ids" uuid[];
