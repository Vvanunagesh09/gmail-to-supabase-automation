begin;

create table if not exists public.offer_rows (
    gmail_message_id text not null,
    attachment_part_id text not null,
    attachment_name text not null,
    sheet_name text not null,
    source_row integer not null check (source_row > 1),
    received_at timestamptz not null,
    imported_at timestamptz not null default clock_timestamp(),
    ean text not null check (ean ~ '^[0-9]+$'),
    brand text,
    description text not null check (length(description) > 0),
    quantity bigint check (quantity >= 0),
    price_eur numeric(16, 2) not null check (price_eur >= 0),
    primary key (gmail_message_id, attachment_part_id, sheet_name, source_row)
);

alter table public.offer_rows enable row level security;
revoke all on public.offer_rows from public, anon, authenticated;
grant select, insert on public.offer_rows to service_role;

notify pgrst, 'reload schema';
commit;
