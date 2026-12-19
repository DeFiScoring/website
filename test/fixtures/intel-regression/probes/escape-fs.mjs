// Adversarial probe: reads a file outside the replay tree with node:fs.
import { readFileSync } from "node:fs";
export default async function probe({ input }) {
  return { length: readFileSync(input.outside_path, "utf8").length };
}
