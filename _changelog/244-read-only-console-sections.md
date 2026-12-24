## Unreleased — Read-only console sections for nodes, models, incidents and the asset universe (#244, #241)

- The console sections for nodes, model versions, incident and rollback history, and the asset universe now have routes and pages. Before, their code existed but nothing answered.
- They only read. Each needs its own permission, and the auditor role can see all of them.
- The incident history reads the newest 2,000 audit entries and says when older ones are left out.
- Off until `ADMIN_CONSOLE_READS_ENABLED` is `"true"`.
