## Unreleased — A loan is never hidden by another row (#1772, #850, #230, #871)

- Two loans on one asset, or a loan and a plain holding of it, stay separate in the portfolio look-through. Before, only the first was kept, and a loan below its limit could disappear.
- Loans in one protocol on two chains are two loans. Collateral on one chain no longer counts for debt on the other.
- If one loan is reported with two different amounts, the report withholds it instead of using the first amount.
- A holding given directly and again through a wrapper counts once.
- Two bridges between the same assets are both listed, and a negative share is refused.
