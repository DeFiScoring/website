// Internal Durable Object binding client. Any unavailable authority fails closed.
export function payerLedgerClient(namespace, payer) {
  async function call(op, args) {
    try {
      const stub = namespace.get(namespace.idFromName(payer));
      const url = new URL('https://payer-ledger.internal/');
      url.searchParams.set('payer', payer);
      const body = JSON.stringify({ op, args }, (_, value) => typeof value === 'bigint' ? { $n: String(value) } : value);
      const response = await stub.fetch(new Request(url, { method: 'POST', body }));
      if (response.ok) {
        const result = JSON.parse(await response.text(), (_, value) => value && typeof value === 'object' && '$n' in value ? BigInt(value.$n) : value);
        if (typeof result?.ok === 'boolean') return result;
      }
    } catch {
      // A missing binding or failed request cannot authorize execution or a debit.
    }
    return { ok: false, code: 'authority_unavailable' };
  }

  return {
    hostedEntitlement: (scope) => call('hosted_entitlement', { scope }),
    reserve: (args) => call('reserve', args),
    allocate: (key, tasks) => call('allocate', { key, tasks }),
    dispatch: (key, now, workflow_id) => call('dispatch', { key, now, workflow_id }),
    claimAttempt: (key, workflow_id, task) => call('claim_attempt', { key, workflow_id, task }),
    cancel: (key, now) => call('cancel', { key, now }),
    markUncertain: (key) => call('mark_uncertain', { key }),
    statement: (args) => call('statement', args),
    settle: (key, priced, now) => call('settle', { key, priced, now }),
  };
}
