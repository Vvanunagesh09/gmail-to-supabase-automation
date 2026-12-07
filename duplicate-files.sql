begin;

create table if not exists public.offer_file_imports (
    file_sha256 text primary key check (file_sha256 ~ '^[0-9a-f]{64}$'),
    gmail_message_id text not null,
    attachment_part_id text not null,
    attachment_name text not null,
    received_at timestamptz not null
);

alter table public.offer_file_imports enable row level security;
revoke all on public.offer_file_imports from public, anon, authenticated;
grant select, insert on public.offer_file_imports to service_role;

create or replace function public.import_offer_file(
    p_hash text,
    p_message_id text,
    p_part_id text,
    p_filename text,
    p_received_at timestamptz,
    p_rows jsonb
) returns jsonb
language plpgsql
security invoker
set search_path = ''
as $body$
declare
    first_import public.offer_file_imports%rowtype;
    inserted_rows integer;
begin
    if p_rows is null or jsonb_typeof(p_rows) <> 'array' or jsonb_array_length(p_rows) = 0 then
        raise exception 'Offer file requires at least one row';
    end if;

    insert into public.offer_file_imports (
        file_sha256, gmail_message_id, attachment_part_id, attachment_name, received_at
    ) values (
        p_hash, p_message_id, p_part_id, p_filename, p_received_at
    )
    on conflict (file_sha256) do nothing;

    if not found then
        select * into strict first_import
        from public.offer_file_imports
        where file_sha256 = p_hash;

        if first_import.gmail_message_id = p_message_id
            and first_import.attachment_part_id = p_part_id then
            return jsonb_build_object('status', 'replayed', 'inserted_rows', 0);
        end if;
        return jsonb_build_object('status', 'duplicate', 'inserted_rows', 0);
    end if;

    -- The hash and the rows commit together. A failed insert releases the hash for retry.
    insert into public.offer_rows (
        gmail_message_id, attachment_part_id, attachment_name, received_at,
        sheet_name, source_row, ean, brand, description, quantity, price_eur
    )
    select
        p_message_id, p_part_id, p_filename, p_received_at,
        parsed.sheet_name, parsed.source_row, parsed.ean, parsed.brand, parsed.description, parsed.quantity, parsed.price_eur
    from jsonb_to_recordset(p_rows) as parsed(
        sheet_name text, source_row integer, ean text, brand text, description text,
        quantity bigint, price_eur numeric
    )
    on conflict (gmail_message_id, attachment_part_id, sheet_name, source_row) do nothing;

    get diagnostics inserted_rows = row_count;
    return jsonb_build_object('status', 'accepted', 'inserted_rows', inserted_rows);
end;
$body$;

revoke execute on function public.import_offer_file(text, text, text, text, timestamptz, jsonb)
    from public, anon, authenticated;
grant execute on function public.import_offer_file(text, text, text, text, timestamptz, jsonb)
    to service_role;

notify pgrst, 'reload schema';
commit;
