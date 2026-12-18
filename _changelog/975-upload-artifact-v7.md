## Unreleased — Workflows: upload-artifact v7 in the Pages workflow (#975, #574)

- pages.yml's five uploads move from upload-artifact v4 (Node 20) to v7.0.2
  (Node 24), matching the other workflows and its download-artifact v8 pair.
  Uploads stay zipped and still report the artifact id that the credentialed
  jobs check before uploading to Cloudflare.
