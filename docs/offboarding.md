# Offboarding checklist

Use this checklist for manual cases and until the controls have been verified in the target environment. A case is not permission to delete anything outside its verified scope. Keep evidence in the restricted case system, not in code, logs or screenshots.

## Former members

1. For ordinary removal, use Settings → Members. Transfer responsibilities, confirm access is blocked, and review open workflows with an active admin. Replace undecided approvers. Re-invite to reactivate; there is no erasure timer.
2. For an individual request, verify the requester. Uprevit handles account data; forward workspace instructions to the customer's controller. Track the response deadline (30 days or earlier if applicable). Check holds and required attribution. Handle internal operators separately; transfer platform responsibilities and revoke their platform access before any account action.
3. For workspace data, have a workspace admin select the removed member and confirm name and email. An independent platform operator must verify the identity, removal, case, prior logins and retention basis. Never look up a deletion target solely by email. Stop on ambiguous, shared or reactivated identities. For a shared identity, isolate the membership and arrange a verified unlink; never delete the shared account.
4. Check free text, existing exports, support conversations, historic aliases and attachments separately. Do not rewrite authored content blindly. Document exceptions and obtain instructions. Enter a restricted case ID only when retaining historical names is justified. Verify the resulting redaction, login removal, avatar and analytics deletion, and record what remains and why.

## Contract end

1. Verify the workspace ID, environment, customer authority and effective date. Record **Contract ended on**. Confirm access is blocked; suspension or trial expiry alone is not termination.
2. Accept requests for 45 days from that date. Record **Requested** in Platform admin → Workspace → Offboarding. Through authorized operations, assemble the requested product Excel/PDF, audit CSV and original source files for this workspace only. Verify totals, split large exports, deliver securely to the verified recipient and record **Delivered**. Never reopen tenant access for delivery.
3. Check outstanding obligations, holds and backup rotation. Escalate unresolved deliveries or holds before the 90-day deadline. Only record an early-deletion case ID after verifying written customer instructions. Allow issued upload links to expire.
4. Preview counts. Independently reconcile member IDs, Cognito subjects, PostHog persons, Mongo records, uploads, pending and legacy files, support images, exports and all object versions. Unscoped objects require evidence of exclusive ownership before manual cleanup. Do not guess based on a filename. Stop if inventory changes.
5. An authorized operator outside the customer workspace verifies the scope, date, evidence and preview and confirms the exact workspace name twice: a first approval, then a final approval at least 24 hours later. A second operator may give the final approval at any time. Preserve necessary tax and billing records under their own schedule. For manual work follow the same review and inventory, removing external data before its identifying records.
6. Finish within **90 days of contract end**, not 90 days after export. Verify each store and the platform audit receipt. Review failed jobs before resuming; never mark a partial deletion complete. Confirm downstream event cleanup separately. Keep protected backups on their rotation and reapply erasures before restoring access.

## Configuration and verification

- Set `OffboardingPosthogProject` to the matching US project ID. Store a scoped personal API key for person lookup and deletion in SSM SecureString `/<stack-name>/offboarding/posthog-key`. Do not reuse the public ingestion token. [PostHog storage and deletion](https://posthog.com/docs/privacy/data-storage) distinguishes person removal from asynchronous event deletion.
- Keep a one-day expiration rule and a one-day incomplete multipart abort rule on the exports bucket. Lifecycle timing is not guaranteed, so verify removal. Member erasure removes only exports whose job record still exists. Erasure can run one hour after removal, once issued upload links have expired.
- Configure `MonitoringAlertEmail` and confirm the alarm subscription. Review the platform queue daily, including blocked cases, export requests and approaching deadlines. A scheduled job prepares previews and processes approvals. A failed or expired worker lease is not proof of deletion.
- Before production, verify on synthetic tenants: same-name members, changed and reused emails, reactivation, viewer and self-approval rejection, the 24-hour final approval, legal holds, export boundaries, versioned files, interrupted runs, permission failures, and isolation of a second tenant. Verify protected records, the audit receipt and rollback of access restrictions when correcting a date before deletion.
