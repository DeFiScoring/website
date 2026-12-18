// assets/js/pro/sample.js — the EX-104 synthetic sample book (#743). Simulated data, labelled as such
// wherever it is shown. Generated from test/fixtures/pro-reports/ex-104.json; test/pro-ui.mjs checks they match.
export const SAMPLE_LABEL = "Sample book — simulated data, not a real wallet";
export const SAMPLE_INPUT = Object.freeze({
  "book_id": "bk_ex104",
  "audience": "owner",
  "currency": "USD",
  "cutoff": "2026-12-01T00:00:00Z",
  "observed_at": "2026-12-01T00:00:00Z",
  "fx": {
    "EUR": {
      "rate": "0.92",
      "as_of": "2026-12-01T00:00:00Z",
      "evidence_id": "ev_fx_eur"
    }
  },
  "model": {
    "id": "lending-hf",
    "version": "1.0.0"
  },
  "methods": [
    {
      "id": "hf-exact",
      "version": "1.0.0"
    }
  ],
  "policy_versions": {
    "source_policy": "fixture-1",
    "field_permissions": "fixture-1"
  },
  "evidence": [
    {
      "id": "ev_pos_c1",
      "digest": "sha256:1111111111111111111111111111111111111111111111111111111111111111",
      "status": "current",
      "observed_at": "2026-12-01T00:00:00Z"
    },
    {
      "id": "ev_pos_d1",
      "digest": "sha256:2222222222222222222222222222222222222222222222222222222222222222",
      "status": "current",
      "observed_at": "2026-12-01T00:00:00Z"
    },
    {
      "id": "ev_hold_a",
      "digest": "sha256:3333333333333333333333333333333333333333333333333333333333333333",
      "status": "current",
      "observed_at": "2026-12-01T00:00:00Z"
    }
  ],
  "positions": [
    {
      "id": "c1",
      "kind": "collateral",
      "section": "lending",
      "chain": "ethereum",
      "asset": "WETH",
      "market_id": "aave-v3:ethereum",
      "quantity": "5",
      "unit_scale": 18,
      "price": "2500",
      "liquidation_threshold": "0.8",
      "status": "assessed",
      "evidence_ids": [
        "ev_pos_c1"
      ],
      "extension": {
        "market": "aave-v3:ethereum",
        "collateral": "WETH",
        "debt": "USDC",
        "liquidation_threshold": "0.8"
      }
    },
    {
      "id": "d1",
      "kind": "debt",
      "section": "lending",
      "chain": "ethereum",
      "asset": "USDC",
      "market_id": "aave-v3:ethereum",
      "quantity": "8000",
      "unit_scale": 6,
      "price": "1",
      "status": "assessed",
      "evidence_ids": [
        "ev_pos_d1"
      ],
      "extension": {
        "market": "aave-v3:ethereum",
        "collateral": "WETH",
        "debt": "USDC",
        "liquidation_threshold": "0.8"
      }
    },
    {
      "id": "h1",
      "kind": "holding",
      "section": "wallet",
      "chain": "ethereum",
      "asset": "SYN-A",
      "quantity": "100",
      "unit_scale": 18,
      "price": "12.5",
      "status": "assessed",
      "evidence_ids": [
        "ev_hold_a"
      ],
      "extension": {
        "address_alias": "wallet-1",
        "chains": [
          "ethereum"
        ]
      }
    },
    {
      "id": "h2",
      "kind": "holding",
      "section": "wallet",
      "chain": "ethereum",
      "asset": "SYN-B",
      "quantity": "40",
      "unit_scale": 18,
      "status": "missing",
      "reason": "no_price"
    },
    {
      "id": "h3",
      "kind": "holding",
      "section": "wallet",
      "chain": "base",
      "asset": "SYN-C",
      "quantity": "7",
      "unit_scale": 18,
      "status": "excluded",
      "reason": "deployment_not_admitted"
    }
  ],
  "scenarios": [
    {
      "id": "shock_15",
      "shock": "-0.15",
      "label": "Collateral −15%"
    },
    {
      "id": "shock_20",
      "shock": "-0.20",
      "label": "Collateral −20%"
    }
  ],
  "notes": [
    {
      "id": "n1",
      "text": "Owner-only note: consider repaying 1,000 USDC.",
      "visibility": "owner"
    },
    {
      "id": "n2",
      "text": "Recipient note: figures as of the cutoff.",
      "visibility": "recipient"
    }
  ]
});
