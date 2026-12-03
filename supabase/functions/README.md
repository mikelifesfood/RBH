# Supabase Edge Functions

These files are source-control copies of the Edge Functions used by the current RBH Safety build.

## `notify-report`

New-report email notification through Brevo. Build 46 dynamically resolves every active Admin and Safety Manager in the report organization from `public.profiles`; `NOTIFY_TO` is no longer used. Build 53.1.8 sends the initial-intake notification as one shared message with all currently eligible Admin/Safety Manager recipients in the **To** line while preserving one audit event per intended user. Injury reports use a red-triangle high-priority subject treatment and add non-standard priority hints for mail clients that support them. Later workflow/responsibility emails remain individual. The deployment is triggered from Postgres/pg_net and uses `BREVO_API_KEY`, `MAIL_FROM_EMAIL`, `MAIL_FROM_NAME`, `WEBHOOK_SECRET`, `DASHBOARD_URL`, and `LOGO_URL`, plus Supabase's standard service-role environment variables.

## `send-action-assignment-email`

Authenticated transactional workflow notifications through Brevo. Build 46 supports Report Owner handoffs, the preserved future Investigator assignment, Corrective Action assignment, changes requested, the preserved optional Verification Owner assignment, and verification requests. RBH verification requests route to the current Report Owner, with an active Admin/Safety Manager fallback if ownership is unavailable.

## `translate-report`

Authenticated translation function used for viewer-language report/PDF presentation. Original report content remains unchanged.

## `admin-manage-user`

Authenticated Admin-only user-management function for role changes, activation/deactivation, password-reset delivery, and removal of login access. It validates the caller, organization, self-protection rules, and last-active-Admin protection before using trusted backend access. Build 52 updates the database profile-security guard so these approved service-role updates are not incorrectly rejected by the legacy trigger.

Do not commit secret values here. Deploy/update functions through the Supabase dashboard unless the project later adopts an automated deployment process.

## RBH paper report import

The mobile picker in `dashboard.html` is disabled by default. Signed-in Admins and Safety Managers can scan a JPEG or PNG original up to 10 MB. The dashboard keeps the original and extracted draft in memory. It sends a normalized JPEG for extraction and opens the existing `index.html` form inside the dashboard for review. The regular reporting form and translation endpoint keep their existing routes.

### Staging and release

1. Apply the paper extraction and submission migrations in order on an isolated Supabase environment with fictional users and reports. Verify the existing `submit_report` function, the private `report-attachments` bucket and the normal new-report notification trigger before applying them to RBH.
2. Deploy `extract-safety-report` and `submit-paper-report` with JWT verification. The functions also validate the caller and company. Reuse the existing `OPENAI_API_KEY` server-side. `OPENAI_PAPER_IMPORT_MODEL` defaults to `gpt-5-mini` and can select a compatible image-capable reasoning model with Structured Outputs. `RBH_PAPER_IMPORT_ORIGIN` defaults to `https://mikelifesfood.github.io`. Set the test origin in staging.
3. Deploy `cleanup-paper-imports` with gateway JWT verification off and set a distinct random `RBH_PAPER_CLEANUP_SECRET` of at least 32 characters. Configure the approved scheduler to send an hourly POST with that secret in the Bearer header. A successful run returns a count. Check scheduling before enabling extraction. The submitter can retry for 24 hours. Cleanup removes unlinked uploads after 25 hours and prunes unused scan metadata after 45 days. Completed reports and their originals remain subject to the normal reporting lifecycle.
4. Use fictional printed and handwritten reports in English and Spanish. Check actual camera and library files in installed iOS and Android PWAs. Verify existing notification delivery, exports, and the complete investigation and closure lifecycle on the isolated target. Confirm provider data processing terms, account retention and customer authorization before real employee reports enter the workflow. The extraction call disables response storage.
5. Review the approved test results and obtain production authorization. Apply the additive migrations and deploy the functions with `RBH_PAPER_IMPORT_ENABLED` off. Leave the dashboard flag off through initial checks. Enabling the dashboard requires a new production GitHub Pages build from `main`. After approval, enable the server and dashboard flags for the two pilot roles and monitor aggregate usage and redacted errors.

Default hard ceilings are 20 requests per user per UTC day, 100 per company per UTC month, and one active scan per user. `RBH_PAPER_IMPORT_DAILY_USER_LIMIT` and `RBH_PAPER_IMPORT_MONTHLY_ORG_LIMIT` can lower the ceilings. Each new retry consumes a slot. Replaying a request ID does not consume another slot. The OpenAI request has a 6,500 output-token cap. Use the approved project's pricing and fictional staging usage to confirm the pilot budget. Local provider fixtures incur no API cost.

If the release needs rollback, turn off the server flag first and restore the previous GitHub Pages commit or set `paperReportImportEnabled` to `false` in the next authorized build. Leave additive migrations and already submitted reports in place. Keep the cleanup schedule running and verify standard digital, QR, offline, translation and notification flows afterward.

### Local regression checks

- Run `node --test tests/*.test.*`.
- Run `deno test --allow-env tests/paper_import_edge_test.ts`. It uses fictional fixtures for authentication, extraction, attachment requests and cleanup.
- Run `python -m unittest discover -s tests -p 'test_staff_offline_browser.py'` with Playwright Chromium installed. The paper import cases cover mobile roles, direct digital navigation, review, failure and retry with the same import ID.
