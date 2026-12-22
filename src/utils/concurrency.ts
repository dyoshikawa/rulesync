/**
 * Map over items with a bounded number of operations in flight.
 *
 * `Promise.all(items.map(...))` starts every operation at once, which is fine
 * for a handful of paths and not fine for a directory tree of unknown size: a
 * few thousand concurrent `realpath` calls queue on the libuv thread pool and
 * hold their closures alive while they wait. Results keep the input order.
 *
 * `withSemaphore` in `src/lib/github-utils.ts` bounds concurrency too, but it
 * wraps one call at a time: the caller still writes `Promise.all(items.map(…))`
 * around it, so every item's promise chain is allocated up front. This walks a
 * shared cursor with `limit` workers instead, so a list of unknown size costs
 * `limit` pending operations rather than one per item.
 */
export async function mapWithConcurrency<TItem, TResult>({
  items,
  limit,
  mapper,
}: {
  items: readonly TItem[];
  limit: number;
  mapper: (item: TItem) => Promise<TResult>;
}): Promise<TResult[]> {
  const results: TResult[] = Array.from({ length: items.length });
  let nextIndex = 0;

  const runWorker = async (): Promise<void> => {
    while (nextIndex < items.length) {
      const index = nextIndex;
      nextIndex += 1;
      const item = items[index];
      if (item === undefined) {
        continue;
      }
      results[index] = await mapper(item);
    }
  };

  const workerCount = Math.max(1, Math.min(limit, items.length));
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

  return results;
}

type Waiter = { wake: () => void; next?: Waiter };

/**
 * Lets at most `limit` callers hold a permit at a time; the others wait and are
 * served in arrival order. Use it through `withSemaphore`
 * (`src/lib/github-utils.ts`), which gives the permit back on a throw too.
 *
 * The waiters form a linked list because callers queue every file of a fetched
 * tree at once, and taking the first element off a long array is slow.
 */
export class Semaphore {
  private held = 0;
  private firstWaiter: Waiter | undefined;
  private lastWaiter: Waiter | undefined;

  constructor(private readonly limit: number) {}

  /** Take a permit, waiting until one is free. */
  async acquire(): Promise<void> {
    if (this.held < this.limit) {
      this.held += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      const waiter: Waiter = { wake: resolve };
      if (this.lastWaiter === undefined) {
        this.firstWaiter = waiter;
      } else {
        this.lastWaiter.next = waiter;
      }
      this.lastWaiter = waiter;
    });
  }

  /**
   * Give a permit back. The longest waiter takes it over, so `held` changes
   * only when nobody waits. An extra call does not raise the limit.
   */
  release(): void {
    const waiter = this.firstWaiter;
    if (waiter === undefined) {
      this.held = Math.max(0, this.held - 1);
      return;
    }
    this.firstWaiter = waiter.next;
    if (this.firstWaiter === undefined) {
      this.lastWaiter = undefined;
    }
    waiter.wake();
  }
}
