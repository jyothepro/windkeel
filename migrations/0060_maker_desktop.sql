-- The maker's virtual desktop (ADR-0050).
--
-- `workspace.maker_desktop` is what the desktop install came to, on the maker's workspace row:
-- `{status, reason?, helper?, startCommand?, durationMs}`. Null when none was attempted.
--
-- `desktop_unavailable` is a feed event Windkeel writes itself when the install failed, payload
-- `{reason}`, at most once per agent run. Like `browser_unavailable` (0047) it has no stream ordinal.
-- The screenshots reuse `maker_screenshot` and the `screenshot` event.
--
-- Additive: a nullable column, and two checks replaced by ones that accept strictly more.
alter table workspace add column maker_desktop jsonb;

alter table agent_event drop constraint agent_event_type_check;
alter table agent_event add constraint agent_event_type_check check (type in (
  'started', 'thinking', 'command_started', 'command_finished',
  'test_started', 'test_finished', 'file_changed', 'message',
  'completed', 'failed',
  'screenshot', 'browser_unavailable', 'desktop_unavailable',
  'tool_started', 'tool_finished', 'tool_server_unavailable'
));
alter table agent_event drop constraint agent_event_ordinal_origin;
alter table agent_event add constraint agent_event_ordinal_origin check (
  ordinal is not null or type in ('screenshot', 'browser_unavailable', 'desktop_unavailable', 'tool_server_unavailable')
);
create unique index agent_event_desktop_unavailable_once
  on agent_event (agent_run_id) where type = 'desktop_unavailable';
