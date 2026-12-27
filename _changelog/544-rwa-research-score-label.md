## Unreleased — The RWA legal module no longer calls its number a compliance grade (#544, #128)

- The Legal & Regulatory page described its output as a "compliance grade"
  and an "8-month compliance trend", and its chart series was labelled
  "Compliance score". The number summarises public filings and registers; it
  is not a compliance determination. The page subtitle now says "a research
  score from public filings and registers (not a compliance determination)"
  and "research review trend", and the chart series is "Research score
  (public filings)". The card already read "Regulatory research review".
- The claims register exception for "compliance grade" is removed, since the
  phrase no longer appears. Issuer text such as "SEC-compliant" is unchanged
  and stays under its own exception (#128).

- "Legal & Regulatory Compliance" is now "Issuer Structure and Transfer Rules".
  It shows where an issuer is registered, which identity checks it states and
  who may hold the token. The research score, the posture per regime, the
  jurisdiction risk map and the trend are gone from the page and its code.
- As before, a record without a date and a source is withheld. That is every
  record today, so no figure disappears from the screen.
- Issuer Due Diligence no longer lists a regulator, and issuer texts no longer
  call an issuer compliant or registered with an authority.
- The report lists the module without a number. The address of the page stays
  the same.
