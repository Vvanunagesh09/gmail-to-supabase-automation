select
    gmail_message_id,
    to_char(min(received_at) at time zone 'Asia/Kolkata', 'YYYY-MM-DD HH24:MI:SS') as gmail_received_ist,
    count(distinct attachment_part_id) as files_imported,
    count(*) as rows_imported,
    round(extract(epoch from max(imported_at) - min(received_at)), 1) as seconds_to_finish,
    max(imported_at) - min(received_at) <= interval '5 minutes' as within_5_minutes
from public.offer_rows
group by gmail_message_id
order by min(received_at) desc, gmail_message_id desc;
