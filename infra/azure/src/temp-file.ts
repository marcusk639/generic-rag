import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A file in a fresh 0700 directory, mode 0600; `remove` deletes both and is
 * safe to repeat. `suffix` ends the file name (Terraform reads a var file as
 * JSON only when its name ends in `.json`).
 */
export async function createTempFile(
  content: string,
  suffix = "",
): Promise<{ path: string; remove: () => Promise<void> }> {
  const dir = await mkdtemp(join(tmpdir(), "rag-azure-"));
  const path = join(dir, `value${suffix}`);
  await writeFile(path, content, { mode: 0o600 });
  return {
    path,
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}
