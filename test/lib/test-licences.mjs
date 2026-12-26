// Licences for invented sources, in this process only (#114, #195).
//
// The Worker checks every published figure against the bundled register, where
// each real provider is under review. A suite that wants to see a figure names
// the invented sources it stored; nothing in the Worker can switch the check off.
import REGISTER from "../../docs/data-contracts/source-licences.json" with { type: "json" };

/** Add an active licence for each source that has none yet; `x` changes the row. Returns a function that removes them again. */
export function licenceForTest(sources, x = {}) {
  const rows = [].concat(sources).filter((source) => {
    const row = REGISTER.licences.find((l) => l.source === source);
    if (row && !row.licence_id.startsWith("lic-test-")) throw new Error(`${source} is a real source`);
    return !row;
  }).map((source) => ({ licence_id: `lic-test-${source}`, source, owner: "test", state: "active", redistribution: "api",
      attribution: null, upstreams: [source], effective: "2020-01-01", expires: null, decision_ref: "test-decision", ...x }));
  REGISTER.licences.push(...rows);
  return () => { for (const r of rows) REGISTER.licences.splice(REGISTER.licences.indexOf(r), 1); };
}
