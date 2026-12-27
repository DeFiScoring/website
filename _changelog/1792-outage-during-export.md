## Unreleased — An outage during an export is tested on every channel, and testers have one packet (#1792, #742, #833)

- One test stops the price source while a report is being exported. The badge, the API and the MCP reads withhold the old figure, and a file finished during the outage does not call itself current.
- When the source is checked again the figure returns. A report from before does not become current by itself.
- The people who will test on real phones and with screen readers have one packet with every script in order. None of those runs has happened yet.
