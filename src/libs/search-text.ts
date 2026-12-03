import type { PaginatedResult } from '@/repositories/builder/types';

/**
 * Text as a search compares it: lowercase, no accents, no Arabic short vowels.
 *
 * A tablet keyboard makes "é" a long press, so the shop types "beton" and
 * "tole" and expects "Fer à béton" and "Tôle". The same goes for a name
 * written once with its vowel marks and searched without them.
 */
export function searchable(text: string): string {
  return text
    .normalize('NFD')
    .replace(/[̀-ًͯ-ٰٟ]/g, '')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

/** How many records a search reads per round: enough to keep rounds few, small enough to stay fast. */
export const SEARCH_PAGE = 300;

/**
 * Reads a filtered query until `limit` matches have turned up.
 *
 * DynamoDB applies the page size before the filter: asked for eight products
 * matching "fer", it reads the eight newest and returns those of them that
 * match — often none, with the article sitting further down. So the read
 * goes on, round after round, until enough have matched or the list ends.
 *
 * Every match read is returned, even past `limit`: cutting the last round
 * short would lose the ones after the cut, since the cursor points past them.
 */
export async function collectMatches<T>(
  page: (cursor: string | undefined, size: number) => Promise<PaginatedResult<T>>,
  limit: number,
  cursor?: string,
  maxRounds = 30,
): Promise<PaginatedResult<T>> {
  const items: T[] = [];
  let next = cursor;
  let rounds = 0;
  do {
    const result = await page(next, SEARCH_PAGE);
    items.push(...result.items);
    next = result.cursor;
    rounds += 1;
  } while (next && items.length < limit && rounds < maxRounds);
  return { items, cursor: next, count: items.length };
}
