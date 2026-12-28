import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** An `EvidenceStorage` over a map: real bytes in and out, keyed `<bucket>/<key>/<file>`. */
export class MemoryStorage {
  objects = new Map();

  async putPackage(localDir, bucket, key) {
    for (const entry of readdirSync(localDir, { recursive: true, withFileTypes: true })) {
      if (!entry.isFile()) continue;
      const path = join(entry.parentPath, entry.name);
      this.objects.set(`${bucket}/${key}${path.slice(localDir.length)}`, readFileSync(path));
    }
  }

  async deletePackage(bucket, key) {
    for (const name of this.objects.keys()) if (name.startsWith(`${bucket}/${key}/`)) this.objects.delete(name);
  }

  async listPackage(bucket, key) {
    return [...this.objects.keys()].filter((n) => n.startsWith(`${bucket}/${key}/`)).map((n) => n.slice(bucket.length + 1));
  }

  async getPackageFile(bucket, key, path) {
    const bytes = this.objects.get(`${bucket}/${key}/${path}`);
    if (!bytes) throw new Error(`no object at ${bucket}/${key}/${path}`);
    return bytes;
  }

  async presignPackageFile(bucket, key, path) {
    return `memory://${bucket}/${key}/${path}`;
  }
}
