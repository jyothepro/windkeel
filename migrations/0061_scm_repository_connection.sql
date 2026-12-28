-- GitLab and Bitbucket repositories (ADR-0051). Additive.
--
-- One row per connected repository. The three tokens are v2 sealed boxes (`secret-box.ts`,
-- ADR-0026 §2) bound to `scm_connection:<connection_id>:<repository_id>:<api|push|read>`: ingress seals them and
-- cannot open them; only the flow function, holding `WINDKEEL_SECRET_PRIVATE_KEY`, can. The api
-- token opens pull requests and comments, the push token is the maker's, the read token the
-- verifier's, so no role is handed another's access.
--
-- A disconnect deletes the row. The webhook address and its secret both derive from `id`, so
-- they die with it.

create table scm_repository_connection (
  id               uuid primary key,
  organization_id  uuid not null references organization (id),
  repository_id    uuid not null unique references repository (id),
  provider         text not null check (provider in ('gitlab', 'bitbucket')),
  host             text not null,
  external_id      text not null,
  sealed_api_token  text not null,
  sealed_push_token text not null,
  sealed_read_token text not null,
  keypair_id       text not null,
  api_last4        text not null,
  push_last4       text not null,
  read_last4       text not null,
  created_by_principal_id uuid references principal (id),
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now()
);

create index scm_repository_connection_organization_idx on scm_repository_connection (organization_id);
