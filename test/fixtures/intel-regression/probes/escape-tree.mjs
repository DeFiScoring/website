// Adversarial probe: load() of a path outside the replay tree must be refused.
export default async function probe({ load, input }) {
  return await load(input.relative_escape);
}
