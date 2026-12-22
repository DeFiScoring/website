// A synthetic desktop profile on the same OAuth and MCP fixture as Connections.
import { buildPacket } from "../../../worker/lib/offline-packet.js";
import { checkDesktopPortfolio } from "../../../scripts/mcp-desktop-integration.mjs";
import { POSITIONS, VALUATION, PERIODS } from "./book.mjs";
import { hostConnections } from "./host-connections.mjs";
import { mcpEnv } from "./mcp-env.mjs";

const CLIENT = "reference_client";
const BOOK = "book_north";

export function desktopAgent({ scenario = "owner", env = mcpEnv() } = {}) {
  let online = true;
  if (scenario === "evidence_missing") env.pstore.sharedSources.delete("src_price_fixture");
  const connections = hostConnections({ platform: "desktop", scenario, env,
    hosts: { [CLIENT]: { id: "host_reference_client", name: "Desktop reference client", external: true } },
    transport: (r) => online ? env.server.fetch(r) : Promise.reject(new TypeError("fixture network unavailable")),
    ...(scenario === "unsupported" ? { protocolVersion: "2099-01-01" } : {}),
  });
  const book = env.pstore.books.get(BOOK);
  const rev = book.revisions.at(-1);
  // This entitlement is intentionally independent of the external grant.
  const exportPolicy = { export: scenario === "strict_no_export" ? "denied" : "allowed", addresses: "denied" };

  return {
    setup: () => connections.card(CLIENT, "portfolio"), begin: () => connections.begin(CLIENT, "portfolio"),
    approve: () => connections.approve(CLIENT), cancel: () => connections.cancel(CLIENT),
    inspect: () => connections.inspect(CLIENT), revoke: () => connections.disconnect(CLIENT),
    deny: () => connections.denyBook(CLIENT), history: () => connections.receipts(CLIENT),
    setOnline: (value) => { online = value; },
    read: () => checkDesktopPortfolio({ call: (tool, args) => connections.read(CLIENT, tool, args), book: BOOK, baseline: "base", scenario: "ethx_-15" }),
    fileScope: { alias: book.mcp_alias, revision: rev.revision, cutoff: rev.cutoff, allowed: exportPolicy.export === "allowed" },
    exportFile: () => buildPacket({ book: { alias: book.mcp_alias }, rev, positions: POSITIONS, valuation: VALUATION,
      returnPeriods: PERIODS, latest_revision: book.revisions.at(-1).revision, now: env.clock }, exportPolicy),
  };
}
