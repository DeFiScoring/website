## Unreleased — Steward route for correction requests (#1556, #158)

- A data steward can read the open queue and decide a request through an authorized route. It is not reachable until its wiring lines are added and admin routes use roles. The queue never shows a reporter's contact details.
- A decision, the registry change it makes and its audit row are stored together or not at all. Before, a failed write could leave a corrected record whose request still read as open.
- An acceptance must concern the request's own subject.
