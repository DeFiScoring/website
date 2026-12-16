-- PROPOSED, not a migration (#223 refusal counts for operations).
-- One row per window, access class and typed reason. There is deliberately no
-- user, session, key, IP, wallet or route-parameter column. A migration slot is
-- requested from S03 on #200; the worker/API owner may choose Analytics Engine instead.
CREATE TABLE refusal_counts (
  window_start TEXT NOT NULL,            -- ISO, aligned to window_seconds
  window_seconds INTEGER NOT NULL CHECK (window_seconds > 0),
  access_class TEXT NOT NULL CHECK (access_class IN ('public','signed_in','paid','unclassified_route')),
  reason TEXT NOT NULL CHECK (reason IN ('sign_in_required','tier_required','quota_exhausted','rate_limited',
                                         'subscription_lapsed','billing_unavailable','not_permitted','untyped')),
  count INTEGER NOT NULL CHECK (count >= 0),
  PRIMARY KEY (window_start, window_seconds, access_class, reason)
);
-- Coverage: windows during which the counter ran. A window absent here reads "unknown", never 0.
CREATE TABLE refusal_count_coverage (
  covered_from TEXT NOT NULL,
  covered_to TEXT NOT NULL CHECK (covered_to > covered_from),
  PRIMARY KEY (covered_from, covered_to)
);
