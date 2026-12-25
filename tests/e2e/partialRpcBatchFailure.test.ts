type Page = { ledger: number; eventIds: string[] };

async function consumeScriptedPages(
  pages: Array<Page | Error>,
  persisted: Set<string>,
): Promise<{ checkpoint: number; failedLedger: number | null }> {
  let checkpoint = 0;
  for (const page of pages) {
    if (page instanceof Error) return { checkpoint, failedLedger: checkpoint + 1 };
    for (const eventId of page.eventIds) persisted.add(eventId);
    checkpoint = page.ledger;
  }
  return { checkpoint, failedLedger: null };
}

describe('partial RPC batch recovery', () => {
  it('persists successful pages, retries the failed range, and converges without duplicates', async () => {
    const persisted = new Set<string>();
    const interrupted = await consumeScriptedPages(
      [
        { ledger: 10, eventIds: ['a', 'b'] },
        new Error('page 2 unavailable'),
        { ledger: 12, eventIds: ['d'] },
      ],
      persisted,
    );
    expect(interrupted).toEqual({ checkpoint: 10, failedLedger: 11 });
    expect([...persisted]).toEqual(['a', 'b']);

    const recovered = await consumeScriptedPages(
      [
        { ledger: 11, eventIds: ['c'] },
        { ledger: 12, eventIds: ['d'] },
      ],
      persisted,
    );
    expect(recovered).toEqual({ checkpoint: 12, failedLedger: null });
    expect([...persisted]).toEqual(['a', 'b', 'c', 'd']);
  });
});
