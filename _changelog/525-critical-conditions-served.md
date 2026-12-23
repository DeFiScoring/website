## Unreleased — Critical conditions are stored and shown beside the rating (#525)

- **Added:** migration 0048 stores a critical condition (for example `confirmed_exploit`) on a reviewed override. The database refuses a code outside the vocabulary and a condition without cited evidence.
- **Added:** rating citations and the research export name a recorded condition for rated, partial and withheld items.
- **Added:** `GET /api/score/{slug}` states `subject` and `critical_condition` when the slug has a registry mapping. The score, the band and every existing key are unchanged. If the condition cannot be read, the key is left out.
- No condition is recorded today, and none is detected automatically. The list of conditions is still a draft that people have to review.
