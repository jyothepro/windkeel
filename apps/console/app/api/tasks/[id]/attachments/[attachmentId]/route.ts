import { apiAuth, apiMode, scopedPath } from "../../../../../../lib/api.ts";

const PASSED_THROUGH = ["content-type", "content-disposition"] as const;

export async function GET(_request: Request, { params }: { params: Promise<{ id: string; attachmentId: string }> }) {
  if (apiMode() === "fixtures") return new Response("No factory is connected; fixtures have no attachments.", { status: 404 });
  const { id, attachmentId } = await params;
  const { url, token } = await apiAuth();
  const scoped = await scopedPath(`/tasks/${encodeURIComponent(id)}/attachments/${encodeURIComponent(attachmentId)}`);
  const upstream = await fetch(`${url}/v1${scoped}`, { headers: { authorization: `Bearer ${token}` }, cache: "no-store" });
  const headers = new Headers({
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    "cache-control": "private, max-age=300",
  });
  if (upstream.status !== 200) {
    headers.set("content-type", "text/plain; charset=utf-8");
    headers.set("cache-control", "no-store");
    return new Response(await upstream.text(), { status: upstream.status, headers });
  }
  for (const name of PASSED_THROUGH) headers.set(name, upstream.headers.get(name) ?? (name === "content-type" ? "application/octet-stream" : "attachment"));
  return new Response(await upstream.arrayBuffer(), { status: 200, headers });
}
