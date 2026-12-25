# Node rehearsal and future activation

Owners of this runbook are the designated owner and the infrastructure
operator. See [the prerequisites register](../architecture/prerequisites.md)
for decision owners and [the connector design](../architecture/node-connector.md)
for the host and transport boundary. This runbook covers the owner-operated node
track and the separate strict Cloudflare pilot. An owner-operated node is never
an eligible source under the strict pilot policy.

## Rehearse on the fixture chain

1. Use the pinned repository toolchain. Run the fixture suites with
   `DEFI_NET_GUARD=enforce`, using the existing loopback shims. Record the
   revision and test output for `provider-registry`, `sim-chain`,
   `finality-checkpoint`, `checkpoint-store-d1`, `endpoint-health`,
   `https-rpc-adapter`, `connector`, `endpoint-enrollment`,
   `chain-credentials`, `routing-revisions`, `node-manifest`,
   `control-plane-observe`, `node-ha`, `ha-controller` and `node-acceptance`.
2. Follow the [enrollment rehearsal](enrollment-rehearsal.md). Record the
   verified registry capability, network/genesis verdict, active revision,
   finalized checkpoint, serving lineage and redacted audit references.
3. Rehearse wrong network, lag, disconnect, replica loss and whole-site loss.
   Refuse the wrong network. Keep unavailable or stale data labelled. Require
   eligible, independent standby capacity before draining. A cold controller
   restart needs a fresh connector session before routing resumes.
4. Run `node docs/ops/source-operations/browser-check.mjs` to exercise the
   #818 console fixture or add `--serve` to explore it. Chromium checks 320px,
   390px and 1440px. The fixture is under `docs/` and is excluded from site
   output. It supplies no actual administrative authority.

## Incident rehearsal

The #739 design references are [phone O24Phone](../design/issue-713/pass3/O24Phone.dc.html),
[desktop O24Desk](../design/issue-713/pass3/O24Desk.dc.html) and
[incident O24Incident](../design/issue-713/pass3/O24Incident.dc.html).
The phone fixture acknowledges an incident. Desktop fixtures freeze the affected
range, replay it into a replacement generation, review its checksum through a
separate principal, and resume the fixture. Compare the old and new generation
checksums and the synthetic audit references. Duplicate replay records one
receipt. A gap, mismatched checksum, missing elevation or denied role leaves
publication withheld. The listed lag, queue age and dead-letter counts are
scenario inputs. Real-device, assistive-technology and production console
integration are separate acceptance work.

## Gates before future hardware activation

| Gate | Evidence required |
|---|---|
| Network admission and source rights | Reviewed intended policy, chain identity, verified capabilities, coverage limits, and rights for the planned use. #195 and #211 remain prerequisites for the selected non-EVM source. |
| Deployment isolation | An approved non-production environment with distinct resource identities. Run the #257 manifest preflight and check the effective binding report. Resolve drift before dispatch. |
| Connector release | Independent review disposition for #207/#213, owner-approved host packaging, outbound connectivity, credential-reference issuance with step-up and a tested rotation and revocation procedure. |
| Data readiness | Approved finality policy, verified checkpoint and capacity for the required history. Record managed-provider parity, including feature bytes and a registered model version when scoring applies. |
| Service recovery | Durable coordination, backup and restore evidence, on-call ownership, independent failover capacity, and agreed recovery and data-loss limits. |
| Traffic authorization | The designated owner approves #214 shadow and bounded canary. Record the reviewed #258 revision, previous eligible revision and evidence window before any increase. |

## Backout

Freeze affected publication when finality, source identity or checkpoint parity
is uncertain. Preserve the last complete published generation, its cutoff and
the affected report references. Drain only after checking spare capacity. If
none is eligible, report coverage loss and withhold affected outputs. Restore
with routing disabled, revalidate binding identity and current revocations,
and compare replay checksums against an independent rebuild. Apply a reviewed
routing revision only after rechecking eligibility. Fail back after the
preferred source proves the same finalized checkpoint and catches up. Record
audit references and the observed recovery time and data loss.
