-- The first page of the notice feed uses this exact order across every source.
-- Keep large text columns and frequently updated fetch timestamps out of the index.
create index if not exists platform_notices_feed_order_idx
  on public.platform_notices (posted_on desc, first_seen desc, id desc);
