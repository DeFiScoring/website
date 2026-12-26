---
layout: default
title: Privacy Policy
permalink: /privacy/
description: "How DeFi Scoring handles wallet addresses, server logs, and third-party API data."
---


<div class="legal-page" markdown="1">

# Privacy Policy

<div class="legal-meta">Effective Date: December 26, 2026</div>

At DeFi Scoring we prioritise the privacy of our users. This Privacy Policy outlines the types of information we collect, how we use it, and the steps we take to ensure your data is handled responsibly in the decentralised ecosystem.

## 1. Information We Collect

We aim to collect the minimum amount of data necessary to provide our services.

- **Public blockchain data.** When you use our “Connect Wallet” or “Health Score” features, we process your public wallet address (e.g. `0x…`). This data is already public on the blockchain — we do not “own” it.
- **Account sign-in.** When you choose email sign-in, we store the verified mailbox as an account sign-in method. When you choose Google, we use the verified Google account identifier and check the email verification claim. A linked wallet stores its public address and ownership proof. Signing in by email does not subscribe you to alerts.
- **Usage data.** We use **Cloudflare** to optimise performance and security. Cloudflare may automatically collect metadata such as your IP address, browser type, and time spent on pages to prevent DDoS attacks and improve site speed.
- **Direct communication.** If you contact us via email or GitHub, we collect your email address and the content of your message to respond to your inquiry.

## 2. How We Use Your Information

We use the collected information to:

- Provide and maintain our DeFi scoring metrics.
- Analyse user trends to improve our scoring algorithms.
- Protect our website from malicious activity and bot traffic.
- Comply with legal obligations where applicable.

## 3. Web3 and Blockchain Transparency

Please be aware that **blockchain transactions are public by nature**.

- When you connect a wallet to DeFiScoring.com, you are sharing a public identifier that is visible to everyone on the network.
- We do not have the power to edit or delete information that is recorded on the blockchain (such as your transaction history or token holdings).

## 4. Cookies and Tracking Technologies

We use a privacy-first approach to tracking.

- **Functional cookies** — essential cookies provided by Cloudflare to ensure the security and stability of the site.
- **No marketing trackers** — we do not use third-party marketing cookies (such as Facebook Pixel or Google AdSense) to track your behaviour across other websites.

## 5. Third-Party Service Providers

We rely on trusted third-party providers to power our data:

- **Infrastructure:** Cloudflare (Workers, KV, D1, Pages, Web3 gateways).
- **Blockchain data:** Alchemy, Moralis, Etherscan, Reservoir, Snapshot and public blockchain nodes. They receive the wallet or contract address that is looked up.
- **Market data:** DeFiLlama and CoinGecko. They receive the addresses of tokens to price, not your wallet address.
- **Email and sign-in:** Google (Gmail, to send our emails, and Google sign-in when you choose it). Google receives your email address and the text of the email.
- **Payments:** Stripe. It receives your email address and the payment details you enter on its page.
- **AI inference:** Cloudflare Workers AI for the on-platform Risk Profiler, AI Auditor and AI advisors, and for the text that explains a wallet score. We do not add your name or your email address. What the model receives depends on the tool:
  - **Risk Profiler:** your wallet address, the profile you chose, the alignment score, the limits you exceed and the share of your value in tokens the page does not recognise.
  - **Risk advisor:** the messages you type.
  - **RWA advisor:** the messages you type, the research results of this site, whether a wallet is connected, and the names and issuers of the RWA tokens found in it. Not its address or any amounts.
  - **Score explanation:** the parts of your score, not your wallet address.
  - **AI Auditor:** the contract's source code, its name and its compiler settings.

These services have their own privacy policies and we encourage you to review them.

## 6. Data Retention

- **Sign-in records.** Email codes and Google sign-in challenges expire after ten minutes; expired challenge records and rate-limit counters are removed by scheduled cleanup. Account sign-in identities remain associated with the account until erasure. You can download your profile, sign-in identities and linked wallet references from the account page.
- **Wallet addresses.** We may cache your wallet's “Health Score” in our Cloudflare D1 database to improve load times. This data is stored for as long as it is relevant to the service.
- **Server logs.** Cloudflare logs are typically deleted or anonymised within 30 days.
- **Other AI texts.** A Risk Profiler summary is kept for ten minutes. The explanation of a wallet score is kept for seven days, under the wallet address.
- **AI advisor conversations.** Stored in Cloudflare KV and deleted as soon as your report is ready, or one hour after your last message. The last answer, which can be the report, is kept for ten minutes, so that it can be sent again if it did not reach you. An advisor needs no email address. If you gave one for product updates, it is retained until you request deletion.

## 7. Your Rights (GDPR / CCPA)

Depending on your location, you may have the following rights:

- **Access & portability** — you can request a copy of the data we hold about you (usually just your cached score).
- **Deletion** — you can request that we delete your cached data from our private databases. Note: **we cannot delete data from the blockchain.**
- **Opt-out** — you can stop using the service and disconnect your wallet at any time.

## 8. Security

We implement industry-standard security measures provided by Cloudflare to protect your data. However, no method of transmission over the internet or electronic storage is 100% secure, and we cannot guarantee absolute security.

## 9. Changes to This Policy

We may update our Privacy Policy from time to time. We will notify you of any changes by posting the new Privacy Policy on this page and updating the “Effective Date.”

## 10. Contact Us

For any privacy-related questions, please reach out:

- **Email:** admin@defiscoring.com

We do not sell user data. Period.

</div>

