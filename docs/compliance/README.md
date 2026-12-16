---
title: Compliance documents (local only)
status: current
last_verified: 2026-10-26
answers: Where the compliance records are, and why this directory still exists in the repository.
---

# Compliance documents

The compliance records for this system (control status, requirements, exceptions,
content audits, vendor terms and incident records) are held locally by the owner
and are not published in this repository. Ask the owner for access.

This directory stays in the repository because the service images copy it
(`COPY docs/compliance` in the api, mcp and worker Dockerfiles). With
`COMPLIANCE_MODE=strict`, the service refuses to boot unless a
`vendor-dpa-<vendor>.md` file is present here; supply it at deploy time.
