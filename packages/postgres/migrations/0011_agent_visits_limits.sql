-- Enid migration 0011: bounds on front-door visits (BUILD_PLAN M3-13).
--
-- agent_visits (0001) records every hit on the front door: llms.txt, Markdown pages, the agent
-- card and catalog, ask, and the public MCP endpoint. The question comes from an outside caller,
-- so the database bounds it as well as the application: redacted text of at most 200 characters,
-- and a caller label of at most 200. The caller's address is never stored; there is no column
-- for it. The table stays insert and select only (0001); the maintenance role prunes old rows.

alter table agent_visits
  add constraint agent_visits_question_length check (question is null or char_length(question) <= 200),
  add constraint agent_visits_caller_length check (caller is null or char_length(caller) <= 200);

-- The weekly report reads unanswered questions per project and week.
create index agent_visits_unanswered on agent_visits (project_id, at desc) where answered = false;
