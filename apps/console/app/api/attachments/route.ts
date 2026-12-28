import { unstable_rethrow } from "next/navigation";
import { ApiError, apiAuth, apiMode, scopedPath } from "../../../lib/api.ts";
import { MAX_ATTACHMENT_BYTES } from "../../../lib/attachments.ts";

function refused(status: number, code: string, error: string): Response {
  return Response.json({ error, code }, { status });
}

export async function POST(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return refused(403, "cross_site", "Upload files from the console itself.");
  if (Number(request.headers.get("content-length") ?? 0) > MAX_ATTACHMENT_BYTES) {
    return refused(413, "attachment_too_large", "Files can be up to 4 MB each.");
  }
  try {
    if (apiMode() === "fixtures") return refused(503, "api_unconfigured", "Attaching files needs a factory; this is sample data.");
    const name = new URL(request.url).searchParams.get("name") ?? "";
    const { url, token } = await apiAuth();
    const path = await scopedPath("/tasks/attachments");
    const upstream = await fetch(`${url}/v1${path}?name=${encodeURIComponent(name)}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/octet-stream" },
      body: await request.arrayBuffer(),
      cache: "no-store",
    });
    return new Response(await upstream.text(), {
      status: upstream.status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
  } catch (err) {
    unstable_rethrow(err);
    if (err instanceof ApiError) return refused(err.status, err.code, err.message);
    return refused(502, "unreachable", "The control plane didn't answer.");
  }
}
