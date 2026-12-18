// TEST CONTROL ONLY. A ledger that reads its total, awaits a timer (which
// lets other requests in), then writes. Under concurrency it over-reserves.
// test/payer-ledger-do.mjs uses it to show the harness can detect a race.
export class RacyLedgerDO {
  constructor() { this.total = 0; this.holds = 0; }
  async fetch(request) {
    const { max, cap } = await request.json();
    const seen = this.total;
    await new Promise((r) => setTimeout(r, 5));
    if (seen + max > cap) return Response.json({ ok: false, code: 'over_payer_cap' });
    this.total = seen + max; this.holds++;
    return Response.json({ ok: true });
  }
}
