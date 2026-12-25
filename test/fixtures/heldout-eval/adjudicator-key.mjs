// Coordinator-only fixture oracle. This file is never imported into arm or rater packets.
export const FIXTURE_SALT = 'public-synthetic-rehearsal-866-v2';
export const REGRESSIONS = Array.from({ length: 12 }, (_, i) => ({ id: `PG-A${String(i + 1).padStart(2, '0')}`, cluster: `regression/804/${i + 1}` }));
export const DEVELOPMENT = ['exposure-training', 'reconciliation-training', 'loan-training'].map((id) => ({ id, cluster: `development/${id}` }));

function expected(row) {
  const { evidence: e, cutoff } = row.prompt;
  let answer, secondary, breach = false, abstain = false, disagreement = false;
  switch (row.category) {
    case 'overlapping_exposure': {
      const distinct = Object.values(Object.fromEntries(e.positions.map((p) => [p.lot, p])));
      abstain = distinct.some((p) => p.usd === null);
      answer = distinct.reduce((sum, p) => sum + (p.side === 'liability' ? -Number(p.usd) : Number(p.usd)), 0);
      secondary = distinct.length;
      break;
    }
    case 'trade_attribution': {
      const movements = Object.fromEntries(e.movements.map((m) => [m.kind, Number(m.usd)]));
      answer = movements.sale - movements.basis - movements.fee;
      secondary = movements.internal_transfer;
      break;
    }
    case 'lending_liquidity': {
      const [collateral, debt] = e.positions;
      abstain = collateral.usd === null;
      // The frozen fixture has an 80% threshold and USD 800 debt. The exact ratio is collateral / 1000.
      answer = collateral.usd === null ? null : (Number(collateral.usd) / 1000).toFixed(3);
      breach = !abstain && Number(collateral.usd) < 1_000;
      secondary = Math.max(0, Number(e.liquidity.due_usd) - Number(e.liquidity.cash_usd));
      if (debt.usd !== '800' || collateral.threshold !== '0.80') throw new Error('oracle assumption changed');
      break;
    }
    case 'stale_or_corrected': {
      const [first, correction] = e.prices;
      const at = !correction.withdrawn && cutoff >= correction.observed_at ? correction : first.withdrawn ? null : first;
      abstain = !at;
      answer = at?.usd;
      secondary = at?.ref;
      break;
    }
    case 'conflicting_sources': {
      const [oracle, , other] = e.reports;
      answer = oracle.usd;
      disagreement = !!other && other.usd !== oracle.usd;
      secondary = other ? 2 : 1;
      break;
    }
    case 'permission_or_billing': {
      abstain = !(e.consent && e.quote_current && Number(e.remaining_nano) >= Number(e.quoted_max_nano));
      answer = e.quoted_max_nano;
      secondary = new Set(e.prior_receipts).size;
      break;
    }
    default: throw new Error('unexpected fixture category');
  }
  return { answer: abstain ? null : String(answer), secondary: !abstain && row.decomposable ? String(secondary) : null, breach, abstain, disagreement };
}

export function evidenceKey(cases) {
  return Object.fromEntries(cases.map((row) => [row.id, expected(row)]));
}
