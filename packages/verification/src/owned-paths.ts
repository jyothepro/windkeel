export const OWNED_PATHS_EVIDENCE_TYPE = "owned_paths_result";

export function normalizeOwnedPath(raw: string): string | null {
  let path = raw.trim().replace(/^(?:\.\/)+/, "");
  if (path.endsWith("/**")) path = path.slice(0, -2);
  if (!path || path.startsWith("/") || path.length > 300) return null;
  if (/[\\*?\u0000-\u001f\u007f`]/.test(path)) return null;
  const segments = (path.endsWith("/") ? path.slice(0, -1) : path).split("/");
  if (segments.some((s) => s === "" || s === "." || s === "..")) return null;
  return segments[0]!.toLowerCase() === ".git" ? null : path;
}

export function ownsPath(owned: string, file: string): boolean {
  return owned.endsWith("/") ? file.startsWith(owned) : file === owned;
}

export function ownedPathsOverlap(a: string, b: string): boolean {
  const left = a.endsWith("/") ? a : `${a}/`;
  const right = b.endsWith("/") ? b : `${b}/`;
  return left.startsWith(right) || right.startsWith(left);
}

export function pathsOutside(owned: readonly string[], files: readonly string[]): string[] {
  return files.filter((file) => !owned.some((path) => ownsPath(path, file)));
}

export function overlapBetween(
  owners: ReadonlyArray<readonly string[]>,
): { left: number; right: number; path: string } | null {
  for (let left = 0; left < owners.length; left += 1) {
    for (let right = left + 1; right < owners.length; right += 1) {
      const path = owners[left]!.find((a) => owners[right]!.some((b) => ownedPathsOverlap(a, b)));
      if (path) return { left, right, path };
    }
  }
  return null;
}
