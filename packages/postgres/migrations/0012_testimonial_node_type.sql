-- Enid migration 0012: the testimonial node type (BUILD_PLAN M3-14).
--
-- A testimonial node cites one record whose words a person gave to be published, with a status.
-- It holds no text: the words stay in the record, so erasing the record removes them from every
-- version. The node types allowed in node_revs must match NodeType in contracts.ts, and
-- test/constants-match.test.mjs checks that the latest definition here does.

alter table node_revs drop constraint node_revs_type_check;
alter table node_revs add constraint node_revs_type_check check (type in (
  'route','page','redirect','asset','fact','theme','collection','form','tool',
  'rule','action','component','module','agent','policy','link','testimonial'));
