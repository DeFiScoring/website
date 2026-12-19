// Adversarial probe: never returns.
export default async function probe() {
  await new Promise(() => setInterval(() => {}, 1000));
}
