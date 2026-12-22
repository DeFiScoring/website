// Adversarial probe: throws an error whose message carries a fake secret.
export default async function probe() {
  throw new Error("token=ghp_SYNTHETICSYNTHETICSYNTHETIC0000");
}
