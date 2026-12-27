## Unreleased — A person can check a challenged answer, off by default (#1669)

- Under a research-assistant answer, a member can agree to show it to a DeFi Scoring reviewer and send it. They can take it back until it is decided, which erases the copy (#806).
- The decision appears with the answer: it stands, one statement is reworded, the evidence is not enough, or its figures are withheld with the reason.
- Staff take one request at a time at `/admin/answer-reviews/`. Nobody can review their own answer, and a reviewer cannot add a figure that is not in it.
- 180 days after a decision, the copy of the answer and the member's note are erased. The decision stays.
- Turning reviews off stops new requests only. A decision already made still counts, and a waiting request can still be taken back.
- Needs migration 0087 and `ANSWER_REVIEW_ENABLED`. Nobody has been given the role.
