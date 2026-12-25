## Unreleased — Look-through and wallet coverage never turn a gap into a zero (#815, #812)

Both screens use sample data and stay behind `pro_shell`, which is off.

- A wrapped position with no legs, no supply or no units used to read as a
  complete zero, or stop the page. It is now unresolved value with the reason.
  The same applies to more units than the wrapper issued, and to a kind of
  claim the trace does not know.
- A lending market where borrowing was found no longer reads as a true zero
  because a later check found no liquidations. Finding no liquidations alone
  says nothing about borrowing.
- A later partial or failed read keeps the last complete result with its date,
  and is shown beside it.
- Two dates can be compared as one behaviour only if the account type was
  known for the whole time.
