## Unreleased — #713 design prototype: the protocol research boards stop reading as certain when their inputs are not (#730, #713)

- `P15Phone`, `P15Desk` and `P15Contract` publish no protocol safety score while
  a reserve in scope is unpriced or frozen, or depends on an unknown
  implementation, and say which reserve and why. The fixture's sUSD-E has no
  price, so no state shows a score.
- An unknown sSTK-A implementation now reaches the lending reserve, DX-1, P-01
  and P-02. The P-01 health factor is withheld and the affected positions are
  listed.
- After a failed read, versions, audit coverage and open conditions read as not
  confirmed. Once stale, they are dated 12:00:00 UTC, the oracle reading is
  withheld and the contract page has its own Check again.
- Links to contract detail keep the contract and the state, and Back returns to
  the same tab. On the prototype pages, browser Back does too: `dc-lite.js`
  keeps a board's state in the address when the board defines `pageQuery()`.
- Withdrawal liquidity is listed per reserve and no longer summed.
- The phone has its own contract detail: version intervals, dependencies, oracle
  configuration, audits and affected positions.
- The phone has the cross-protocol audit directory and the comparison, so
  coverage entry U021 stays designed on both viewports (199 of 203).
- When oracles differ, supply, debt and utilization are shown as a range, so
  neither price is picked.
- Each protocol opens with what changed, who it reaches and what is not known.
- An audit with the same version label as the live code reads as "code match not
  verified". Each audit and version opens a provenance record, and an audit
  without a recorded scope reads as unknown.
- New states: Loading, Offline, Access denied and Audits unavailable. Access
  denied shows the same message whether or not positions exist.
- Boundary blocks carry UTC dates, and incidents no longer predate the contracts
  they concern.
- The phone board scrolls with the page. Changing state returns to its top, and
  Retry moves focus to the result.
- New browser suite `test/prototype-713-p15.cjs`.
- P-01's collateral is the same token on every board: 10.3713 sSTK-A at
  USD 1,205.25, issued by LS-1 and priced from RF-1. The prompt 14, 16 and 18
  boards and pass 5 used other tokens. Dollar values and health factors are
  unchanged. The STK-1 market on the prompt 16 boards is now DX-7, because DX-1
  is the sSTK-A / sUSD-A pool.
- P-02 is the same position on every board: 0.8500 sSTK-A of collateral
  (USD 1,024.46) and 600 sUSD-E of debt, which has no price. The prompt 16 and
  18 boards had it holding sUSD-A. Its collateral now counts in Book North's
  known gross, USD 17,024.46, so shares and limits moved. Its health factor
  stays unavailable.
- The coin that loses its peg on the prompt 16 boards is now sUSD-G. It was
  sUSD-A, which the prompt 13 and 15 boards price at USD 1.0002. The DX-1 pool
  still pays out in sUSD-A, so prompt 16 leaves it out as research only, not as
  under peg.
- Each past incident names its contract and the version live that month. The
  configurator lists blocks 21,000,000 to 23,099,999 as not read, and every
  version history says where its reading starts.
- A DX-1 withdrawal is described as a pro rata share of both tokens with no
  price impact; converting to one token does have price impact. LS-1 reads as
  outside coverage in the comparison, and P-03 as outside GP-118.
- Wide tables on the prompt 15 desktop boards are named scroll areas, and are tab
  stops only while they have something to scroll. The same holds for the main
  area of every #713 prototype page, and scroll areas on all of them now show a
  2 px focus outline.
- The desktop notes give the keyboard order, focus targets, what was tested and
  what the phone leaves out.
- The buttons that show or shorten an address or value now report themselves as
  expanded or collapsed on eight more boards (prompts 13, 14, 23 and K4 among
  them), as the handoff board documents. They used to say "pressed" while their
  label also changed.
- No other button on the #713 boards says "pressed" while its name changes. The
  report preview button is a plain action button, the shock switches on the
  prompt 16 desktop keep one name, the discovery board's public view button
  reports expanded or collapsed, and two state chips in the settings board now
  read "Offline" and "Client viewer".
