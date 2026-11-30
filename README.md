# Oracle free server

A GitHub Actions job that keeps asking Oracle Cloud for an **Always Free** Ampere server (2 OCPU / 12 GB, or 1 / 6)
until Oracle has room, then opens an issue with its address and turns itself off.

- `oci.mjs`: the script (Oracle's signed REST API, no SDK).
- `.github/workflows/oracle.yml`: runs every 30 minutes; each run keeps trying for ~54 minutes.

All account details are encrypted repository secrets: nothing secret is stored in this repository.
