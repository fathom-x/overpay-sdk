import type { Page } from "../request.ts";

/**
 * Every item of a cursor-paginated list, page by page, lazily. A cursor the
 * server already handed out ends the walk: following it again could only
 * repeat pages, forever.
 */
export async function* eachItem<T>(fetchPage: (cursor: string | null) => Promise<Page<T>>): AsyncGenerator<T, void, undefined> {
  let cursor: string | null = null;
  const seen = new Set<string>();
  for (;;) {
    const page: Page<T> = await fetchPage(cursor);
    yield* page.data;
    cursor = page.nextCursor;
    if (!cursor || seen.has(cursor)) return;
    seen.add(cursor);
  }
}
