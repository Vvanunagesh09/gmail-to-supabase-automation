-- Export the result as CSV from the Supabase SQL Editor.
with workbooks as (
    select
        gmail_message_id,
        attachment_part_id,
        min(received_at) as received_at,
        jsonb_agg(
            jsonb_build_array(
                sheet_name, source_row, ean, brand, description, quantity, price_eur
            )
            order by sheet_name, source_row
        ) as workbook_rows
    from public.offer_rows
    group by gmail_message_id, attachment_part_id
),
ranked as (
    select
        gmail_message_id,
        attachment_part_id,
        row_number() over (
            partition by workbook_rows
            order by received_at, gmail_message_id, attachment_part_id
        ) as copy_number
    from workbooks
)
select
    r.attachment_name,
    r.sheet_name,
    r.source_row,
    r.ean,
    r.brand,
    r.description,
    r.quantity,
    r.price_eur,
    r.received_at
from ranked w
join public.offer_rows r using (gmail_message_id, attachment_part_id)
where w.copy_number = 1
order by r.received_at, r.attachment_name, r.sheet_name, r.source_row,
    r.gmail_message_id, r.attachment_part_id
limit 10000;
