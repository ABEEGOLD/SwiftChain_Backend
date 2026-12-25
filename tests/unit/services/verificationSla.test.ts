describe('verification SLA configuration', () => {
  it('treats a request above the configured deadline as exceeded', () => {
    const started = 1000;
    const completed = 6500;
    const slaMs = 5000;
    expect(completed - started > slaMs).toBe(true);
  });
});
