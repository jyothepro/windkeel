-- An organization's own MCP servers, offered to the maker during a run (ADR-0048).
--
-- Additive. No row means no server, which is every organization today: a run then launches its
-- harness exactly as before. `engineering_run.mcp_servers` is null on every earlier run, and null
-- reads as "none".
--
-- **Remote servers only.** `url` is one https endpoint speaking MCP's Streamable HTTP transport.
-- It is not editable: a stored token belongs to the endpoint it was given for, so pointing a server
-- somewhere else is a new row with a new token.
--
-- **The token is sealed** (`src/factory/secret-box.ts`) to the stage deployment's key pair and
-- attached at the egress proxy. It never enters a sandbox. All four credential columns are set
-- together or not at all.
--
-- **Maker only** (ADR-0048 §4). The verifier never reads this table.
--
-- No object here is schema-qualified (ADR-0024 §11).

create table mcp_server (
  id                       uuid primary key default gen_random_uuid(),
  organization_id          uuid not null references organization (id),
  -- Null: every repository the organization works on.
  repository_id            uuid references repository (id),
  name                     text not null check (name ~ '^[a-z][a-z0-9-]{0,31}$'),
  url                      text not null check (url ~ '^https?://' and char_length(url) <= 2048),
  auth_header              text,
  sealed_value             text,
  keypair_id               text,
  last4                    text,
  enabled                  boolean not null default true,
  created_by_principal_id  uuid references principal (id) on delete set null,
  created_at               timestamptz not null default now(),
  updated_at               timestamptz not null default now(),
  constraint mcp_server_credential_whole check (
    num_nonnulls(auth_header, sealed_value, keypair_id, last4) in (0, 4)
  )
);

-- The name is what the harness prefixes the server's tools with, so it is unique per organization.
create unique index mcp_server_name_idx on mcp_server (organization_id, name);

-- The servers a run was given, frozen when it was planned: `[{id, name, url}]`, never a token.
-- A server deleted or turned off later is dropped from the run; one added later never joins it.
alter table engineering_run add column mcp_servers jsonb;

-- Three more steps on the run's feed. `tool_started` and `tool_finished` carry `{server, tool}` and
-- come from the harness's stream; neither records arguments or results, which are the server's data.
-- `tool_server_unavailable` carries `{server, reason}`. It has no stream `ordinal` when the factory
-- itself left the server out.
alter table agent_event drop constraint agent_event_type_check;
alter table agent_event add constraint agent_event_type_check check (type in (
  'started', 'thinking', 'command_started', 'command_finished',
  'test_started', 'test_finished', 'file_changed', 'message',
  'completed', 'failed',
  'screenshot', 'browser_unavailable',
  'tool_started', 'tool_finished', 'tool_server_unavailable'
));
alter table agent_event drop constraint agent_event_ordinal_origin;
alter table agent_event add constraint agent_event_ordinal_origin check (
  ordinal is not null or type in ('screenshot', 'browser_unavailable', 'tool_server_unavailable')
);
create unique index agent_event_tool_server_unavailable_once
  on agent_event (agent_run_id, (payload ->> 'server'))
  where type = 'tool_server_unavailable' and ordinal is null;
