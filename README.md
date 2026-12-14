# Gmail-to-Supabase Automation

Google Apps Script checks a dedicated Gmail inbox every minute. It reads Excel attachments, converts them to temporary Google Sheets, maps the offer columns by header, and inserts rows into Supabase. Messages whose attachments all match previously registered files receive `Excel-Duplicate`. A message with at least one accepted workbook receives `Excel-Imported`.

The original timed test imported **1,216 rows in 55.5 seconds**. A separate synthetic test imported **15 rows in 85.2 seconds**. Resending those three synthetic files after adding duplicate detection skipped all three and inserted zero rows.

## Deploy

1. [Create a Gmail account](https://accounts.google.com/signup) for the assessment. [Sign up for Supabase](https://supabase.com/dashboard/sign-up) and create a project on the [Free plan](https://supabase.com/pricing). Complete any account verification in the provider's own interface.
2. Open the Supabase project's **SQL Editor**. Run [schema.sql](schema.sql), then run [duplicate-files.sql](duplicate-files.sql) in a new query. Copy the project's URL from **Connect** and create or copy an `sb_secret_…` key from **Settings → API Keys**. [Supabase API key guide](https://supabase.com/docs/guides/getting-started/api-keys)
3. While signed in to the assessment Gmail account, open [Google Apps Script](https://script.google.com/home) and create a standalone project named **Gmail to Supabase**.
4. Open **Project Settings** and enable **Show "appsscript.json" manifest file in editor**. Back in the editor, replace the manifest with [appsscript.json](appsscript.json) and save. The manifest selects the V8 runtime and enables the Gmail, Drive and Sheets advanced services. Then replace the contents of the default `Code.gs` with [Code.gs](Code.gs) and save again. [Google advanced services guide](https://developers.google.com/apps-script/guides/services/advanced)
5. In **Project Settings → Script properties**, add `SUPABASE_URL` (the `https://…supabase.co` project URL) and `SUPABASE_SECRET_KEY` (the `sb_secret_…` value). Keep the project private and enter the key directly in Script Properties.
6. Select `installAutomation` in the editor's function dropdown and click **Run**. Review and grant access using the assessment Gmail account. Check for **Inbox polling installed.** in the execution log and confirm that **Triggers** shows one time-driven trigger for `pollInbox`. Running the installer again preserves the original start time and checks for an existing trigger.

## Run the demo

1. Open the assessment inbox, Apps Script **Executions**, and the Supabase **SQL Editor**. For a fresh import demo, use workbooks with file contents the upgraded importer has never registered. Send them from a second mailbox with a unique subject such as **Assessment live test**.
2. Wait for the time-driven execution. Refresh Gmail for the **Excel-Imported** label and Supabase for the inserted rows. Let the scheduled trigger do the import so the timing reflects the automation.
3. Run this query in Supabase. Match the newest message ID and filename rows to your test. `within_5_minutes` must be true for each attachment.

```sql
select
    gmail_message_id,
    attachment_name,
    count(*) as row_count,
    count(*) filter (where brand is null) as missing_brand,
    count(*) filter (where quantity is null) as missing_quantity,
    min(received_at) as gmail_received_at,
    max(imported_at) as last_row_inserted_at,
    round(extract(epoch from (max(imported_at) - min(received_at))), 1) as seconds_to_finish,
    max(imported_at) - min(received_at) <= interval '5 minutes' as within_5_minutes
from public.offer_rows
group by gmail_message_id, attachment_part_id, attachment_name
order by gmail_received_at desc, attachment_name
limit 30;
```

| Attachment | Expected rows | Missing Brand | Missing Quantity |
| --- | ---: | ---: | ---: |
| S Offer 1.xlsx | 217 | 0 | 0 |
| S Offer 2.xlsx | 927 | 927 | 0 |
| S Offer 3.xlsx | 72 | 0 | 72 |
| **Total** | **1,216** | **927** | **72** |

The repository includes [three synthetic workbooks](synthetic-test-data) for a public demo. They contain **6**, **4**, and **5** rows respectively. The second workbook omits Brand and the third omits Quantity.

For a history view, open a new SQL Editor query, paste [import-history.sql](import-history.sql), and save it as **Import History**. It shows recorded inserts by email, newest first, with the Gmail receipt time in India Standard Time. For a duplicate-only email, show the **Excel-Duplicate** label and the matching Apps Script execution log.

For a CSV of product rows across emails, run [export-all-offers.sql](export-all-offers.sql) and choose **Export → CSV** in the results. It keeps one copy of workbooks with identical stored rows, including repeated imports from before the fingerprint upgrade. The query uses an explicit 10,000-row limit for the demo. Increase it before exporting a larger result.

## Upgrade an existing installation and test duplicates

1. In Supabase **SQL Editor**, run [duplicate-files.sql](duplicate-files.sql). Your existing `offer_rows` history remains available.
2. Replace the Apps Script editor's `Code.gs` with [Code.gs](Code.gs), save it, and run `installAutomation` once. The installer checks access to the new table and creates the **Excel-Duplicate** label.
3. To register a previously imported file without adding rows, choose its **original email** under **Excel-Imported**, leave it in the inbox, and remove only the **Excel-Imported** label. The next poll registers the file fingerprints and restores the label. Use one original email containing all files you want to register. The history recorded before the upgrade does not contain attachment fingerprints.
4. After the registration run finishes, send the same copies from another mailbox under a fresh subject. Gmail should show the new email under **Excel-Duplicate**, and the execution log should report zero inserted rows. Renaming a file keeps the same fingerprint when its bytes stay identical. Editing or resaving the workbook can change its fingerprint.

For a retry demo, remove **Excel-Imported** from the same test message while keeping it in the inbox. The next run reapplies the label and preserves the original counts and insert times.

## Technical discussion

- **Timing** — Gmail's internal receipt timestamp is stored on every row. PostgreSQL supplies the insert timestamp. The query measures receipt to the last insert timestamp for each attachment. Apps Script supports a one-minute interval and is subject to scheduling delays and quotas. Measure live performance before the interview. [Google trigger guide](https://developers.google.com/apps-script/guides/triggers/installable) · [Google quotas](https://developers.google.com/apps-script/guides/services/quotas)
- **Data model** — On each populated worksheet the first nonblank row is the header. EAN, Description and Price (EUR) are required. Brand and Quantity are optional. Blank rows are skipped. Store EANs as text in the source to preserve leading zeros. PostgreSQL stores prices to two decimal places. The script handles `.xlsx` and `.xls` attachments. The three assessment samples are `.xlsx`.
- **Retries and duplicates** — The database row key combines Gmail message ID, attachment part, worksheet name and source row number. The importer also hashes each attachment's bytes using SHA-256. PostgreSQL records the file's unique fingerprint and inserts that workbook's rows in a single transaction. A failed transaction can be retried, and a second email with the same bytes inserts zero rows for that file. A mixed email still imports its new workbooks.
- **Inbox scope and access** — The importer checks inbox messages from installation time onward. It uses message-level Gmail labels, so messages in the same conversation are handled separately. The Apps Script key stays on the server. The table has row-level security enabled and grants no access to public API roles.

## Diagnose a failed run

Open **Executions** in Apps Script and look for the Gmail message ID. Validation errors add **Excel-Needs-Review**. Send a corrected workbook in a new email. A temporary Google or Supabase error leaves the message eligible for another poll. Leave the message in the inbox until it has been imported.

If the installer reports HTTP 401 or 403, check the project URL, secret key, and whether the schema ran in that same project. For HTTP 404, check that the Data API is enabled, the table exists, and the `public` schema is exposed. Open the Supabase dashboard and restore the project if its Free instance has paused. Keep the secret key only in Apps Script Script Properties — never commit it to this repository or share it in screenshots.

## Limitations & roadmap

- **Inbox scope:** only inbox messages from installation time onward are checked, using message-level Gmail labels; older mail and other folders are not imported. Next: an optional backfill mode with an explicit date range.
- **Workbook shape:** only `.xlsx` and `.xls` attachments are handled, and each populated worksheet needs a header row with EAN, Description and Price (EUR) (Brand and Quantity are optional). Next: header-alias mapping so renamed columns still import.
- **Polling, not push:** Apps Script time-driven triggers run at a one-minute interval and are subject to scheduling delays and quotas, so import latency is best-effort. Next: log poll-to-import latency per message and alert on repeated failures.
- **Duplicate detection is byte-exact:** SHA-256 fingerprinting catches identical files even when renamed, but editing or resaving a workbook changes its fingerprint and it can import again. Next: row-level content hashing to catch re-saved duplicates.
- **No automated tests yet:** header mapping and duplicate logic are verified with the synthetic workbooks in `synthetic-test-data/`. Next: extract the pure parsing/mapping functions and add unit tests plus CI.

## Author

**Divya Anu Sri Valavala** — AI & Automation Engineer in Dubai, Master of Applied AI student at the University of Wollongong in Dubai. Portfolio: https://divyavalavalapportfolio.netlify.app
