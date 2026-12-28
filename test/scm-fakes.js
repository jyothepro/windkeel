/**
 * In-memory GitLab and Bitbucket Cloud, spoken to through an injected `fetch`. They model the parts
 * that differ from GitHub: separate note collections for issues and merge requests, statuses that
 * refuse a no-op transition, short commit hashes, no issues, and per-token git access.
 */
const json = (status, body, headers = {}) =>
  new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

const SHA = "a".repeat(40);

function gitAccess(state, url, init) {
  const basic = Buffer.from(String(init.headers.authorization).replace(/^Basic /, ""), "base64").toString("utf8");
  const [username, token] = [basic.slice(0, basic.indexOf(":")), basic.slice(basic.indexOf(":") + 1)];
  state.gitProbes.push({ username, service: url.searchParams.get("service") });
  const push = url.searchParams.get("service") === "git-receive-pack";
  const allowed = push ? state.canPush : state.canRead;
  return new Response("", { status: allowed.has(token) ? 200 : 403 });
}

export function fakeGitLab(options = {}) {
  const state = {
    host: "gitlab.com",
    path: "group/sub/project",
    projectId: 4242,
    apiToken: "glpat-api-token",
    canPush: new Set(["glpat-push-token"]),
    canRead: new Set(["glpat-read-token", "glpat-push-token"]),
    branches: {},
    tree: [],
    members: [],
    issues: {},
    mergeRequests: [],
    notes: { issues: {}, merge_requests: {} },
    statuses: [],
    commits: {},
    calls: [],
    gitProbes: [],
    forkedFrom: undefined,
    nextId: 100,
    ...options,
  };
  const fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname.endsWith(".git/info/refs")) return gitAccess(state, url, init);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace("/api/v4", "");
    state.calls.push({ method, path, body, query: Object.fromEntries(url.searchParams) });
    if (url.host !== state.host) return json(404, { message: "404" });
    if (init.headers.authorization !== `Bearer ${state.apiToken}`) return json(401, { message: "401 Unauthorized" });
    const project = path.match(/^\/projects\/([^/]+)(.*)$/);
    const id = decodeURIComponent(project?.[1] ?? "");
    if (id !== String(state.projectId) && id !== state.path) return json(404, { message: "404 Project Not Found" });
    const rest = project[2];
    const page = (items) => json(200, Number(url.searchParams.get("page") ?? 1) === 1 ? items : []);
    if (rest === "") {
      return json(200, {
        id: state.projectId,
        path_with_namespace: state.path,
        default_branch: "trunk",
        ...(state.forkedFrom ? { forked_from_project: state.forkedFrom } : {}),
      });
    }
    let m;
    if ((m = rest.match(/^\/repository\/branches\/(.+)$/))) {
      const head = state.branches[decodeURIComponent(m[1])];
      return head ? json(200, { commit: { id: head } }) : json(404, { message: "404 Branch Not Found" });
    }
    if (rest === "/repository/tree") {
      if (!state.branches[url.searchParams.get("ref")]) return json(404, { message: "404 Tree Not Found" });
      const [at, per] = [Number(url.searchParams.get("page")), Number(url.searchParams.get("per_page"))];
      return json(200, state.tree.slice((at - 1) * per, at * per));
    }
    if (rest === "/members/all") return page(state.members.filter((x) => x.username.includes(url.searchParams.get("query"))));
    if ((m = rest.match(/^\/issues\/(\d+)$/))) {
      const issue = state.issues[m[1]];
      return issue ? json(200, issue) : json(404, { message: "404 Not found" });
    }
    if ((m = rest.match(/^\/(issues|merge_requests)\/(\d+)\/notes(?:\/(\d+))?$/))) {
      const notes = (state.notes[m[1]][m[2]] ??= []);
      if (method === "GET") return page(notes);
      if (method === "POST" && state.failNotes) return json(500, { message: "500" });
      if (method === "POST") {
        const note = { id: state.nextId++, body: body.body, author: { username: "project_bot" } };
        notes.push(note);
        return json(201, note);
      }
      const note = notes.find((n) => n.id === Number(m[3]));
      if (!note) return json(404, { message: "404 Note Not Found" });
      note.body = body.body;
      return json(200, note);
    }
    if (rest === "/merge_requests" && method === "GET") {
      const { state: wanted, source_branch } = Object.fromEntries(url.searchParams);
      return page(state.mergeRequests.filter((r) => (!wanted || r.state === wanted) && (!source_branch || r.source_branch === source_branch)));
    }
    if (rest === "/merge_requests") {
      const mr = {
        iid: state.nextId++,
        title: body.title,
        description: body.description,
        state: "opened",
        draft: body.title.startsWith("Draft: "),
        source_branch: body.source_branch,
        target_branch: body.target_branch,
        source_project_id: state.projectId,
        target_project_id: state.projectId,
        sha: state.branches[body.source_branch],
      };
      state.mergeRequests.push(mr);
      return json(201, state.lateSha ? { ...mr, sha: null } : mr);
    }
    if ((m = rest.match(/^\/merge_requests\/(\d+)$/))) {
      const mr = state.mergeRequests.find((r) => r.iid === Number(m[1]));
      return mr ? json(200, mr) : json(404, { message: "404 Not found" });
    }
    if (rest.match(/^\/merge_requests\/\d+\/commits$/)) {
      return page(Object.entries(state.commits).map(([sha, c]) => ({ id: sha, author_email: c.email, authored_date: c.at, parent_ids: [] })));
    }
    if ((m = rest.match(/^\/repository\/commits\/([0-9a-f]+)$/))) return json(200, { parent_ids: state.commits[m[1]].parents });
    if ((m = rest.match(/^\/repository\/commits\/([0-9a-f]+)\/statuses$/))) return page(state.statuses.filter((s) => s.sha === m[1]));
    if ((m = rest.match(/^\/statuses\/([0-9a-f]+)$/))) {
      const known = state.statuses.find((s) => s.sha === m[1] && s.name === body.name);
      if (known?.status === body.state) {
        return json(400, { message: { status: [`Cannot transition status via :succeed from :${known.status}`] } });
      }
      const status = known ?? { id: state.nextId++, sha: m[1], name: body.name };
      Object.assign(status, { status: body.state, description: body.description });
      if (!known) state.statuses.push(status);
      return json(201, status);
    }
    return json(404, { message: `unhandled ${method} ${rest}` });
  };
  return { state, fetch };
}

export function fakeBitbucket(options = {}) {
  const state = {
    path: "team/service",
    uuid: "{11111111-2222-3333-4444-555555555555}",
    apiToken: "ATCTT-api-token",
    canPush: new Set(["ATCTT-push-token"]),
    canRead: new Set(["ATCTT-read-token", "ATCTT-push-token"]),
    branches: {},
    tree: [],
    pullRequests: [],
    comments: {},
    statuses: [],
    commits: [],
    calls: [],
    gitProbes: [],
    nextId: 100,
    ...options,
  };
  const fetch = async (input, init = {}) => {
    const url = new URL(input);
    if (url.pathname.endsWith(".git/info/refs")) return gitAccess(state, url, init);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    const path = url.pathname.replace("/2.0", "");
    const q = url.searchParams.get("q") ?? "";
    state.calls.push({ method, path, body, q });
    if (init.headers.authorization !== `Bearer ${state.apiToken}`) return json(401, { error: { message: "bad token" } });
    const prefix = `/repositories/${state.path}`;
    if (!path.startsWith(prefix)) return json(404, { error: { message: "not found" } });
    const rest = path.slice(prefix.length);
    const page = (values) => json(200, { values });
    if (rest === "") return json(200, { uuid: state.uuid, full_name: state.path, mainbranch: { name: "trunk" } });
    let m;
    if (rest === "/refs/branches") {
      const name = q.match(/^name = "(.*)"$/)?.[1];
      return page(state.branches[name] ? [{ name, target: { hash: state.branches[name] } }] : []);
    }
    if ((m = rest.match(/^\/src\/([0-9a-f]{40})\/$/)) && Object.values(state.branches).includes(m[1])) {
      const from = Number(url.searchParams.get("page") ?? 0);
      const per = Number(url.searchParams.get("pagelen") ?? 100);
      const more = from + per < state.tree.length;
      return json(200, {
        values: state.tree.slice(from, from + per),
        ...(more ? { next: `https://api.bitbucket.org/2.0${path}?pagelen=${per}&page=${from + per}` } : {}),
      });
    }
    if (rest === "/pullrequests" && method === "GET") {
      const branch = q.match(/source\.branch\.name = "([^"]*)"/)?.[1];
      const open = q.includes('state = "OPEN"');
      const drafts = q.includes("draft = true OR draft = false");
      return page(
        state.pullRequests.filter(
          (p) => (!branch || p.source.branch.name === branch) && (!open || p.state === "OPEN") && (drafts || !p.draft),
        ),
      );
    }
    if (rest === "/pullrequests") {
      const end = (name) => ({ branch: { name }, commit: { hash: (state.branches[name] ?? SHA).slice(0, 12) }, repository: { uuid: state.uuid } });
      const pull = {
        id: state.nextId++,
        title: body.title,
        description: body.description,
        state: "OPEN",
        draft: body.draft,
        source: end(body.source.branch.name),
        destination: end(body.destination.branch.name),
      };
      state.pullRequests.push(pull);
      return json(201, pull);
    }
    if ((m = rest.match(/^\/pullrequests\/(\d+)\/comments(?:\/(\d+))?$/))) {
      const comments = (state.comments[m[1]] ??= []);
      if (method === "GET") return page(comments);
      if (method === "POST") {
        const comment = { id: state.nextId++, content: { raw: body.content.raw } };
        comments.push(comment);
        return json(201, comment);
      }
      const comment = comments.find((c) => c.id === Number(m[2]));
      comment.content.raw = body.content.raw;
      return json(200, comment);
    }
    if ((m = rest.match(/^\/pullrequests\/(\d+)$/))) return json(200, state.pullRequests.find((p) => p.id === Number(m[1])));
    if (rest.match(/^\/pullrequests\/\d+\/commits$/)) return page(state.commits);
    if ((m = rest.match(/^\/commit\/([0-9a-f]+)\/statuses$/))) return page(state.statuses.filter((s) => s.sha === m[1]));
    if ((m = rest.match(/^\/commit\/([0-9a-f]+)\/statuses\/build$/))) {
      const known = state.statuses.find((s) => s.sha === m[1] && s.key === body.key);
      const status = Object.assign(known ?? { sha: m[1] }, body);
      if (!known) state.statuses.push(status);
      return json(known ? 200 : 201, status);
    }
    if ((m = rest.match(/^\/commit\/([0-9a-f]+)$/))) {
      const full = Object.values(state.branches).find((sha) => sha.startsWith(m[1]));
      return full ? json(200, { hash: full }) : json(404, { error: { message: "no commit" } });
    }
    return json(404, { error: { message: `unhandled ${method} ${rest}` } });
  };
  return { state, fetch };
}
