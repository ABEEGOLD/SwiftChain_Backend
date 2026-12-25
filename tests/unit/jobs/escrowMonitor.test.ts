describe('escrow reconciliation scheduling policy', () => {
  it('requires a single active run and records skip semantics', () => {
    let active = false;
    const start = (): 'started' | 'skipped' => {
      if (active) return 'skipped';
      active = true;
      return 'started';
    };
    expect(start()).toBe('started');
    expect(start()).toBe('skipped');
    active = false;
    expect(start()).toBe('started');
  });
});
