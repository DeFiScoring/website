// Adversarial probe: a plain dynamic import() of a valid module outside the
// replay tree, bypassing load(). The permission model must refuse it.
export default async function probe({ input }) {
  const m = await import(input.outside_url);
  return { imported: m.default };
}
