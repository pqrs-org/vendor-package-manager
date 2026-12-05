import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { type ArchiveSource, archiveUrl } from "./catalog.ts";

const downloadTimeoutMs = 120_000;
const redirectStatuses = [301, 302, 303, 307, 308];

export async function downloadArchive(
  source: ArchiveSource,
  file: string,
  fetcher: typeof fetch,
  progress?: (percent: number) => void,
): Promise<void> {
  const signal = AbortSignal.timeout(downloadTimeoutMs);
  let url = archiveUrl(source.url);
  const hash = createHash("sha256");
  // Validate each redirect before following it and share one timeout across the entire download.
  for (let redirects = 0; ; ++redirects) {
    const response = await fetcher(url, {
      headers: { "accept-encoding": "identity" },
      redirect: "manual",
      signal,
    });
    if (redirectStatuses.includes(response.status)) {
      const location = response.headers.get("location");
      await response.body?.cancel();
      if (!location || redirects >= 5) {
        throw new Error(`Could not follow archive download redirect from ${url.origin}`);
      }
      url = archiveUrl(new URL(location, url).href);
      continue;
    }
    if (response.status !== 200 || !response.body) {
      await response.body?.cancel();
      throw new Error(`HTTP ${response.status} downloading archive from ${url.origin}`);
    }
    const total = Number(response.headers.get("content-length"));
    await pipeline(
      response.body,
      async function* (chunks: AsyncIterable<Uint8Array>) {
        let received = 0;
        for await (const chunk of chunks) {
          hash.update(chunk);
          received += chunk.byteLength;
          if (total > 0) {
            progress?.(Math.min(99, Math.floor((received * 100) / total)));
          }
          yield chunk;
        }
      },
      createWriteStream(file, { flags: "wx" }),
      { signal },
    );
    break;
  }
  const actual = hash.digest("hex");
  if (actual !== source.sha256) {
    throw new Error(`Archive SHA-256 mismatch: expected ${source.sha256}, got ${actual}`);
  }
  progress?.(100);
}
