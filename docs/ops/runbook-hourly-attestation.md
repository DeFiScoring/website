# Runbook E: start the hourly production check from outside GitHub

**Who runs it:** the designated owner. **Issues:** DeFiScoring/website#573,
DeFiScoring/website#133, DeFiScoring/website#548. **Status:** not run.

GitHub started 40 of about 311 hourly runs between 11 and 24 December 2026. Two
outside services fix this: a **scheduler** that starts the check every hour, and
a **monitor** that alerts you when the checks stop. One service may do both.
Use any that can send an HTTPS POST with custom headers (scheduler) and alert on
a missing ping (monitor).

**Before you start:** the change that adds the `hourly` input must be on `main`.

## 1. Create the GitHub token

GitHub → Settings → Developer settings → Fine-grained tokens → Generate:

- **Repository access:** only `DeFiScoring/website`.
- **Permissions:** Actions: read and write. Nothing else (Metadata: read is
  added by GitHub).
- **Expiry:** 90 days. Put the renewal date in your calendar.

**What the risk is.** Anyone with this token can start, cancel and re-run
workflows here. That includes "Deploy to Cloudflare", which would publish the
current head of `main`. It cannot read or change code or secrets.

## 2. Set up the monitor

Create a check with a period of 1 hour and a grace time of 2 hours, so it alerts
after 3 hours without a ping. Send the alert somewhere outside GitHub. Save its
HTTPS ping URL as the repository Actions secret `ATTEST_HEARTBEAT_URL`. Never
paste the URL in an issue.

## 3. Set up the scheduler

One job, every hour at minute 47 (GitHub's own schedule uses minute 23):

| Field | Value |
|---|---|
| Method | `POST` |
| URL | `https://api.github.com/repos/DeFiScoring/website/actions/workflows/attest.yml/dispatches` |
| Header | `Accept: application/vnd.github+json` |
| Header | `Authorization: Bearer <the token>` |
| Header | `User-Agent: attestation-scheduler` |
| Header | `Content-Type: application/json` |
| Body | `{"ref":"main","inputs":{"hourly":"true"}}` |

Any 2xx answer is success. A 401 means the token expired, 403 or 404 that it
lacks the permission, 422 that the `hourly` input is not on `main` yet.

## 4. Check it

1. Start the job once by hand. Under Actions → "Attest production release" a run
   named "Hourly attestation (outside scheduler)" appears.
2. The monitor shows a ping when that run ends. A red run also pings: the
   monitor tracks that checks happen, and the report says what they found.
3. After 24 hours the report shows `24/24` and no `schedule-gap`.
4. **Exercise the alarm once:** pause the scheduler job for more than 3 hours.
   GitHub's own schedule may still ping in between; if it does, wait for a longer
   quiet stretch or use the monitor's own test. Confirm the alert arrives, then
   resume and confirm the recovery message.

## Evidence to capture

On DeFiScoring/website#573: the run link from step 4.1, the first report that
shows `24/24`, and the times of the last ping, the alert and the recovery. No
token and no ping URL.

## Rollback

Pause the scheduler job and delete the token in GitHub. GitHub's own schedule
continues, and the report shows the gaps again. If the token may have leaked,
delete it first, then look at Actions for runs you did not start.
