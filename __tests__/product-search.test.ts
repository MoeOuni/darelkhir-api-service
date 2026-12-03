import { collectMatches, searchable, SEARCH_PAGE } from '@libs/search-text';
import { ProductEntity } from '@/entities/ProductEntity';
import { ProductRepository } from '@/repositories/ProductRepository';

/**
 * Finding a product by typing a few letters of it.
 *
 * Every picker in the dashboard — a new order, a declared invoice, the price
 * tickets — now asks the server rather than filtering a first page it holds.
 * So the server's search has to find the article wherever it sits in a
 * catalogue of hundreds, and find it the way the shop types it.
 */

describe('the way the shop types', () => {
  it('ignores accents and case', () => {
    expect(searchable('Fer à BÉTON  Ø12')).toBe('fer a beton ø12');
    expect(searchable('Tôle galvanisée')).toBe('tole galvanisee');
  });

  it('ignores Arabic vowel marks', () => {
    expect(searchable('حَدِيد')).toBe('حديد');
  });

  it('keeps every product findable without its accents', () => {
    const p = new ProductEntity({ sk: 'PRODUCT#a', code: 'FB12', name: { fr: 'Fer à béton 12 mm', ar: 'حديد 12' }, aliases: ['Chabka 20'] } as any);
    const key = (p.valueOf() as any).searchKey as string;
    expect(key).toContain('beton');
    expect(key).toContain('chabka 20');
    expect(key).toContain('fb12');
  });
});

describe('reading on until enough have matched', () => {
  /** A catalogue read in rounds; `matches` per round is what the filter let through. */
  const rounds = (matches: number[]) => {
    const asked: (string | undefined)[] = [];
    const page = async (cursor: string | undefined) => {
      asked.push(cursor);
      const i = cursor ? Number(cursor) : 0;
      return { items: Array.from({ length: matches[i] }, (_, k) => `r${i}-${k}`), cursor: i + 1 < matches.length ? String(i + 1) : undefined, count: matches[i] };
    };
    return { asked, page };
  };

  /** The bug this replaces: the first round found nothing, and nothing came back. */
  it('goes past rounds where nothing matched', async () => {
    const { page, asked } = rounds([0, 0, 1, 0]);
    const result = await collectMatches(page, 8);
    expect(result.items).toEqual(['r2-0']);
    expect(asked).toEqual([undefined, '1', '2', '3']);
    expect(result.cursor).toBeUndefined();
  });

  it('stops once it has enough, and says where to go on from', async () => {
    const { page, asked } = rounds([3, 6, 9]);
    const result = await collectMatches(page, 8);
    expect(result.items).toHaveLength(9);
    expect(asked).toHaveLength(2);
    expect(result.cursor).toBe('2');
  });

  it('gives up after a bounded number of rounds', async () => {
    const { page, asked } = rounds(Array(100).fill(0));
    await collectMatches(page, 8, undefined, 5);
    expect(asked).toHaveLength(5);
  });
});

describe('the catalogue search itself', () => {
  /**
   * Two hundred products, the one wanted is the 150th: past any first page.
   * The query below stands in for DynamoDB: it reads `limit` records, then
   * applies the filter — which is exactly the behaviour that hid products.
   */
  it('finds a product far down the catalogue', async () => {
    const catalogue = Array.from({ length: 200 }, (_, i) =>
      ({ id: 'PRODUCT', sk: `PRODUCT#${i}`, code: `P${i}`, name: { fr: i === 150 ? 'Fer à béton 12 mm' : `Article ${i}`, ar: '' }, searchKey: searchable(i === 150 ? 'Fer à béton 12 mm' : `Article ${i}`) }));
    const sizes: number[] = [];
    const repository = new ProductRepository();
    (repository as any).builder = () => {
      let start = 0; let size = 20; let wanted = '';
      const q: any = {
        query: () => q, orderReverse: () => q, filter: () => q,
        setCursor: (c?: string) => { start = c ? Number(c) : 0; return q; },
        setLimit: (n: number) => { size = n; sizes.push(n); return q; },
        filterContainsOrGroups: (groups: { value: string }[]) => { wanted = groups[0].value; return q; },
        execute: async () => {
          const read = catalogue.slice(start, start + size);
          const next = start + size < catalogue.length ? String(start + size) : undefined;
          return { items: read.filter((r) => r.searchKey.includes(wanted)), cursor: next, count: 0 };
        },
      };
      return { query: () => q };
    };
    const result = await repository.listAll(undefined, 8, undefined, 'beton');
    expect(result.items.map((p) => p.code)).toEqual(['P150']);
    expect(sizes.every((n) => n === SEARCH_PAGE)).toBe(true);
  });
});
