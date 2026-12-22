# Connect my own agent · #869 and #833

The desktop reference integrates with the revised read contract from #867 and the Connections consent design from #868. This draft is based on Connections commit `fd7e43c7`. The reference verifies protected-resource discovery, a scoped OAuth handoff, one approved portfolio read sequence and revocation using synthetic data. The client sends HTTPS requests to the approved Worker only. It opens no inbound port and runs no model. [#867 contract](../../../../api/v2/mcp.md) · [#868 Connections evidence](../README.md)

## Client and OAuth profile

| Client | Transport, model and OAuth | Observed qualification |
|---|---|---|
| DeFi Scoring desktop reference v2 | Outbound Streamable HTTP over HTTPS, JSON responses, MCP 2025-06-18. The transport uses no model. Resource discovery validates the Worker and the configured authorization server. A native OAuth provider can use the scoped token callback. The fixture uses authorization code with PKCE and no local listener. | Fixture verified 22 Dec 2026. The MCP client issues a single renewal on an invalid token and stops immediately after revocation. |
| LM Studio | Proposed native remote MCP transport with a user-managed model on the device. Requires a build with compatible HTTPS MCP, negotiated protocol and native OAuth support. The [example configuration](lm-studio.mcp.example.json) contains a reserved placeholder endpoint and no credentials. | Client version, OAuth, local execution and eligibility unverified. The template is a reference for a future approved Worker and supported client build. |
| Claude desktop | Hosted assistant accessible through a desktop interface. It uses remote inference. | Covered as a simulated hosted connector under #868. [Host qualification](../README.md) |

The adapter for an OAuth-capable desktop app is [mcp-desktop-integration.mjs](../../../../../scripts/mcp-desktop-integration.mjs). Configure the approved HTTPS MCP endpoint, the approved OAuth authorization server and the three scopes `portfolio:read`, `flows:read` and `models:compare`. Call `discoverDesktopResource`, then `openDesktopSession` with the app's OAuth callback to obtain and renew a token for that resource. The provider receives the resource, authorization server, scopes and renewal flag. This reference sends the grant only in the request authorization header. No wallet key, pasted bearer value, background computer access, platform-hosted bridge or cloud fallback is needed. The existing Worker hosts no live MCP endpoint for this fixture. [Protocol client](../../../../../scripts/mcp-test-client.mjs)

The protocol client accepts only DeFi Scoring's known read-only tools. It negotiates the recorded revision without downgrading. The compatibility check stops on unapproved books, lost connectivity, stale evidence or any unanswered tool call. DeFi Scoring cannot attest to how a native application logs, stores or uses data after receiving it.

## #833 browser evidence

Entry is the **Connect my own agent** link in `/connections/`. The working fixture route is `/connections/own-agent/`. The **Connections** link returns to `/connections/`. The Node preview listener is a loopback-only test harness. The desktop client opens no listener.

| Coverage | Role and entitlement | Expected and observed | Frame |
|---|---|---|---|
| U089 · desktop setup | Synthetic Pro owner | The reference fixture is marked verified. LM Studio remains explicitly unverified. The setup distinguishes a device-local model from the remote model behind Claude desktop. | [390 × 844 phone](evidence/phone-setup-390.png) · [320 × 568 reflow](evidence/phone-reflow-320.png) |
| U090 · consent and keyboard | Synthetic Pro owner with Book North | Focus enters approval, visible keyboard focus remains, and Tab reaches cancellation. Cancellation restores focus and issues no grant. Consent names recipient, book, revision, expiry and exact fields. | [1440 × 900 desktop consent](evidence/desktop-consent-1440.png) |
| U091 · reads and revocation | Synthetic Pro owner on `pr-north-2` | Listed only North. Read subtotal USD 18,000.00 and five flow rows. Under the −15% ETHX test W1 moved from 1.2500 to 1.0625 and W2 from 0.8000 to 0.6800. The sequence used six data units and zero DeFi Scoring hosted tokens. A denied or revoked read disclosed zero fields. | [Active grant](evidence/desktop-read-1440.png) · [Results and history](evidence/desktop-result-1440.png) |
| U091 · recovery after interruption | Connected synthetic owner | Network loss clears previous numeric output and offers a retry after connection restoration. The separate downloaded packet verifies locally and reproduces USD 18,000.00. No other service is contacted. | [Network loss](evidence/desktop-network-loss-1440.png) |
| U092 · restricted disclosure | Synthetic strict organization with file export independently allowed or denied | Strict mode removes external consent. The file action remains available only under its separate entitlement. | [Strict with files denied](evidence/desktop-strict-1440.png) |

The browser checks used Chromium at widths 320, 360, 375, 390, 430, 768 and 1440 with reduced motion. The 320px view reflowed at 200% text size. Automated axe WCAG A/AA scans found zero violations in the tested phone and desktop states. Real phones, assistive-technology sessions, production OAuth, installed LM Studio, local inference and reviewer sign-off remain unrun. This fixture does not clear the #833 release gate. [Machine-readable results](evidence/results.json) · [#833](https://github.com/DeFiScoring/website/issues/833)

The offline button produces the #870 packet only after separate export confirmation. It excludes identities, wallet addresses and authentication material. The file is historical, has a checksum, and cannot be recalled. Use the existing command-line reader for disconnected analysis. [Offline reader](../../../../../scripts/offline-reader.mjs)

## Run the fixture

```sh
node scripts/validation/connections-preview.mjs
DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs test/mcp-desktop-client.mjs
CHROMIUM_PATH=/usr/bin/chromium DEFI_NET_GUARD=enforce node --import ./test/lib/net-guard.mjs scripts/validation/desktop-agent-browser.mjs --write
node scripts/offline-reader.mjs path/to/north-pr-north-2.json
```

Use Node 22. The preview prints the Connections address. The editable frame uses [HTML](index.html), [shared styles](../connections.css) and the [desktop fixture UI](agent.js).
