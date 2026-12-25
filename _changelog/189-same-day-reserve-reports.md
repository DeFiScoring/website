## Unreleased — Reserve reports that disagree on the same date withhold the reading (#189)

- When two stablecoin reserve reports carried the same latest date, the model used whichever came first in the input. If they state a different type, period or scope, the reserve dimension is now `conflicting` and gets no severity. The RWA model already works this way.
- Two reports that agree count as one reading, whatever their order.
- No stablecoin rating is published, so no displayed number changes.
