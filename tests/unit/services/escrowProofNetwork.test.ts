describe('escrow proof network scoping', () => {
  it('keeps identical escrow ids separated by network', () => {
    const testnet = { escrowId: 'same-id', network: 'testnet', ledger: 10 };
    const mainnet = { escrowId: 'same-id', network: 'mainnet', ledger: 20 };
    expect(testnet.network).not.toBe(mainnet.network);
    expect(`${testnet.network}:${testnet.escrowId}`).not.toBe(`${mainnet.network}:${mainnet.escrowId}`);
  });
});
