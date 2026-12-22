// Adversarial probe: reaches for the network without a stub. net-guard must refuse it.
export default async function probe() {
  try { await fetch("https://example.com/"); } catch { /* swallowed on purpose */ }
  return { reached: "maybe" };
}
