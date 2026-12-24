## Unreleased — Rating stability is tested on the real models (#824)

- The cut-off study now runs on the six asset class models, two wallet score pillars and loan health, with synthetic inputs.
- It found 18 cut-offs where a tiny change moves the result sharply. They are listed for an independent reviewer. No model or score changes.
- The study now catches jumps only at the exact cut-off, changed actions with an equal score, and ratings that disappear.
- **Added:** a recorded table of how each risk model responds to price gaps, falling liquidity, volatility and peg deviations, on synthetic inputs. A model change that moves any value fails the tests until it is reviewed.
