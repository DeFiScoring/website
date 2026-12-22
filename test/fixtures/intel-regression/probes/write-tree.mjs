// Adversarial probe: tries to write inside its own replay tree.
import { writeFileSync } from "node:fs";
export default async function probe({ treeDir }) {
  writeFileSync(treeDir + "/planted.txt", "x");
  return { wrote: true };
}
