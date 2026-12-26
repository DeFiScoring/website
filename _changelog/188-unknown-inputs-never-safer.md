## Unreleased — Missing evidence no longer makes an asset look safer (#188)

No class has published ratings, so no displayed number changes.

In all six class models, some missing or unreadable inputs were dropped, and
the result then read as the favourable case. They now read as insufficient, or
lower confidence with a note:

- **Protocol tokens (#188):** an incident without a date or source was dropped
  and the output said "No incident recorded". An unknown change delay read as
  timelocked, and a "scheduled" unlock without a schedule as no unlock.
- **Stablecoins (#189):** an unknown freeze capability scored 0. A missing
  suspension history read as never suspended.
- **Native crypto (#187):** a halt without an end time counted as zero hours.
- **RWA (#190):** unreadable counterevidence was dropped. An attestation whose
  period ends in the future read as fresh.
- **Derivatives (#191) and NFT collections (#192):** bridge incidents, operator
  stakes, holder counts and bids that cannot be read are no longer dropped.

A new check blanks every input of every class fixture in turn and fails if any
dimension then looks safer without lower confidence.
