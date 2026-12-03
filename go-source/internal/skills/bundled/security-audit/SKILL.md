---
name: security-audit
description: Perform a defensive, read-only security review of a repository or diff. Map trust boundaries, inspect security controls in source, prioritize evidence-backed findings, and recommend specific fixes and regression coverage.
license: MIT
---

# Security Audit

This source-review adaptation of Cloudflare's `security-audit-skill` uses its coverage-led review, independent verification of source claims, and separation of evidence from severity.

## Scope

For focused questions, inspect the relevant code and answer directly. For an explicit audit, record the repository, revision, whether the worktree is dirty, areas in scope, exclusions, and output destination. Keep the target read-only. When a report is requested, write it outside the target unless the user specifies another destination.

Gather evidence from source, configuration, documentation, and existing test assertions. Keep the review static: do not probe running services, reproduce vulnerabilities, construct proof-of-concept inputs, or automate offensive testing. Record any conclusion that depends on runtime behavior or external configuration as needing validation.

## Review workflow

1. **Map the system.** Identify entry points, identities, protected resources, trust boundaries, and control owners. Note dependencies on deployment settings or infrastructure outside the repository.
2. **Track coverage.** List the in-scope boundary and control combinations, with status and source evidence. Prioritize authentication, authorization, tenant isolation, secret handling, validation at trust boundaries, unsafe defaults, and resource limits where applicable. If using a previous review, verify the relevant source before carrying its findings forward. Record skipped areas and why.
3. **Trace candidate findings.** Identify the affected principal or resource, the expected security invariant, where it should be enforced, and what the implementation guarantees. Check callers, middleware, alternate paths, schema constraints, and tests. Distinguish a missing control from a redundant control enforced elsewhere.
4. **Recheck the evidence.** Read the relevant source again with the strongest plausible alternative explanation in mind. Ask a separate reviewer to check disputed source claims if available. Consolidate duplicate root causes and distinguish source-confirmed defects, findings needing validation, and rejected candidates. State the exact missing fact for each unconfirmed conclusion.
5. **Report and recommend fixes.** Lead with the highest-priority source-confirmed findings, then report uncertainties and coverage limits. For each finding include the violated invariant, affected resource or principal, impact and prerequisites, `path:line` references, the smallest effective fix, and the property a regression test should assert. Assign severity only to source-confirmed findings and ground it in the supported impact. Distinguish tests read from tests executed.
