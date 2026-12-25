# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.16.5] - 2026-12-25

### Updated

- Bumped package and lockfile versions to `0.16.5` to match the UI release.
- Set an explicit list of writable attributes in the Cognito client sync script.

### Fixed

- Kept removed members inactive until an admin invites them again.

## [0.16.4] - 2026-12-25

### Updated

- Bumped package and lockfile versions to `0.16.4` to match the UI release. The API is unchanged.

## [0.16.3] - 2026-12-24

### Updated

- Bumped package and lockfile versions to `0.16.3` to match the UI release. The API is unchanged.

## [0.16.2] - 2026-12-24

### Updated

- Bumped package and lockfile versions to `0.16.2` to match the UI hotfix. The API is unchanged.

## [0.16.1] - 2026-12-24

### Updated

- Bumped package and lockfile versions to `0.16.1` to match the UI hotfix. The API is unchanged.

## [0.16.0] - 2026-12-24

### Updated

- Added a database index check on prod and demo to the release steps in the README.
- Bumped package and lockfile versions to `0.16.0`. The API is unchanged.

## [0.15.0] - 2026-12-22

### Added

- Added a 30-day restore for deleted source files and folders. Deleted items are listed with who deleted them and the days left, and a restore brings a folder back with everything that was deleted with it.
- Added a daily job that permanently removes source files after the restore window. It skips workspaces on a legal hold, files that are still in use and folders linked to a product version that is in review, released or obsolete.
- Added a database index for deleted source files to `npm --prefix src run ensure:core-indexes`.

### Updated

- Recently deleted source files no longer count toward storage and are left out of workspace exports. Workspace offboarding still removes them.
- Bumped package and lockfile versions to `0.15.0`.

### Fixed

- Kept images whose file name doesn't match their real format, such as a PNG named `.jpg`. The upload check used to delete them about an hour after upload. It now also keeps any file that is still in use.
- Cleared the saved callouts when label artwork is replaced or removed, so PDF exports no longer show the old artwork.
- Blocked deleting source files and folders linked to a product version that is in review, released or obsolete. The message names the product.

## [0.14.0] - 2026-12-22

### Added

- Added full workspace exports. Admins, and platform admins during offboarding, can request reports, the audit log and uploaded files as ZIP downloads. Workspace exports are free and stay available for 24 hours after the request.
- Added a workspace pause for workspaces with a linked subscription. The pause starts at the end of the billing month, keeps the workspace read-only and stops seat charges until an admin resumes it.
- Added a daily storage reading for each workspace, an alarm for failed readings and `npm --prefix src run clear:unsynced-upload-usage`.

### Updated

- Changed storage billing and limits from the amount uploaded each month to the files currently stored. Chargebee now receives `storage_gb_month` instead of `uploads`.
- Made audit log CSV exports free. They no longer count toward the export limit.
- Documented the one-day cleanup rules for the exports bucket and the rule against deleting branches.
- Bumped package and lockfile versions to `0.14.0`.

### Fixed

- Kept workspace exports running when a file is deleted or replaced during the export, and listed deleted files in `export-notes.txt`.
- Kept expired workspace exports from being marked as delivered or announced by email.
- Rechecked workspace access before queuing an audit log export.
- Removed unused logo uploads left behind when a new workspace is created.

## [0.13.0] - 2026-12-18

### Added

- Added former member erasure requests and workspace offboarding with contract dates, export tracking, deletion previews and approvals.
- Added threaded replies to workflow discussions, analytics KPI context and drill-down filters.
- Added automatic Cognito managed login and email template sync after deployment, plus a separate refresh token rotation script.

### Updated

- Switched billing to monthly only, sent upload usage to Chargebee in GB and improved retries for late usage events.
- Redesigned PDF and Excel exports and hid internal workbook metadata.
- Updated dependencies, added dependency audits and SAM validation to pull requests, and bumped package and lockfile versions to `0.13.0`.

### Fixed

- Kept dashboard activity tied to the department and project at the time of each event.
- Shared in-progress MongoDB connections across concurrent requests and improved health check diagnostics.
- Fixed restoring a contract date from Chargebee turning off paid SSO and ignoring seat changes, and rolled back the billing update when the workspace changes during the restore.
- Kept usage events that need manual correction out of bulk Chargebee retries, including after a subscription is linked. Retry them one at a time instead.
- Stopped usage events without a billing account from blocking scheduled Chargebee retries; they now need manual correction.
- Stopped workspace deletion from starting if membership changed after the preview was approved.

### Removed

- Removed yearly and legacy Chargebee add-on price parameters. Use the monthly seat, Approver and SSO item price IDs.
- Removed `POST /reports/export/pdf` and `POST /reports/export/excel` in favor of queued exports at `POST /reports/exports`.

## [0.12.0] - 2026-12-01

### Added

- Added `GET /global-search?q=` that returns up to five active products, projects, departments, and workflows from the caller's workspace, backed by Atlas Search indexes created with `npm --prefix src run ensure:search-indexes`.
- Added Approver and Manager workspace member access, member access dry-run validation, and a separate Approver seat limit (`usageLimits.approverSeats`), mirrored from the Chargebee Approver seat add-on set by `CHARGEBEE_APPROVER_SEAT_ADDON_ITEM_PRICE_ID_MONTHLY` and `CHARGEBEE_APPROVER_SEAT_ADDON_ITEM_PRICE_ID_YEARLY`.
- Added platform-admin `POST /platform-admin/workspaces/{workspaceId}/invoices/{invoiceId}/record-payment` to record an offline bank transfer for the amount due on a Chargebee invoice, audited as `billing.invoice.record_payment`.
- Added workspace audit trail APIs and data retention policies (`npm --prefix src run migrate:retention-indexes`).
- Added saved report queries, expanded report filter fields and operators, and multi-sheet workbook and S3 image presence filtering in report queries.
- Added the Export Jobs module, workbook tab exports, product capabilities, product tab registry, docs chat quota enforcement, and dashboard monthly deltas and review metrics.
- Added the public contact form submission endpoint with Cloudflare Turnstile verification and rate limiting, plus reply-to and structured fields in the SES email utility.
- Added blog newsletter subscriptions with double opt-in, unsubscribe, and an SES broadcast pipeline (`npm --prefix src run newsletter:send-blog`).
- Added backend unit tests to the CI deployment workflow.

### Updated

- Upgraded the Lambda runtime to Node.js 24, upgraded vulnerable backend dependencies, and switched SAM builds to parallel non-container makefile bundling.
- Seat limits are checked per Seat Class: Admins and Users use Full seats, Approvers use Approver seats, and Manager-only members are free. Activations are checked again after saving and rolled back if they go over the limit.
- `usage.activeSeats` now counts Full seats only, and `usage.seatClasses` returns active members per Seat Class.
- Billing details, invoice, and invoice PDF endpoints require Manager access, and workspace admins can grant or remove Manager access on an Admin.
- `POST /products/import/check` takes `projects` (names or project numbers) and matches each to an existing project by project number, then by name.
- Redesigned product and report PDF/Excel exports, bound upload content types and server-enforced upload sizes, and migrated legacy external product images into tenant uploads (`npm --prefix src run migrate:legacy-product-images`).
- Hardened API access control, per-route rate limiting, Chargebee webhooks, atomic daily invite reservations, upload verification metering, and tenant-scoped queries.
- Improved backend list performance, deduplicated product lists, and improved billing webhook reliability and past-due/overdue invoice handling.
- Updated package and lockfile versions to `0.12.0`.

### Removed

- Removed automatic department and project creation from `POST /products/import`; every imported product now requires the `project_id` of an existing project.
- Removed manual `approverSeats` updates from the platform-admin billing account endpoint; `approverSeats` is mirrored from Chargebee.

## [0.11.0] - 2026-11-03

### Added

- Added admin-only `POST /products/import/check` to find used plan numbers, existing departments and projects, and taken project numbers before a template import.
- Added admin-only `POST /products/import` to create Draft products in batches of up to 50, creating missing departments and projects by name with audit events.
- Added the `review-outputs.approval-workflows` documentation video key.
- Added PostHog error tracking for API and job errors logged with `logError`, sending only user and workspace IDs with emails, quoted values and JSON parse input removed, enabled by the `PosthogProjectToken` parameter.

### Updated

- Invalid or expired login tokens are logged as warnings instead of errors.
- Paged analytics drill-down products and return their total count. Requests without `page` or `limit` still return up to 500 products.

### Fixed

- Fixed analytics drill-down products to honor the requested sort order.
- Fixed onboarding to check the workspace logo before creating a workspace and on retries, with a clear error when it is unavailable.

## [0.10.1] - 2026-10-31

### Fixed

- Fixed `ensure:core-indexes` failing on databases where a collection does not exist yet; it now creates those indexes and their collections.


## [0.10.0] - 2026-10-31

### Added

- Added analytics APIs for the product pipeline, due-date calendar, created vs released, pending approvals, incomplete tabs, departments, and summary tiles, with date range, department, and project filters.
- Added an analytics drill-down API that lists the products behind each chart segment.
- Added multi-sheet workbook exports that keep sheet names, order, formatting, and sizing in Excel and PDF.
- Added the `ensure:core-indexes` script for common workspace query indexes.
- Added the `migrate:bookmarks-latest-version` script that moves existing bookmarks to the latest product version.
- Added documentation video keys for Workspace, Operational Parameters, Notifications, Exports, Archives, Reports, Source Files, and Bookmarks.

### Updated

- Sped up product, product list, version, and dashboard responses by leaving out content they do not use and reusing the token verifier across calls.
- Gzipped API responses over 1 KB and raised Lambda memory to 512 MB.
- Moved product bookmarks to the new version when a version is created.
- Applied product team changes only to the latest version and returned each member's status.
- Pointed getting started, product, and redlines documentation videos at refreshed recordings.

### Fixed

- Fixed dashboard Total Products to count only the latest version of each product.
- Bound workspace onboarding to the verified caller and resumed interrupted provisioning.


## [0.9.1] - 2026-10-17

### Added

- Added an API health endpoint that checks database connectivity.
- Added optional CloudWatch alarms and email alerts for API errors, export queue delays, export failures, and billing usage sync issues.
- Added an optional Better Stack heartbeat for the scheduled billing usage retry job.

### Fixed

- Recorded terminal export failure metrics before saving the failed job status.

## [0.9.0] - 2026-10-15

### Added

- Added private PostHog Support APIs for conversations, replies, and screenshot attachments, with per-user upload quotas.
- Added the workspace session replay setting.

### Fixed

- Fixed product exports to include bookmarked versions by default.

## [0.8.0] - 2026-10-10

### Added

- Added approval workflow APIs for multi-product drafts, readiness checks, approver assignments, start, decisions, automatic or Initiator-controlled completion, rejection, cancellation, and release history.
- Added scoped change requests and discussions with image attachments, change notices, and Approve again for products edited during review.
- Added approver replacement, unavailable-assignment handling, and manual reminders.
- Added advanced workflow search with up to 10 AND/OR conditions.
- Added Product Owners and Contributors, product-team management, and backend edit-permission enforcement.
- Added in-app and email notifications for product-team and workflow activity, with notification listing and read controls.
- Added the released version and active workflow to product list and product detail responses.
- Added product lifecycle migration and Product Owner backfill scripts with dry-run support, and a guarded `migrate:workflow-release` command that runs both on prod or demo.
- Added a Unit field to user profiles and Print Direction to label components and exports.

### Updated

- Updated the product lifecycle to Draft, Submitted, In Review, Released, and Obsolete, with archiving tracked separately. Submit now marks a version Submitted; workflows release it.
- Updated product exports to include Print Direction and standard symbol images.
- Updated release guidance for the matching `0.8.0` Beta app.
- Updated package and lockfile versions to `0.8.0`.

### Fixed

- Fixed PDF and Excel exports of product data grids saved through the workbook update actions.
- Fixed product ownership reassignment across versions when a workspace member is removed.
- Fixed notification sort order and added an index for newest-first listing.
- Fixed workflow image attachment limits across existing and newly attached images.
- Fixed deployment parameter quoting so the email sender name is preserved.
- Fixed approvers recording a decision while being removed from the Product Team or workspace.
- Fixed change notice emails from product tab saves being rejected for missing SES permission.

### Removed

- Removed the per-workspace approval workflows switch and direct release on submit.

## [0.7.0] - 2026-09-27

### Added

- Added department, project, and product description filters to report queries and exports.
- Added the linked product to the current source folder response, resolved through parent folders.

### Updated

- Updated the Basic UDI-DI label to Basic UDI in product and report exports.
- Updated package versions to `0.7.0`.

### Fixed

- Fixed duplicate compliance standards being added to a product or created by renaming a standard.
- Fixed Cognito status not updating when an invited user completes onboarding.

## [0.6.0] - 2026-07-29

### Added

- Added dashboard activity statistics API for recent workspace activity on the revamped dashboard.
- Added get-all bookmarked products API to support the products bookmarked tab.
- Added source folder file counts on bookmark and source file folder retrieval responses.
- Added richer audit logging for source file and folder operations with product linkage details.
- Added user profile avatars on audit log entries.

### Updated

- Updated dashboard stats API to include archived department, project, and product counts.
- Updated TypeScript version and related build configuration.
- Updated package versions to `0.6.0`.

### Fixed

- Fixed bookmark filtering and dashboard activity stats edge cases.
- Fixed an unused import that blocked deploy lint for source file creation.

## [0.5.1] - 2026-06-21

### Fixed

- Added `cognito-idp:AdminGetUser` IAM permission for Cognito user invite and management Lambdas.

### Updated

- Updated package versions to `0.5.1`.

## [0.5.0] - 2026-06-19

### Added

- Added workspace tenancy enforcement across critical list, create, and resource-by-id API handlers.
- Added platform operator APIs and SAM routes for workspace administration.
- Added billing domain model with workspace and platform-admin billing HTTP APIs.
- Added Chargebee integration with usage sync, webhooks, invoice detail, and PDF download APIs.
- Added soft user removal, member reactivation, and workspace access freeze enforcement.
- Added CloudFront signed URL delivery for documentation videos with S3 fallback.
- Added billing backfill scripts and npm targets for usage data migration.

### Updated

- Updated usage enforcement to meter uploads, seats, and queued exports with live usage limits.
- Updated CloudFront signing key loading from SSM Parameter Store at runtime.
- Updated package versions to `0.5.0`.

### Fixed

- Fixed Chargebee webhook retry behavior, subscription mirroring, and past due sync.
- Fixed Cognito rollback on failed user reactivation and seat overage scenarios.
- Fixed SAM deploy CI parameter override handling for empty CloudFormation values.
- Fixed tenant validation for invalid workspace IDs and scoped S3 GET key checks.

## [0.4.0] - 2026-05-28

### Added

- Added signed URL API and S3 seed assets for documentation walkthrough videos.
- Added unit test coverage for list queries, exports, and product helpers.

### Updated

- Updated root `npm run dev` workflow for live SAM cloud sync with improved package scripts and dependencies.
- Updated package versions to `0.4.0`.

### Fixed

- Fixed documentation video key allowlist validation using `Object.hasOwn` for compatibility.
- Fixed documentation video key type check compatibility.
- Fixed SAM infrastructure dev scripts from PR review feedback.

## [0.3.0] - 2026-05-23

### Added

- Added shared list query parsing and a MongoDB filter builder for paginated workspace APIs.
- Added list query support to departments, projects, and products handlers.
- Added pagination, sorting, and filtering to the workspace users endpoint.

### Updated

- Updated department retrieval to run related lookups concurrently with `Promise.all`.
- Updated TypeScript build config to ignore TypeScript 6 deprecations during compilation.
- Updated package versions to `0.3.0`.

### Fixed

- Fixed legacy audit action determination logic for product data changes.
- Fixed project list sorting to support workspace table header sort fields.
- Fixed archive list sorting for departments and products, including `users` and `actionBy` mappings.
- Fixed workspace list status filtering so `statusValues` stays aligned with `filter.status`.

## [0.2.0] - 2026-05-04

### Added
- Standard symbols library API with authenticated `/standard-symbols` access and signed image URLs.
- Standard symbols data model, seed script, manifest, and image contact sheet for populating the standard symbol library.
- Product Symbols & Graphics support for adding standard symbols with duplicate detection, standard reference tracking, and default `text_present` handling.
- Product Information fields for Class of Device and Basic UDI-DI, including product defaults, update support, reports exports, and product PDF/Excel exports.
- Workspace-, product-, source-file-, and pending-owner-scoped S3 upload key paths for better asset organization and ownership.
- Root `npm run dev` workflow for live SAM cloud sync with `sam sync --watch --build-in-source`.
- Demo branch deployment support in GitHub Actions using the `demo` GitHub environment variables.

### Updated
- Product data update auditing to include the new Product Information fields and standard symbol additions.
- Product data reads to sign standard symbol images from the standard symbols bucket while continuing to sign uploaded product assets from the uploads bucket.
- Workspace admin onboarding to normalize admin emails, derive a better admin name fallback, and move pending workspace logo uploads into the created workspace path.
- Workspace model and onboarding flow so `companyId` is optional instead of required.
- SAM template and environment examples to include the standard symbols bucket and related Lambda permissions.
- Local SAM build guidance and scripts to use `--build-in-source` where needed.

### Fixed
- Standard symbol signing and duplicate handling when adding library symbols to products.
- Standard symbol add flow so missing `text_present` values default safely.
- Product custom field updates so existing field IDs and `parent_id` values are preserved instead of creating replacement fields.
- Label component validation and updates so descriptions can remain optional on partial updates.
- Label tag updates so descriptions are only changed when provided.
- Product status authorization so completed products can be submitted by non-admin users while admin-only status changes remain protected.
- Symbols & Graphics updates so replacing a standard symbol image clears standard-symbol metadata.

### Removed
- SAM Application Insights resources from the backend template.
- Automatic deletion of replaced product asset S3 objects during product data updates.
- Obsolete local product export testing notes.

## [0.1.0] - 2026-04-03

### Added
- Initial production release of the Uprevit backend.
- AWS SAM deployment workflow via GitHub Actions for develop, stage, and prod environments.
- Cognito-based token validation for protected API endpoints.
- MongoDB-backed APIs for core onboarding, workspace, department, project, product, source file, bookmark, report, and export flows.
- S3-backed file storage and export download support.
- SQS-backed export job processing.
