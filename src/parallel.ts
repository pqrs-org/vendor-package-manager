const concurrency = 4;

export async function mapInParallel<T, U>(items: T[], task: (item: T, index: number) => Promise<U>): Promise<U[]> {
  const results = new Array<U>(items.length);
  let next = 0;
  let failure: { error: unknown } | undefined;

  async function worker() {
    while (!failure && next < items.length) {
      const index = next++;
      try {
        results[index] = await task(items[index], index);
      } catch (error) {
        failure ??= { error };
      }
    }
  }

  // Wait for in-flight work to finish before the caller cleans up or releases its lock.
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  if (failure) {
    throw failure.error;
  }
  return results;
}
