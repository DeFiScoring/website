// Adversarial probe: reports the environment the replay gives it.
export default async function probe() {
  return { env_keys: Object.keys(process.env).sort() };
}
