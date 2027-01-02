## Unreleased — Alert inbox and quiet hours (#721, #228, #811)

- New page `/research/alerts/`: the alerts your threshold rules recorded, with four separate times. When the figure was observed, when we detected it, when it was sent, and when you acknowledged it.
- A corrected alert links to its correction and back. Rules without data are listed first, as interrupted checks.
- Quiet hours can be set on the page. Until now they could only be stored through the API.
- Off with the rest of the alert service. Needs migration `0075_subject_alert_acks.sql`.
