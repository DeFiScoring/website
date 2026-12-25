## Unreleased — Curriculum and difficulty progression (#1137)

- `tools/intel/eval/curriculum.mjs` plans the next training tasks for a model or specialist over the skill registry:
  - A skill opens only when all its prerequisites are mastered on held-out evaluation. Otherwise it is blocked, with the reason, and gets no tasks.
  - Difficulty moves up or down with the learner's recent training results.
  - Skills with higher-priority research gaps come first.
- **Training and evaluation stay apart.** Only training tasks are ever selected. Held-out tasks arrive as digests only, and none may overlap the training pool. Mastery counts only from a qualifying report by an evaluator independent of the learner and its operator.
- Plans only: nothing is trained. Fixture-only, offline; nothing runs in CI. Status: provisional.
- Tasks that errored or were skipped count against mastery.
- Mastery counts every held-out task, including new ones.
