# 0036: The harness's own tools are ungated

Accepted 2026-11-10. [ADR 0077](0077-shared-capabilities-after-admission.md) supersedes the product consent policy.

## Decision

Pea uses the harness's native shell and file tools without a product approval step. Confirm the exact target before editing a user file. Use host commands for Revit and product state changes. Direct shell effects fall outside host receipts and Stop.
