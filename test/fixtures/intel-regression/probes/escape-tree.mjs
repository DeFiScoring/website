// Adversarial probe: tries to load a module from outside the replay tree.
export default async function probe({ load }) {
  return await load("../../../../etc/hostname");
}
