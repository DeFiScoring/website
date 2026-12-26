# Issue #713 · check-to-screen coverage map

Generated from `pass3/Coverage3.dc.html` (the 203 checklist entries U001–U203) and the built
prototype pages under `prototype/713/`. Every frame link in Coverage3 was resolved to a board, and
every board was rendered in each declared state (228 renders, 0 script errors, 0 horizontal overflow).
Nothing here was tested with people or devices: **all 203 checks are still `Untested`.**

Route column: a path is a page that exists on the site today; *area* means the check belongs to a
product area that has no route yet, so only the prototype board exists.

## Totals

| Coverage3 status | Checks |
|---|---|
| Designed · phone and desktop | 133 |
| Partial | 33 |
| Designed · desktop only | 19 |
| Designed · phone only | 17 |
| Gap | 1 |

| Role | Checks |
|---|---|
| Analyst | 38 |
| Member | 35 |
| Advisor | 21 |
| Visitor | 17 |
| Manager | 17 |
| Buyer | 12 |
| Operator | 10 |
| Publisher | 9 |
| Reviewer | 8 |
| Partner | 8 |
| Scoped staff | 7 |
| Integrator | 6 |
| Researcher | 6 |
| Borrower | 5 |
| Designer | 4 |

33 checks sit on an existing route (U001–U033); 170 belong to areas with no route yet.

## Checks with no corresponding screen or state

No screen at all:

- **U068** Template gallery (Advisor, Reports): Gap

No phone frame (21 checks; these have no screen at 320–430 px, so the mobile half of the check cannot be run):

U023 Upgrade Plan · U037 Supported network catalog · U065 Assignment queue · U079 Downgrade impact · U080 Limits and overages · U081 API explorer · U082 Sandbox key · U083 Scope editor · U084 Response and status codes · U085 Methodology links · U138 Disposition · U139 Request changes · U140 Approval · U141 Historical replay · U143 Export history · U162 Batch jobs · U163 API revision history · U166 Subscription history · U168 Stale embed · U177 Source policy · U183 Recovery rehearsal

No desktop frame (32 checks):

U005 Alerts · U006 Watched Wallets · U020 Audit & Export Toolkit · U034 Risk landing · U036 Address lookup · U038 Onboarding · U044 Watchlist sorting · U045 Change attribution · U050 Zero-debt result · U051 Rules and thresholds · U052 Delivery preferences · U053 Inbox · U054 Incident history · U055 Retraction · U056 Acknowledgment and escalation · U057 Scale definitions · U058 Version and factor comparison · U060 Corrections timeline · U069 Section editor · U070 Privacy redaction · U071 Frozen as-of preview · U072 PDF print · U073 CSV and JSON · U074 Exceptions-only packet · U075 Archive consent · U076 Failed job and retry · U087 ChatGPT setup · U088 Claude setup · U089 Generic client setup · U090 Grant preview · U091 Revoke and history · U092 Internal only toggle

Designed in part (33 checks): the frame exists but Coverage3's note names a missing state.

U006 Watched Wallets · U007 Risk Profiler · U008 AI Risk Advisor · U012 AI RWA Advisor · U022 Wallets, Billing & API · U023 Upgrade Plan · U032 Health · U038 Onboarding · U044 Watchlist sorting · U045 Change attribution · U049 Before and after comparison · U052 Delivery preferences · U056 Acknowledgment and escalation · U057 Scale definitions · U058 Version and factor comparison · U063 Mandate and consent · U070 Privacy redaction · U072 PDF print · U075 Archive consent · U076 Failed job and retry · U078 Feature entitlement · U083 Scope editor · U087 ChatGPT setup · U088 Claude setup · U089 Generic client setup · U093 Keyboard and zoom run · U094 Physical-device test · U095 Accessibility audit · U101 Saved research · U126 Issuer review · U131 Manual entry · U132 CSV mapping · U133 Import errors and undo

## Screens with no linked acceptance check

| Board | What it is |
|---|---|
| pass1/Coverage | traceability table |
| pass2/Coverage2 | traceability table |
| pass2/Tablet | **product screen**: overview at 768 px. No check names it; add one or fold it into U042–U047. |
| pass3/Coverage3 | traceability table |
| pass3/Main | pass-3 hub |

Only `pass2/Tablet` is a product screen; the others are hubs and traceability tables.

## Board → checks and declared states

| Board | Checks | States that can be opened with `?prop=value` |
|---|---|---|
| pass1/Alerts | U005 U051 U052 U053 U054 U055 U056 | default only |
| pass1/Coverage | — | default only |
| pass1/DeskOverview | U002 U035 U040 U042 U043 U046 U047 U049 U059 U061 | default only |
| pass1/Evidence | U045 U055 U058 U059 U060 U061 | status=finalized, status=stale, status=unavailable, status=corrected, status=unsupported |
| pass1/Home320 | U034 | default only |
| pass1/HomeB | U034 | default only |
| pass1/Main | U006 U034 U035 U036 | default only |
| pass1/More | U038 | default only |
| pass1/Overview | U002 U006 U042 U043 U044 U045 | summary=exposure-first |
| pass1/PhoneNav | U040 | active=positions, active=alerts, active=reports, active=more |
| pass1/Report | U020 U069 U070 U071 U072 U073 U074 U075 U076 | state=routed, state=failed-render, state=expired-link, state=approved, state=correction |
| pass1/Stress | U046 U047 U049 U050 | default only |
| pass1/System | U057 | default only |
| pass2/AdvisorDesk | U062 U063 U064 U065 U066 U067 | role=analyst, role=viewer |
| pass2/Connections | U087 U088 U089 U090 U092 | default only |
| pass2/ConnectionsChat | U091 | default only |
| pass2/Coverage2 | — | default only |
| pass2/DevDesk | U081 U082 U083 U084 U085 | default only |
| pass2/Embed | U085 U086 | default only |
| pass2/Main | U062 U063 U064 U066 U067 | role=analyst, role=viewer |
| pass2/PlansDesk | U023 U077 U078 U079 U080 | default only |
| pass2/PlansPhone | U077 U078 | default only |
| pass2/Tablet | — | default only |
| pass3/A23Desk | U007 U008 U170 U171 U172 U173 U174 U175 | question=q2, question=q3, question=q4, question=q5, question=q6, question=q7, processing=external |
| pass3/A23Phone | U007 U008 U170 U171 U172 U173 U174 U175 | scenario=loading, scenario=answer, scenario=excluded, scenario=down, scenario=offline, scenario=conflict, scenario=stale, scenario=advice, scenario=withdrawn |
| pass3/B21Desk | U154 U155 U156 U157 U158 U159 U160 U161 | role=analyst |
| pass3/B21Phone | U154 U155 U156 U157 U158 U159 U160 U161 | scenario=pay, scenario=susp, scenario=rec, scenario=renew, scenario=cancel, scenario=none, scenario=err, scenario=stale, scenario=denied |
| pass3/C16Depeg | U120 U121 U122 U123 U124 | scenario=stale, scenario=recovered, scenario=failed, scenario=empty, scenario=unsupported |
| pass3/C16Desk | U117 U118 U119 U121 U123 | scenario=stale, scenario=recovered, scenario=oracle, scenario=depth, scenario=unsupported, scenario=denied, scenario=empty |
| pass3/C16Phone | U117 U118 U119 U120 U121 U122 U123 U124 | scenario=stale, scenario=recovered, scenario=oracle, scenario=depth, scenario=unsupported, scenario=denied, scenario=empty |
| pass3/Coverage3 | — | default only |
| pass3/F18Desk | U004 U013 U048 U134 U135 U136 U137 | default only |
| pass3/F18Import | U131 U132 U133 U137 | default only |
| pass3/F18Phone | U004 U013 U048 U131 U132 U133 U134 U135 U136 U137 | default only |
| pass3/G22Desk | U161 U162 U163 U164 U165 U166 U167 U169 | default only |
| pass3/G22Embed | U168 U169 | default only |
| pass3/G22Phone | U164 U165 U167 U169 | scenario=rotating, scenario=revoked, scenario=hard, scenario=failed, scenario=nokeys, scenario=error, scenario=stale, scenario=noaccess |
| pass3/I20Desk | U022 U024 U025 U039 U146 U147 U148 U149 U150 U151 U152 U153 | role=member, role=viewer |
| pass3/I20Settings | U022 U025 U148 U149 U151 U152 U153 | scenario=loading, scenario=error, scenario=offline, scenario=fx, scenario=seats, scenario=invite-expired, scenario=invite-seats, scenario=consent, scenario=export, scenario=delete, scenario=viewer |
| pass3/I20Phone | U024 U039 U146 U147 U150 | default only |
| pass3/M25Admin | U027 U028 U029 U030 U031 U033 U193 U194 U202 | default only |
| pass3/M25Phone | U027 U028 U029 U030 U031 U033 U186 U190 U192 U193 U194 U202 | default only |
| pass3/M25Registry | U186 U187 U188 U189 U190 U191 | default only |
| pass3/M25Review | U186 U187 U188 U189 U190 U191 | scenario=self, scenario=blocked, scenario=backtests, scenario=cohorts, scenario=exceptions, scenario=rollback, scenario=rollback-self, scenario=empty, scenario=loading, scenario=stale, scenario=offline, scenario=error, scenario=denied, role=pub1, role=pub2, role=research, role=auditor |
| pass3/M25Usage | U192 | role=research, role=auditor, role=support, role=publisher |
| pass3/Main | — | default only |
| pass3/O24Desk | U032 U176 U177 U178 U179 U180 U181 U182 U183 U184 U185 | clock=normal, clock=stalled, clock=restored, role=auditor, role=none |
| pass3/O24Incident | U179 U182 U183 U185 | mode=rehearsal, role=reviewer, role=auditor, role=none, progress=opened, progress=start, progress=staged, progress=closed, progress=restored |
| pass3/O24Phone | U032 U176 U178 U179 U180 U181 U182 U184 U185 | scenario=gap, scenario=clear, scenario=offline, scenario=denied, scenario=recovered |
| pass3/P15Contract | U021 U112 U113 U114 U116 | scenario=frozen, scenario=proxy, scenario=oracle, scenario=failed, scenario=audfail, scenario=stale, scenario=offline, scenario=loading, scenario=denied |
| pass3/P15Desk | U021 U109 U110 U111 U113 U114 U115 U116 | scenario=frozen, scenario=oracle, scenario=conflict, scenario=notapproved, scenario=proxy, scenario=failed, scenario=audfail, scenario=stale, scenario=offline, scenario=loading, scenario=denied, scenario=noinc |
| pass3/P15Phone | U021 U109 U110 U111 U112 U113 U114 U115 U116 | view=aud, view=cmp, scenario=frozen, scenario=oracle, scenario=conflict, scenario=notapproved, scenario=proxy, scenario=failed, scenario=audfail, scenario=stale, scenario=offline, scenario=loading, scenario=denied, scenario=noinc |
| pass3/Q12Defects | U093 U094 U095 | default only |
| pass3/Q12Handoff | U093 U094 U095 U096 | default only |
| pass3/Q12Oracle430 | U093 U094 U095 U096 | step=retracted, step=oracle, step=stale, step=offline, step=recovered |
| pass3/Q12Pricing320 | U093 U094 | scenario=before, scenario=unavailable, scenario=stale, scenario=recovered |
| pass3/Q12Report390 | U093 U094 U095 U096 | scenario=before, scenario=render-failed, scenario=feed-failed, scenario=stale, scenario=denied, scenario=recovered |
| pass3/R13Desk | U001 U097 U098 U099 U100 U101 U102 | scenario=empty, scenario=failed, scenario=stale, scenario=flag, scenario=denied, scenario=delisted, scenario=mixed, scenario=loading, scenario=partial, scenario=offline |
| pass3/R13Phone | U001 U097 U098 U099 U100 U101 U102 | scenario=empty, scenario=failed, scenario=stale, scenario=flag, scenario=denied, scenario=delisted, scenario=compare, scenario=loading, scenario=partial, scenario=offline |
| pass3/S17Dossier | U011 U012 U013 U014 U015 U016 U017 U018 U019 U125 U126 U127 U130 | default only |
| pass3/S17Nft | U128 U129 | default only |
| pass3/S17Phone | U011 U012 U013 U014 U015 U016 U017 U018 U019 U125 U126 U127 U128 U129 U130 | default only |
| pass3/T26Help | U026 U197 U198 U199 U200 U201 U202 | default only |
| pass3/T26Methods | U197 | scenario=index, scenario=card, scenario=legacy, scenario=draft, scenario=retired, scenario=notscored, scenario=missing, scenario=loading, scenario=offline, scenario=error |
| pass3/T26Phone | U026 U195 U196 U197 U198 U199 U200 U201 U202 U203 | scenario=offline, scenario=nf, scenario=forbidden, scenario=quota, scenario=degraded, scenario=ok, scenario=report, scenario=pol |
| pass3/T26Status | U037 U195 U196 U197 U202 U203 | default only |
| pass3/V19Desk | U138 U139 U140 U145 U150 | role=preparer, role=viewer |
| pass3/V19Library | U141 U142 U143 U144 U145 | default only |
| pass3/V19Phone | U142 U144 U145 | scenario=expiring, scenario=expired, scenario=revoked, scenario=superseded, scenario=offline, scenario=print |
| pass3/W14Desk | U003 U009 U010 U041 U103 U104 U105 U106 U107 U108 | scenario=missing, scenario=partial, scenario=stale, scenario=recovered, scenario=empty, scenario=failed, scenario=base, scenario=denied |
| pass3/W14Phone | U003 U009 U010 U041 U103 U104 U105 U106 U107 U108 | scenario=missing, scenario=partial, scenario=stale, scenario=recovered, scenario=empty, scenario=failed, scenario=base, scenario=denied |

## All 203 checks

| ID | Role | Route or area | Check | Phone | Desktop | Status |
|---|---|---|---|---|---|---|
| U001 | Analyst | `/research/` | Asset index | [R13Phone](../../../prototype/713/pass3/R13Phone.html) | [R13Desk](../../../prototype/713/pass3/R13Desk.html) | phone and desktop |
| U002 | Member | `/dashboard/` | Dashboard | [Overview](../../../prototype/713/pass1/Overview.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U003 | Member | `/dashboard/score/` | My Score | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U004 | Member | `/dashboard/portfolio/` | Portfolio Heatmap | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Desk](../../../prototype/713/pass3/F18Desk.html) | phone and desktop |
| U005 | Member | `/dashboard/alerts/` | Alerts | [Alerts](../../../prototype/713/pass1/Alerts.html) | — | phone only |
| U006 | Member | `/dashboard/watchlist/` | Watched Wallets | [Main](../../../prototype/713/pass1/Main.html), [Overview](../../../prototype/713/pass1/Overview.html) | — | Partial |
| U007 | Member | `/dashboard/risk-profiler/` | Risk Profiler | [A23Phone](../../../prototype/713/pass3/A23Phone.html) | [A23Desk](../../../prototype/713/pass3/A23Desk.html) | Partial |
| U008 | Member | `/dashboard/risk-chatbot/` | AI Risk Advisor | [A23Phone](../../../prototype/713/pass3/A23Phone.html) | [A23Desk](../../../prototype/713/pass3/A23Desk.html) | Partial |
| U009 | Member | `/dashboard/scanner/` | Wallet Scanner | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U010 | Member | `/dashboard/approvals/` | Token Approvals | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U011 | Analyst | `/dashboard/rwa-asset-score/` | RWA Asset Risk Score | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U012 | Analyst | `/dashboard/rwa-chatbot/` | AI RWA Advisor | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | Partial |
| U013 | Analyst | `/dashboard/portfolio-rwa-exposure/` | Portfolio RWA Exposure | [S17Phone](../../../prototype/713/pass3/S17Phone.html), [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html), [F18Desk](../../../prototype/713/pass3/F18Desk.html) | phone and desktop |
| U014 | Analyst | `/dashboard/issuer-due-diligence/` | Issuer Due Diligence | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U015 | Analyst | `/dashboard/custody-por/` | Custody & PoR | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U016 | Analyst | `/dashboard/legal-compliance/` | Legal & Regulatory | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U017 | Analyst | `/dashboard/liquidity-redemption/` | Liquidity & Redemption | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U018 | Analyst | `/dashboard/oracle-integrity/` | Oracle & Data Integrity | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U019 | Analyst | `/dashboard/yield-risk-adjusted/` | Yield & Risk-Adjusted | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U020 | Member | `/dashboard/audit-toolkit/` | Audit & Export Toolkit | [Report](../../../prototype/713/pass1/Report.html) | — | phone only |
| U021 | Analyst | `/dashboard/audits/` | Audit Directory | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Desk](../../../prototype/713/pass3/P15Desk.html), [P15Contract](../../../prototype/713/pass3/P15Contract.html) | phone and desktop |
| U022 | Member | `/dashboard/settings/` | Wallets, Billing & API | [I20Settings](../../../prototype/713/pass3/I20Settings.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | Partial |
| U023 | Member | `/pricing/` | Upgrade Plan | — | [PlansDesk](../../../prototype/713/pass2/PlansDesk.html) | Partial |
| U024 | Member | `/account/` | Account | [I20Phone](../../../prototype/713/pass3/I20Phone.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U025 | Member | `/account/privacy/` | Privacy Preferences | [I20Settings](../../../prototype/713/pass3/I20Settings.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U026 | Member | `/dashboard/report-issue/` | Report an Issue | [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Help](../../../prototype/713/pass3/T26Help.html) | phone and desktop |
| U027 | Scoped staff | `/admin/` | Users | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Admin](../../../prototype/713/pass3/M25Admin.html) | phone and desktop |
| U028 | Scoped staff | `/admin/` | Subscriptions | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Admin](../../../prototype/713/pass3/M25Admin.html) | phone and desktop |
| U029 | Scoped staff | `/admin/` | Alerts | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Admin](../../../prototype/713/pass3/M25Admin.html) | phone and desktop |
| U030 | Scoped staff | `/admin/` | Chatbot leads | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Admin](../../../prototype/713/pass3/M25Admin.html) | phone and desktop |
| U031 | Scoped staff | `/admin/` | Retention | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Admin](../../../prototype/713/pass3/M25Admin.html) | phone and desktop |
| U032 | Scoped staff | `/admin/` | Health | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Desk](../../../prototype/713/pass3/O24Desk.html) | Partial |
| U033 | Scoped staff | `/admin/` | Audit log | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Admin](../../../prototype/713/pass3/M25Admin.html) | phone and desktop |
| U034 | Visitor | *area:* Home and coverage | Risk landing | [Main](../../../prototype/713/pass1/Main.html), [HomeB](../../../prototype/713/pass1/HomeB.html), [Home320](../../../prototype/713/pass1/Home320.html) | — | phone only |
| U035 | Visitor | *area:* Home and coverage | Sample book | [Main](../../../prototype/713/pass1/Main.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U036 | Visitor | *area:* Home and coverage | Address lookup | [Main](../../../prototype/713/pass1/Main.html) | — | phone only |
| U037 | Visitor | *area:* Home and coverage | Supported network catalog | — | [T26Status](../../../prototype/713/pass3/T26Status.html) | desktop only |
| U038 | Visitor | *area:* App shell | Onboarding | [More](../../../prototype/713/pass1/More.html) | — | Partial |
| U039 | Visitor | *area:* App shell | Sign-in options | [I20Phone](../../../prototype/713/pass3/I20Phone.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U040 | Visitor | *area:* App shell | Responsive navigation and deep links | [PhoneNav](../../../prototype/713/pass1/PhoneNav.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U041 | Visitor | *area:* App shell | Wallet linking and duplicate handling | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U042 | Manager | *area:* Overview | Exposure summary | [Overview](../../../prototype/713/pass1/Overview.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U043 | Manager | *area:* Overview | Risk and data gap queues | [Overview](../../../prototype/713/pass1/Overview.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U044 | Manager | *area:* Overview | Watchlist sorting | [Overview](../../../prototype/713/pass1/Overview.html) | — | Partial |
| U045 | Manager | *area:* Overview | Change attribution | [Overview](../../../prototype/713/pass1/Overview.html), [Evidence](../../../prototype/713/pass1/Evidence.html) | — | Partial |
| U046 | Borrower | *area:* Position | Loan and collateral detail | [Stress](../../../prototype/713/pass1/Stress.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U047 | Borrower | *area:* Position | HF and LTV | [Stress](../../../prototype/713/pass1/Stress.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U048 | Borrower | *area:* Position | Multi-asset shock editor | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Desk](../../../prototype/713/pass3/F18Desk.html) | phone and desktop |
| U049 | Borrower | *area:* Position | Before and after comparison | [Stress](../../../prototype/713/pass1/Stress.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | Partial |
| U050 | Borrower | *area:* Position | Zero-debt result | [Stress](../../../prototype/713/pass1/Stress.html) | — | phone only |
| U051 | Manager | *area:* Alerts | Rules and thresholds | [Alerts](../../../prototype/713/pass1/Alerts.html) | — | phone only |
| U052 | Manager | *area:* Alerts | Delivery preferences | [Alerts](../../../prototype/713/pass1/Alerts.html) | — | Partial |
| U053 | Manager | *area:* Alerts | Inbox | [Alerts](../../../prototype/713/pass1/Alerts.html) | — | phone only |
| U054 | Manager | *area:* Alerts | Incident history | [Alerts](../../../prototype/713/pass1/Alerts.html) | — | phone only |
| U055 | Manager | *area:* Alerts | Retraction | [Alerts](../../../prototype/713/pass1/Alerts.html), [Evidence](../../../prototype/713/pass1/Evidence.html) | — | phone only |
| U056 | Manager | *area:* Alerts | Acknowledgment and escalation | [Alerts](../../../prototype/713/pass1/Alerts.html) | — | Partial |
| U057 | Analyst | *area:* Evidence | Scale definitions | [System](../../../prototype/713/pass1/System.html) | — | Partial |
| U058 | Analyst | *area:* Evidence | Version and factor comparison | [Evidence](../../../prototype/713/pass1/Evidence.html) | — | Partial |
| U059 | Analyst | *area:* Evidence | Evidence drawer | [Evidence](../../../prototype/713/pass1/Evidence.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U060 | Analyst | *area:* Evidence | Corrections timeline | [Evidence](../../../prototype/713/pass1/Evidence.html) | — | phone only |
| U061 | Analyst | *area:* Evidence | Confidence and missing input | [Evidence](../../../prototype/713/pass1/Evidence.html) | [DeskOverview](../../../prototype/713/pass1/DeskOverview.html) | phone and desktop |
| U062 | Advisor | *area:* Client workspace | Client books | [Main](../../../prototype/713/pass2/Main.html) | [AdvisorDesk](../../../prototype/713/pass2/AdvisorDesk.html) | phone and desktop |
| U063 | Advisor | *area:* Client workspace | Mandate and consent | [Main](../../../prototype/713/pass2/Main.html) | [AdvisorDesk](../../../prototype/713/pass2/AdvisorDesk.html) | Partial |
| U064 | Advisor | *area:* Client workspace | Client switch | [Main](../../../prototype/713/pass2/Main.html) | [AdvisorDesk](../../../prototype/713/pass2/AdvisorDesk.html) | phone and desktop |
| U065 | Advisor | *area:* Client workspace | Assignment queue | — | [AdvisorDesk](../../../prototype/713/pass2/AdvisorDesk.html) | desktop only |
| U066 | Advisor | *area:* Client workspace | Reviewer inbox | [Main](../../../prototype/713/pass2/Main.html) | [AdvisorDesk](../../../prototype/713/pass2/AdvisorDesk.html) | phone and desktop |
| U067 | Advisor | *area:* Client workspace | Viewer access | [Main](../../../prototype/713/pass2/Main.html) | [AdvisorDesk](../../../prototype/713/pass2/AdvisorDesk.html) | phone and desktop |
| U068 | Advisor | *area:* Reports | Template gallery | — | — | Gap |
| U069 | Advisor | *area:* Reports | Section editor | [Report](../../../prototype/713/pass1/Report.html) | — | phone only |
| U070 | Advisor | *area:* Reports | Privacy redaction | [Report](../../../prototype/713/pass1/Report.html) | — | Partial |
| U071 | Advisor | *area:* Reports | Frozen as-of preview | [Report](../../../prototype/713/pass1/Report.html) | — | phone only |
| U072 | Advisor | *area:* Reports | PDF print | [Report](../../../prototype/713/pass1/Report.html) | — | Partial |
| U073 | Advisor | *area:* Reports | CSV and JSON | [Report](../../../prototype/713/pass1/Report.html) | — | phone only |
| U074 | Advisor | *area:* Reports | Exceptions-only packet | [Report](../../../prototype/713/pass1/Report.html) | — | phone only |
| U075 | Advisor | *area:* Reports | Archive consent | [Report](../../../prototype/713/pass1/Report.html) | — | Partial |
| U076 | Advisor | *area:* Reports | Failed job and retry | [Report](../../../prototype/713/pass1/Report.html) | — | Partial |
| U077 | Buyer | *area:* Plans | Compare two plans | [PlansPhone](../../../prototype/713/pass2/PlansPhone.html) | [PlansDesk](../../../prototype/713/pass2/PlansDesk.html) | phone and desktop |
| U078 | Buyer | *area:* Plans | Feature entitlement | [PlansPhone](../../../prototype/713/pass2/PlansPhone.html) | [PlansDesk](../../../prototype/713/pass2/PlansDesk.html) | Partial |
| U079 | Buyer | *area:* Plans | Downgrade impact | — | [PlansDesk](../../../prototype/713/pass2/PlansDesk.html) | desktop only |
| U080 | Buyer | *area:* Plans | Limits and overages | — | [PlansDesk](../../../prototype/713/pass2/PlansDesk.html) | desktop only |
| U081 | Integrator | *area:* Developer | API explorer | — | [DevDesk](../../../prototype/713/pass2/DevDesk.html) | desktop only |
| U082 | Integrator | *area:* Developer | Sandbox key | — | [DevDesk](../../../prototype/713/pass2/DevDesk.html) | desktop only |
| U083 | Integrator | *area:* Developer | Scope editor | — | [DevDesk](../../../prototype/713/pass2/DevDesk.html) | Partial |
| U084 | Integrator | *area:* Developer | Response and status codes | — | [DevDesk](../../../prototype/713/pass2/DevDesk.html) | desktop only |
| U085 | Integrator | *area:* Developer | Methodology links | — | [DevDesk](../../../prototype/713/pass2/DevDesk.html), [Embed](../../../prototype/713/pass2/Embed.html) | desktop only |
| U086 | Integrator | *area:* Developer | Partner embed | [Embed](../../../prototype/713/pass2/Embed.html) | [Embed](../../../prototype/713/pass2/Embed.html) | phone and desktop |
| U087 | Member | *area:* Connections | ChatGPT setup | [Connections](../../../prototype/713/pass2/Connections.html) | — | Partial |
| U088 | Member | *area:* Connections | Claude setup | [Connections](../../../prototype/713/pass2/Connections.html) | — | Partial |
| U089 | Member | *area:* Connections | Generic client setup | [Connections](../../../prototype/713/pass2/Connections.html) | — | Partial |
| U090 | Member | *area:* Connections | Grant preview | [Connections](../../../prototype/713/pass2/Connections.html) | — | phone only |
| U091 | Member | *area:* Connections | Revoke and history | [ConnectionsChat](../../../prototype/713/pass2/ConnectionsChat.html) | — | phone only |
| U092 | Member | *area:* Connections | Internal only toggle | [Connections](../../../prototype/713/pass2/Connections.html) | — | phone only |
| U093 | Designer | *area:* QA | Keyboard and zoom run | [Q12Pricing320](../../../prototype/713/pass3/Q12Pricing320.html), [Q12Report390](../../../prototype/713/pass3/Q12Report390.html), [Q12Oracle430](../../../prototype/713/pass3/Q12Oracle430.html) | [Q12Defects](../../../prototype/713/pass3/Q12Defects.html), [Q12Handoff](../../../prototype/713/pass3/Q12Handoff.html) | Partial |
| U094 | Designer | *area:* QA | Physical-device test | [Q12Pricing320](../../../prototype/713/pass3/Q12Pricing320.html), [Q12Report390](../../../prototype/713/pass3/Q12Report390.html), [Q12Oracle430](../../../prototype/713/pass3/Q12Oracle430.html) | [Q12Defects](../../../prototype/713/pass3/Q12Defects.html), [Q12Handoff](../../../prototype/713/pass3/Q12Handoff.html) | Partial |
| U095 | Designer | *area:* QA | Accessibility audit | [Q12Oracle430](../../../prototype/713/pass3/Q12Oracle430.html), [Q12Report390](../../../prototype/713/pass3/Q12Report390.html) | [Q12Defects](../../../prototype/713/pass3/Q12Defects.html), [Q12Handoff](../../../prototype/713/pass3/Q12Handoff.html) | Partial |
| U096 | Designer | *area:* QA | Component inventory | [Q12Report390](../../../prototype/713/pass3/Q12Report390.html), [Q12Oracle430](../../../prototype/713/pass3/Q12Oracle430.html) | [Q12Handoff](../../../prototype/713/pass3/Q12Handoff.html) | phone and desktop |
| U097 | Analyst | *area:* Discovery | Asset universe eligibility | [R13Phone](../../../prototype/713/pass3/R13Phone.html) | [R13Desk](../../../prototype/713/pass3/R13Desk.html) | phone and desktop |
| U098 | Analyst | *area:* Discovery | Search and filter | [R13Phone](../../../prototype/713/pass3/R13Phone.html) | [R13Desk](../../../prototype/713/pass3/R13Desk.html) | phone and desktop |
| U099 | Analyst | *area:* Discovery | Peer comparison | [R13Phone](../../../prototype/713/pass3/R13Phone.html) | [R13Desk](../../../prototype/713/pass3/R13Desk.html) | phone and desktop |
| U100 | Analyst | *area:* Discovery | Historical capitalization | [R13Phone](../../../prototype/713/pass3/R13Phone.html) | [R13Desk](../../../prototype/713/pass3/R13Desk.html) | phone and desktop |
| U101 | Analyst | *area:* Discovery | Saved research | [R13Phone](../../../prototype/713/pass3/R13Phone.html) | [R13Desk](../../../prototype/713/pass3/R13Desk.html) | Partial |
| U102 | Analyst | *area:* Discovery | Delisted instruments | [R13Phone](../../../prototype/713/pass3/R13Phone.html) | [R13Desk](../../../prototype/713/pass3/R13Desk.html) | phone and desktop |
| U103 | Member | *area:* Wallet | Transaction and repayment timeline | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U104 | Member | *area:* Wallet | Liquidation history | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U105 | Member | *area:* Wallet | LP and governance | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U106 | Member | *area:* Wallet | Age evidence | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U107 | Member | *area:* Wallet | Allowance detail | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U108 | Member | *area:* Wallet | Wallet ownership | [W14Phone](../../../prototype/713/pass3/W14Phone.html) | [W14Desk](../../../prototype/713/pass3/W14Desk.html) | phone and desktop |
| U109 | Analyst | *area:* Protocol | Lending | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Desk](../../../prototype/713/pass3/P15Desk.html) | phone and desktop |
| U110 | Analyst | *area:* Protocol | DEX | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Desk](../../../prototype/713/pass3/P15Desk.html) | phone and desktop |
| U111 | Analyst | *area:* Protocol | Liquid staking | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Desk](../../../prototype/713/pass3/P15Desk.html) | phone and desktop |
| U112 | Analyst | *area:* Protocol | Protocol contracts | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Contract](../../../prototype/713/pass3/P15Contract.html) | phone and desktop |
| U113 | Analyst | *area:* Protocol | Proxy upgrades | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Contract](../../../prototype/713/pass3/P15Contract.html), [P15Desk](../../../prototype/713/pass3/P15Desk.html) | phone and desktop |
| U114 | Analyst | *area:* Protocol | Governance and timelocks | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Desk](../../../prototype/713/pass3/P15Desk.html), [P15Contract](../../../prototype/713/pass3/P15Contract.html) | phone and desktop |
| U115 | Analyst | *area:* Protocol | Incidents | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Desk](../../../prototype/713/pass3/P15Desk.html) | phone and desktop |
| U116 | Analyst | *area:* Protocol | Dependency and utilization | [P15Phone](../../../prototype/713/pass3/P15Phone.html) | [P15Desk](../../../prototype/713/pass3/P15Desk.html), [P15Contract](../../../prototype/713/pass3/P15Contract.html) | phone and desktop |
| U117 | Analyst | *area:* Collateral | Volatility and drawdown | [C16Phone](../../../prototype/713/pass3/C16Phone.html) | [C16Desk](../../../prototype/713/pass3/C16Desk.html) | phone and desktop |
| U118 | Analyst | *area:* Collateral | Trade-size liquidity | [C16Phone](../../../prototype/713/pass3/C16Phone.html) | [C16Desk](../../../prototype/713/pass3/C16Desk.html) | phone and desktop |
| U119 | Analyst | *area:* Collateral | Collateral parameters | [C16Phone](../../../prototype/713/pass3/C16Phone.html) | [C16Desk](../../../prototype/713/pass3/C16Desk.html) | phone and desktop |
| U120 | Analyst | *area:* Collateral | Stablecoin peg | [C16Phone](../../../prototype/713/pass3/C16Phone.html) | [C16Depeg](../../../prototype/713/pass3/C16Depeg.html) | phone and desktop |
| U121 | Analyst | *area:* Collateral | Oracle divergence | [C16Phone](../../../prototype/713/pass3/C16Phone.html) | [C16Depeg](../../../prototype/713/pass3/C16Depeg.html), [C16Desk](../../../prototype/713/pass3/C16Desk.html) | phone and desktop |
| U122 | Analyst | *area:* Collateral | Bridge legs | [C16Phone](../../../prototype/713/pass3/C16Phone.html) | [C16Depeg](../../../prototype/713/pass3/C16Depeg.html) | phone and desktop |
| U123 | Analyst | *area:* Collateral | Wrapped conversion | [C16Phone](../../../prototype/713/pass3/C16Phone.html) | [C16Desk](../../../prototype/713/pass3/C16Desk.html), [C16Depeg](../../../prototype/713/pass3/C16Depeg.html) | phone and desktop |
| U124 | Analyst | *area:* Collateral | Vault redemption | [C16Phone](../../../prototype/713/pass3/C16Phone.html) | [C16Depeg](../../../prototype/713/pass3/C16Depeg.html) | phone and desktop |
| U125 | Researcher | *area:* Specialty | Evidence register | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U126 | Researcher | *area:* Specialty | Issuer review | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | Partial |
| U127 | Researcher | *area:* Specialty | Redemption calendar | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U128 | Researcher | *area:* Specialty | NFT collection | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Nft](../../../prototype/713/pass3/S17Nft.html) | phone and desktop |
| U129 | Researcher | *area:* Specialty | NFT item | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Nft](../../../prototype/713/pass3/S17Nft.html) | phone and desktop |
| U130 | Researcher | *area:* Specialty | RWA expiry and disputes | [S17Phone](../../../prototype/713/pass3/S17Phone.html) | [S17Dossier](../../../prototype/713/pass3/S17Dossier.html) | phone and desktop |
| U131 | Manager | *area:* Portfolio | Manual entry | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Import](../../../prototype/713/pass3/F18Import.html) | Partial |
| U132 | Manager | *area:* Portfolio | CSV mapping | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Import](../../../prototype/713/pass3/F18Import.html) | Partial |
| U133 | Manager | *area:* Portfolio | Import errors and undo | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Import](../../../prototype/713/pass3/F18Import.html) | Partial |
| U134 | Manager | *area:* Portfolio | Look-through exposure | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Desk](../../../prototype/713/pass3/F18Desk.html) | phone and desktop |
| U135 | Manager | *area:* Portfolio | Concentration and policy limits | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Desk](../../../prototype/713/pass3/F18Desk.html) | phone and desktop |
| U136 | Manager | *area:* Portfolio | Scenario book | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Desk](../../../prototype/713/pass3/F18Desk.html) | phone and desktop |
| U137 | Manager | *area:* Portfolio | Unassessed assets | [F18Phone](../../../prototype/713/pass3/F18Phone.html) | [F18Desk](../../../prototype/713/pass3/F18Desk.html), [F18Import](../../../prototype/713/pass3/F18Import.html) | phone and desktop |
| U138 | Reviewer | *area:* Review | Disposition | — | [V19Desk](../../../prototype/713/pass3/V19Desk.html) | desktop only |
| U139 | Reviewer | *area:* Review | Request changes | — | [V19Desk](../../../prototype/713/pass3/V19Desk.html) | desktop only |
| U140 | Reviewer | *area:* Review | Approval | — | [V19Desk](../../../prototype/713/pass3/V19Desk.html) | desktop only |
| U141 | Reviewer | *area:* Review | Historical replay | — | [V19Library](../../../prototype/713/pass3/V19Library.html) | desktop only |
| U142 | Reviewer | *area:* Review | Signature verification | [V19Phone](../../../prototype/713/pass3/V19Phone.html) | [V19Library](../../../prototype/713/pass3/V19Library.html) | phone and desktop |
| U143 | Reviewer | *area:* Review | Export history | — | [V19Library](../../../prototype/713/pass3/V19Library.html) | desktop only |
| U144 | Reviewer | *area:* Review | Recipient view | [V19Phone](../../../prototype/713/pass3/V19Phone.html) | [V19Library](../../../prototype/713/pass3/V19Library.html) | phone and desktop |
| U145 | Reviewer | *area:* Review | Supersession | [V19Phone](../../../prototype/713/pass3/V19Phone.html) | [V19Library](../../../prototype/713/pass3/V19Library.html), [V19Desk](../../../prototype/713/pass3/V19Desk.html) | phone and desktop |
| U146 | Member | *area:* Settings | Enrollment and recovery | [I20Phone](../../../prototype/713/pass3/I20Phone.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U147 | Member | *area:* Settings | Session return | [I20Phone](../../../prototype/713/pass3/I20Phone.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U148 | Member | *area:* Settings | Fiat preference | [I20Settings](../../../prototype/713/pass3/I20Settings.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U149 | Member | *area:* Settings | Organization invitations | [I20Settings](../../../prototype/713/pass3/I20Settings.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U150 | Member | *area:* Settings | Roles and access | [I20Phone](../../../prototype/713/pass3/I20Phone.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html), [V19Desk](../../../prototype/713/pass3/V19Desk.html) | phone and desktop |
| U151 | Member | *area:* Settings | Consent receipt | [I20Settings](../../../prototype/713/pass3/I20Settings.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U152 | Member | *area:* Settings | Account data export | [I20Settings](../../../prototype/713/pass3/I20Settings.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U153 | Member | *area:* Settings | Correction or deletion | [I20Settings](../../../prototype/713/pass3/I20Settings.html) | [I20Desk](../../../prototype/713/pass3/I20Desk.html) | phone and desktop |
| U154 | Buyer | *area:* Subscription | Trial request | [B21Phone](../../../prototype/713/pass3/B21Phone.html) | [B21Desk](../../../prototype/713/pass3/B21Desk.html) | phone and desktop |
| U155 | Buyer | *area:* Subscription | Organization onboarding | [B21Phone](../../../prototype/713/pass3/B21Phone.html) | [B21Desk](../../../prototype/713/pass3/B21Desk.html) | phone and desktop |
| U156 | Buyer | *area:* Subscription | Quote and SLA | [B21Phone](../../../prototype/713/pass3/B21Phone.html) | [B21Desk](../../../prototype/713/pass3/B21Desk.html) | phone and desktop |
| U157 | Buyer | *area:* Subscription | Seat controls | [B21Phone](../../../prototype/713/pass3/B21Phone.html) | [B21Desk](../../../prototype/713/pass3/B21Desk.html) | phone and desktop |
| U158 | Buyer | *area:* Subscription | Invoice | [B21Phone](../../../prototype/713/pass3/B21Phone.html) | [B21Desk](../../../prototype/713/pass3/B21Desk.html) | phone and desktop |
| U159 | Buyer | *area:* Subscription | Renewal | [B21Phone](../../../prototype/713/pass3/B21Phone.html) | [B21Desk](../../../prototype/713/pass3/B21Desk.html) | phone and desktop |
| U160 | Buyer | *area:* Subscription | Cancellation and recovery | [B21Phone](../../../prototype/713/pass3/B21Phone.html) | [B21Desk](../../../prototype/713/pass3/B21Desk.html) | phone and desktop |
| U161 | Buyer | *area:* Subscription | Restriction options | [B21Phone](../../../prototype/713/pass3/B21Phone.html) | [B21Desk](../../../prototype/713/pass3/B21Desk.html), [G22Desk](../../../prototype/713/pass3/G22Desk.html) | phone and desktop |
| U162 | Partner | *area:* Integrations | Batch jobs | — | [G22Desk](../../../prototype/713/pass3/G22Desk.html) | desktop only |
| U163 | Partner | *area:* Integrations | API revision history | — | [G22Desk](../../../prototype/713/pass3/G22Desk.html) | desktop only |
| U164 | Partner | *area:* Integrations | Credential rotation | [G22Phone](../../../prototype/713/pass3/G22Phone.html) | [G22Desk](../../../prototype/713/pass3/G22Desk.html) | phone and desktop |
| U165 | Partner | *area:* Integrations | Quota controls | [G22Phone](../../../prototype/713/pass3/G22Phone.html) | [G22Desk](../../../prototype/713/pass3/G22Desk.html) | phone and desktop |
| U166 | Partner | *area:* Integrations | Subscription history | — | [G22Desk](../../../prototype/713/pass3/G22Desk.html) | desktop only |
| U167 | Partner | *area:* Integrations | Sandbox delivery retry | [G22Phone](../../../prototype/713/pass3/G22Phone.html) | [G22Desk](../../../prototype/713/pass3/G22Desk.html) | phone and desktop |
| U168 | Partner | *area:* Integrations | Stale embed | — | [G22Embed](../../../prototype/713/pass3/G22Embed.html) | desktop only |
| U169 | Partner | *area:* Integrations | Contract permissions | [G22Phone](../../../prototype/713/pass3/G22Phone.html) | [G22Desk](../../../prototype/713/pass3/G22Desk.html), [G22Embed](../../../prototype/713/pass3/G22Embed.html) | phone and desktop |
| U170 | Advisor | *area:* Research assistant | Questionnaire | [A23Phone](../../../prototype/713/pass3/A23Phone.html) | [A23Desk](../../../prototype/713/pass3/A23Desk.html) | phone and desktop |
| U171 | Advisor | *area:* Research assistant | Evidence-linked explanation | [A23Phone](../../../prototype/713/pass3/A23Phone.html) | [A23Desk](../../../prototype/713/pass3/A23Desk.html) | phone and desktop |
| U172 | Advisor | *area:* Research assistant | Suitability boundary | [A23Phone](../../../prototype/713/pass3/A23Phone.html) | [A23Desk](../../../prototype/713/pass3/A23Desk.html) | phone and desktop |
| U173 | Advisor | *area:* Research assistant | Escalation | [A23Phone](../../../prototype/713/pass3/A23Phone.html) | [A23Desk](../../../prototype/713/pass3/A23Desk.html) | phone and desktop |
| U174 | Advisor | *area:* Research assistant | Human review log | [A23Phone](../../../prototype/713/pass3/A23Phone.html) | [A23Desk](../../../prototype/713/pass3/A23Desk.html) | phone and desktop |
| U175 | Advisor | *area:* Research assistant | AI disclosure | [A23Phone](../../../prototype/713/pass3/A23Phone.html) | [A23Desk](../../../prototype/713/pass3/A23Desk.html) | phone and desktop |
| U176 | Operator | *area:* Source health | Network admission | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Desk](../../../prototype/713/pass3/O24Desk.html) | phone and desktop |
| U177 | Operator | *area:* Source health | Source policy | — | [O24Desk](../../../prototype/713/pass3/O24Desk.html) | desktop only |
| U178 | Operator | *area:* Source health | Finality and head lag | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Desk](../../../prototype/713/pass3/O24Desk.html) | phone and desktop |
| U179 | Operator | *area:* Source health | Missing ranges | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Desk](../../../prototype/713/pass3/O24Desk.html), [O24Incident](../../../prototype/713/pass3/O24Incident.html) | phone and desktop |
| U180 | Operator | *area:* Source health | Reorganization investigation | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Desk](../../../prototype/713/pass3/O24Desk.html) | phone and desktop |
| U181 | Operator | *area:* Source health | Dead-letter triage | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Desk](../../../prototype/713/pass3/O24Desk.html) | phone and desktop |
| U182 | Operator | *area:* Source health | Backfill | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Desk](../../../prototype/713/pass3/O24Desk.html), [O24Incident](../../../prototype/713/pass3/O24Incident.html) | phone and desktop |
| U183 | Operator | *area:* Source health | Recovery rehearsal | — | [O24Desk](../../../prototype/713/pass3/O24Desk.html), [O24Incident](../../../prototype/713/pass3/O24Incident.html) | desktop only |
| U184 | Operator | *area:* Source health | Storage health | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Desk](../../../prototype/713/pass3/O24Desk.html) | phone and desktop |
| U185 | Operator | *area:* Source health | Source incident | [O24Phone](../../../prototype/713/pass3/O24Phone.html) | [O24Incident](../../../prototype/713/pass3/O24Incident.html), [O24Desk](../../../prototype/713/pass3/O24Desk.html) | phone and desktop |
| U186 | Publisher | *area:* Governance | Model registry | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Registry](../../../prototype/713/pass3/M25Registry.html) | phone and desktop |
| U187 | Publisher | *area:* Governance | Backtests | [M25Review](../../../prototype/713/pass3/M25Review.html) | [M25Registry](../../../prototype/713/pass3/M25Registry.html) | phone and desktop |
| U188 | Publisher | *area:* Governance | Validation cohorts | [M25Review](../../../prototype/713/pass3/M25Review.html) | [M25Registry](../../../prototype/713/pass3/M25Registry.html) | phone and desktop |
| U189 | Publisher | *area:* Governance | Model exceptions | [M25Review](../../../prototype/713/pass3/M25Review.html) | [M25Registry](../../../prototype/713/pass3/M25Registry.html) | phone and desktop |
| U190 | Publisher | *area:* Governance | Release approval | [M25Phone](../../../prototype/713/pass3/M25Phone.html), [M25Review](../../../prototype/713/pass3/M25Review.html) | [M25Registry](../../../prototype/713/pass3/M25Registry.html) | phone and desktop |
| U191 | Publisher | *area:* Governance | Rollback | [M25Review](../../../prototype/713/pass3/M25Review.html) | [M25Registry](../../../prototype/713/pass3/M25Registry.html) | phone and desktop |
| U192 | Publisher | *area:* Governance | Credit usage and cost controls | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Usage](../../../prototype/713/pass3/M25Usage.html) | phone and desktop |
| U193 | Publisher | *area:* Governance | Admin roles | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Admin](../../../prototype/713/pass3/M25Admin.html) | phone and desktop |
| U194 | Publisher | *area:* Governance | Access audit | [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [M25Admin](../../../prototype/713/pass3/M25Admin.html) | phone and desktop |
| U195 | Visitor | *area:* Trust | Availability | [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Status](../../../prototype/713/pass3/T26Status.html) | phone and desktop |
| U196 | Visitor | *area:* Trust | Incident updates | [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Status](../../../prototype/713/pass3/T26Status.html) | phone and desktop |
| U197 | Visitor | *area:* Trust | Methodology | [T26Methods](../../../prototype/713/pass3/T26Methods.html), [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Methods](../../../prototype/713/pass3/T26Methods.html), [T26Status](../../../prototype/713/pass3/T26Status.html), [T26Help](../../../prototype/713/pass3/T26Help.html) | phone and desktop |
| U198 | Visitor | *area:* Trust | Contact support | [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Help](../../../prototype/713/pass3/T26Help.html) | phone and desktop |
| U199 | Visitor | *area:* Trust | Terms | [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Help](../../../prototype/713/pass3/T26Help.html) | phone and desktop |
| U200 | Visitor | *area:* Trust | Privacy | [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Help](../../../prototype/713/pass3/T26Help.html) | phone and desktop |
| U201 | Visitor | *area:* Trust | Accessibility | [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Help](../../../prototype/713/pass3/T26Help.html) | phone and desktop |
| U202 | Visitor | *area:* Trust | Offline and restricted recovery | [T26Phone](../../../prototype/713/pass3/T26Phone.html), [M25Phone](../../../prototype/713/pass3/M25Phone.html) | [T26Help](../../../prototype/713/pass3/T26Help.html), [M25Admin](../../../prototype/713/pass3/M25Admin.html), [T26Status](../../../prototype/713/pass3/T26Status.html) | phone and desktop |
| U203 | Visitor | *area:* Trust | Correction notice | [T26Phone](../../../prototype/713/pass3/T26Phone.html) | [T26Status](../../../prototype/713/pass3/T26Status.html) | phone and desktop |
