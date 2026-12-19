# Intelligence D1 migrations

This directory holds the migrations of the intelligence D1 database (`INTEL_DB`). Its schema is owned by INT-019 (#1087). It is deliberately separate from the production `migrations/`, which belong to `HEALTH_DB`.

The INT-019 (#1087) and INT-021 (#1089) migrations live here (`NNNN_name.sql`); `tools/intel/contracts/d1-schema.v1.json` records their checksums. Nothing here is ever applied to a remote database without the designated owner's approval.
