import { ApiError, getScreenshotElements } from "../../../../../../../lib/api.ts";

const SCREENSHOT_ID = /^[0-9a-f-]{36}$/i;

export async function GET(_request: Request, { params }: { params: Promise<{ id: string; screenshotId: string }> }) {
  const { id, screenshotId } = await params;
  if (!SCREENSHOT_ID.test(screenshotId)) return Response.json({ error: "not a screenshot id" }, { status: 404 });
  try {
    return Response.json(await getScreenshotElements(id, screenshotId), { headers: { "cache-control": "private, max-age=300" } });
  } catch (err) {
    if (err instanceof ApiError && err.code === "no_elements") {
      return Response.json({ error: "This screenshot was taken without a list of the page's elements, so nothing on it can be picked." }, { status: 404 });
    }
    if (err instanceof ApiError) return Response.json({ error: err.message }, { status: err.status });
    throw err;
  }
}
