// Expected answers of the synthetic INT-054 cases in the specialist suites.
// They are kept in a heldout folder, so that the repository index never holds
// an answer next to its question (INT-062).
import { readFileSync } from "node:fs";

const { answers } = JSON.parse(readFileSync(new URL("../fixtures/intel-specialists/heldout/answers.json", import.meta.url), "utf8"));
export const specialistAnswers = (specialist) => answers[specialist];
