// Inputs for the evidence-ablation check: every class fixture, plus dossiers
// with every adverse fact set, so that blanking one can show a drop.
// SYNTHETIC DATA ONLY.
import { evaluateNative } from "../../../worker/lib/class-native.js";
import { evaluateProtocolToken } from "../../../worker/lib/class-protocol-token.js";
import { evaluateStablecoin } from "../../../worker/lib/class-stablecoin.js";
import { evaluateRwa } from "../../../worker/lib/class-rwa.js";
import { evaluatePosition } from "../../../worker/lib/class-derivative.js";
import { evaluateNftCollection } from "../../../worker/lib/class-nft.js";
import * as native from "../../../test/fixtures/class-native/networks.mjs";
import * as token from "../../../test/fixtures/class-protocol-token/dossiers.mjs";
import * as stable from "../../../test/fixtures/class-stablecoin/dossiers.mjs";
import * as rwa from "../../../test/fixtures/class-rwa/dossiers.mjs";
import * as deriv from "../../../test/fixtures/class-derivative/positions.mjs";
import * as nft from "../../../test/fixtures/class-nft/collections.mjs";

const items = (fixtures, field, extra = []) => [...fixtures.map((f) => ({ ...f, dossier: f[field] })), ...extra.map(([id, dossier]) => ({ id, dossier }))].filter((f) => f.dossier);
const at = (days, over) => ({ source: "synthetic_adverse", as_of: token.daysFrom(days), ...over });

export async function ablationSets() {
  const pos = native.pos("ast_adverse");
  const lst = deriv.FIXTURES.find((f) => f.id === "lst_native").position;
  const fiat = stable.FIXTURES.find((f) => f.id === "fiat_ok").dossier;
  const crypto = stable.FIXTURES.find((f) => f.id === "crypto_ratio_breach").dossier;
  const breaks = [{ start: stable.hoursBefore(60), end: null }];
  return [
    { name: "native crypto", evaluate: (d) => evaluateNative(d, native.FIXTURE_PARAMS, { as_of: native.AS_OF }), allowed: [],
      items: items(native.FIXTURES, "dossier", [["adverse", { ...pos,
        consensus: { ...pos.consensus, finality_failures: [{ date: native.daysFrom(-9) }] }, custody: { ...pos.custody, protocol_freeze: true, admin_capability: true },
        liveness: { ...pos.liveness, incidents: [{ kind: "degraded", start: native.daysFrom(-9), end: native.daysFrom(-7) }], observation_gaps: [{ start: native.daysFrom(-5), end: native.daysFrom(-4) }] } }]]) },
    { name: "protocol tokens", evaluate: (d) => evaluateProtocolToken(d, token.FIXTURE_PARAMS, { as_of: token.AS_OF }), allowed: [],
      items: items(token.FIXTURES, "dossier", [["short_delay", token.healthy("adverse", { controls: at(-1, { state: "assessed", facets: ["upgrade"], min_change_delay_seconds: 60, eoa_controlled_facets: ["pause"] }) })]]) },
    { name: "stablecoins", evaluate: (d) => evaluateStablecoin(d, stable.FIXTURE_PARAMS, { as_of: stable.AS_OF, hybrid_rules: stable.HYBRID_RULES }), allowed: [],
      items: items(stable.FIXTURES, "dossier", [["fiat_adverse", { ...fiat, redemption: { ...fiat.redemption, suspensions: breaks }, freeze: { ...fiat.freeze, events: [{ t: stable.hoursBefore(5) }] } }],
        ["crypto_adverse", { ...crypto, redemption: { ...crypto.redemption, suspensions: breaks }, freeze: fiat.freeze }]]) },
    { name: "real-world assets", evaluate: (d) => evaluateRwa(d, rwa.FIXTURE_PARAMS, { as_of: rwa.AS_OF }),
      allowed: [
        { path: /^entities\.(issuer|custodians\.\[\])$/, why: "a different entity id is a different fact, and the model cannot know that it is wrong" },
        { path: /^evidence\.\[\](\.contradicts|\.subject_id)?$/, why: "an item that no longer says it contradicts anything, or that names another subject, is not counterevidence here" },
      ],
      items: items(rwa.FIXTURES, "dossier", [["gated", rwa.complete("ast_adverse", { gate_events: [{ t: rwa.daysBefore(3) }] })]]) },
    { name: "derivative positions", evaluate: (p, f) => evaluatePosition(p, { edges: f.edges ?? deriv.EDGES, ratings: f.ratings ?? deriv.RATINGS, P: deriv.FIXTURE_PARAMS, as_of: deriv.AS_OF }), allowed: [],
      items: items(deriv.FIXTURES, "position", [["lst_adverse", { ...lst, factors: { ...lst.factors, counterparty: { ...deriv.F.queue5, eoa_upgrade: true },
        depeg: deriv.F.depegSustained, slashing: { ...deriv.F.slashConcentrated, history: [{ date: deriv.daysFrom(-90) }] } } }]]) },
    { name: "NFT collections", evaluate: (d) => evaluateNftCollection(d, nft.FIXTURE_PARAMS, { as_of: nft.AS_OF }),
      allowed: [{ path: /^sales\.cross_check$/, why: "a second sales source that was never supplied is not a conflict" }],
      items: items(nft.FIXTURES, "dossier", [["adverse", nft.healthy("col_adverse", { metadata: { ...nft.healthy().metadata, storage: "content_addressed", controller: "eoa", upgradeable: true } })]]) },
  ];
}
