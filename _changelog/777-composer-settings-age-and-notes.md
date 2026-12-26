## Unreleased — Report settings, small amounts, old data and your own notes (#777, #778)

Behind the `pro_reports` flag, which stays off.

- A new title, period or paper size now reaches the open preview and every file. Before, a report
  switched to Letter still printed on A4. CSV files now also carry the title and period.
- An amount too small to show, such as 0.004 USD, now reads `<0.01 USD` instead of `0.00 USD`, and
  the files hold the exact amount. Negative amounts, thousands and millions follow the same rule.
- Currency, the recipient view and the historical mode no longer carry over from one report to the next.
- A report on your own portfolio whose data is more than a day old is no longer shown as current.
  You can view it as a dated historical report, or refresh it into a new report linked to the earlier
  one, which stays unchanged. The sample is labelled as simulated, at its own date.
- You can write a note for recipients and a private note. Notes never change a figure.
- You can leave a marked space for a logo, and save, rename and delete your own templates. Templates
  stay on this device.
