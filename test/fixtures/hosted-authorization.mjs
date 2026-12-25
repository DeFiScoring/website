import { PayerLedger } from "../../worker/lib/usage-ledger.js";

// Finance fixtures start with an explicitly authorized synthetic account.
// Authorization cases use PayerLedger directly with a separately changed record.
export function fixturePayerLedger(init, { authority = {}, Ledger = PayerLedger } = {}) {
  const ledger = new Ledger(init, { readHostedAuthority: () => ({ account_kind: "pro", flag: true,
    hosted_opt_in: true, policy_version: ledger.policy_version, version: 1, ...authority }) });
  return ledger;
}

export function reserveFixture(ledger, args) {
  const decision = ledger.hostedEntitlement(args.scope);
  return ledger.reserve({ ...args, scope: { ...args.scope, entitlement_ref: decision.entitlement_ref } });
}
