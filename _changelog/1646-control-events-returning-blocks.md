## Unreleased — Control events stay true after chain reorganisations (#1646, #508)

- **Fixed:** in the protocol control-event collector, an event whose block was removed and then returned is recorded as observed again.
- **Fixed:** a failed read no longer leaves an old "monitored" state in place, and a contract listed twice is reported instead of reading as quiet.
- The collector is still switched off.
