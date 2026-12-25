## Unreleased — Subject search finds issuers by name and addresses on any chain (#1639, #536, #157)

- **Address:** an address without a chain was tried on six chains, one request
  each, so an asset on any other chain was "not found". It is now looked up on
  every EVM chain in the directory, once per token standard, and the result
  names the chains that use it. NFT contracts are found too.
- **Name:** an issuer, custodian or protocol is found by its exact name.
  Before, an issuer was found only by its identifier, a protocol not at all.
- No API change: `GET /api/v1/resolve` already answered both. The field is
  shown only while `research_entry` is on.
