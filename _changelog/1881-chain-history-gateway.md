## Unreleased — Request gateway for the planned chain history service (#1881)

- One handler checks the key, its maker, the grant and the data rights before a source is asked, before a cached answer is charged and again before anything is sent. If a permission ends meanwhile, nothing is sent and the charge is given back.
- A right is needed for every type of data in an answer, and a refused repeat names what was charged before.
- History that no second source has checked is refused as a named gap, also from the cache. It is never called absent.
- Requests, batches, bytes, time and concurrency are limited, and capacity for ratings and alerts is never used.
- **Nothing is switched on:** no Worker, route, key, limit or migration uses it, and the rights on record refuse every request.
