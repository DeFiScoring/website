## Unreleased — The wallet scanner says when it did not read the whole history (#1793, #124)

- The scanner reads the newest 100 transactions and 100 token transfers on each network. A busier wallet was reported as fully scanned.
- Now the result is marked partial, names the network, and says that older transactions were not checked. It no longer says "all" protocols for such a wallet.
