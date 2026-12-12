begin;

create table public.user_notifications (
  id uuid primary key default gen_random_uuid(),
  recipient_user_id uuid not null references auth.users(id) on delete cascade,
  sender_user_id uuid references auth.users(id) on delete set null,
  notification_type text not null check (notification_type in (
    'order_placed', 'payment_confirmed', 'payment_failed', 'order_status', 'announcement', 'admin_event'
  )),
  title text not null check (char_length(btrim(title)) between 1 and 160),
  message text not null check (char_length(btrim(message)) between 1 and 2000),
  link text check (link is null or link ~ '^/multishop/(account\.html|detail\.html|admin/)([?#][A-Za-z0-9_=&%.-]*)?$'),
  source_event_key text unique check (source_event_key is null or char_length(source_event_key) between 1 and 300),
  delivery_channel text not null default 'in_app' check (delivery_channel = 'in_app'),
  delivery_status text not null default 'delivered' check (delivery_status in ('pending', 'delivered')),
  delivered_at timestamptz not null default now(),
  read_at timestamptz,
  deleted_at timestamptz,
  created_at timestamptz not null default now()
);

create index user_notifications_recipient_created_idx
  on public.user_notifications (recipient_user_id, created_at desc)
  where deleted_at is null;
create index user_notifications_unread_idx
  on public.user_notifications (recipient_user_id, created_at desc)
  where read_at is null and deleted_at is null;

alter table public.user_notifications enable row level security;
revoke all on table public.user_notifications from public, anon, authenticated;
grant select on table public.user_notifications to authenticated;
grant update (read_at) on table public.user_notifications to authenticated;
grant all on table public.user_notifications to service_role;

create policy user_notifications_read_own on public.user_notifications
  for select to authenticated
  using (recipient_user_id = (select auth.uid())
    and (select private.is_confirmed_auth_user())
    and deleted_at is null);
create policy user_notifications_update_own on public.user_notifications
  for update to authenticated
  using (recipient_user_id = (select auth.uid())
    and (select private.is_confirmed_auth_user())
    and deleted_at is null)
  with check (recipient_user_id = (select auth.uid()));

create or replace function public.soft_delete_user_notifications(p_notification_id uuid default null)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare v_user_id uuid := auth.uid(); v_count integer := 0;
begin
  if coalesce(auth.role(), '') <> 'authenticated' or v_user_id is null
     or not private.is_confirmed_auth_user() then
    raise exception using errcode = '42501', message = 'Confirmed signed-in user required';
  end if;
  update public.user_notifications
  set deleted_at = pg_catalog.now()
  where recipient_user_id = v_user_id and deleted_at is null
    and (p_notification_id is null or id = p_notification_id);
  get diagnostics v_count = row_count;
  return v_count;
end;
$$;
revoke all on function public.soft_delete_user_notifications(uuid) from public, anon;
grant execute on function public.soft_delete_user_notifications(uuid) to authenticated;

create or replace function private.insert_user_notification(
  p_recipient_user_id uuid,
  p_sender_user_id uuid,
  p_notification_type text,
  p_title text,
  p_message text,
  p_link text,
  p_source_event_key text
) returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  if p_recipient_user_id is null or p_notification_type not in (
    'order_placed', 'payment_confirmed', 'payment_failed', 'order_status', 'announcement', 'admin_event'
  ) then return; end if;
  insert into public.user_notifications (
    recipient_user_id, sender_user_id, notification_type, title, message, link, source_event_key,
    delivery_channel, delivery_status, delivered_at
  ) values (
    p_recipient_user_id, p_sender_user_id, p_notification_type, p_title, p_message, p_link, p_source_event_key,
    'in_app', 'delivered', pg_catalog.now()
  ) on conflict (source_event_key) do nothing;
end;
$$;
revoke all on function private.insert_user_notification(uuid, uuid, text, text, text, text, text) from public, anon, authenticated;

create or replace function private.notify_order_placed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare v_link text;
begin
  v_link := '/multishop/account.html?order=' || new.id::text;
  if new.user_id is not null then
    perform private.insert_user_notification(
      new.user_id, null, 'order_placed', 'Order placed',
      'Your order ' || new.order_reference || ' has been received. Payment and fulfilment status will update here when confirmed.',
      v_link, 'order:placed:' || new.id::text
    );
  end if;
  perform private.insert_user_notification(
    member.user_id, null, 'admin_event', 'New order received',
    'A new order ' || new.order_reference || ' was placed.',
    '/multishop/admin/', 'admin:order:placed:' || new.id::text || ':' || member.user_id::text
  )
  from public.admin_memberships as member
  where member.status = 'active' and member.role in ('admin', 'super_admin');
  return new;
end;
$$;
revoke all on function private.notify_order_placed() from public, anon, authenticated;
create trigger orders_notify_placed
  after insert on public.orders
  for each row execute function private.notify_order_placed();

create or replace function private.notify_order_status_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare v_title text; v_message text; v_link text;
begin
  if new.order_status is not distinct from old.order_status then return new; end if;
  v_title := case new.order_status
    when 'confirmed' then 'Order accepted'
    when 'processing' then 'Order in progress'
    when 'in_production' then 'Order in production'
    when 'ready_for_dispatch' then 'Order ready for dispatch or collection'
    when 'dispatched' then 'Order on the way'
    when 'delivered' then 'Order delivered'
    when 'cancelled' then 'Order cancelled'
    when 'revoked' then 'Order cancelled'
    else 'Order status updated'
  end;
  v_message := 'Order ' || new.order_reference || ' is now ' || replace(new.order_status, '_', ' ') || '.';
  v_link := '/multishop/account.html?order=' || new.id::text;
  if new.user_id is not null then
    perform private.insert_user_notification(
      new.user_id, auth.uid(), 'order_status', v_title, v_message, v_link,
      'order:status:' || new.id::text || ':' || new.order_status
    );
  end if;
  return new;
end;
$$;
revoke all on function private.notify_order_status_changed() from public, anon, authenticated;
create trigger orders_notify_status_changed
  after update of order_status on public.orders
  for each row execute function private.notify_order_status_changed();

create or replace function private.notify_payment_status_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare v_order public.orders%rowtype; v_title text; v_message text; v_type text; v_link text;
begin
  if new.status is not distinct from old.status then return new; end if;
  if new.status not in ('paid', 'failed', 'cancelled') then return new; end if;
  select * into v_order from public.orders where id = new.order_id;
  if not found then return new; end if;
  v_link := '/multishop/account.html?order=' || v_order.id::text;
  if new.status = 'paid' then
    v_type := 'payment_confirmed'; v_title := 'Payment confirmed';
    v_message := 'Your payment for order ' || v_order.order_reference || ' has been confirmed by the payment provider.';
  else
    v_type := 'payment_failed'; v_title := 'Payment not confirmed';
    v_message := 'Payment for order ' || v_order.order_reference || ' was not confirmed. Contact the store if money was deducted.';
  end if;
  if v_order.user_id is not null then
    perform private.insert_user_notification(
      v_order.user_id, null, v_type, v_title, v_message, v_link,
      'payment:' || new.id::text || ':' || new.status
    );
  end if;
  perform private.insert_user_notification(
    member.user_id, null, 'admin_event',
    case when new.status = 'paid' then 'Payment confirmed' else 'Payment failed' end,
    'Payment activity for order ' || v_order.order_reference || ' changed to ' || replace(new.status, '_', ' ') || '.',
    '/multishop/admin/', 'admin:payment:' || new.id::text || ':' || new.status || ':' || member.user_id::text
  )
  from public.admin_memberships as member
  where member.status = 'active' and member.role in ('admin', 'super_admin');
  return new;
end;
$$;
revoke all on function private.notify_payment_status_changed() from public, anon, authenticated;
create trigger payment_transactions_notify_status_changed
  after update of status on public.payment_transactions
  for each row execute function private.notify_payment_status_changed();

create or replace function public.send_admin_notification(
  p_actor_user_id uuid,
  p_recipient_user_id uuid,
  p_all_customers boolean,
  p_title text,
  p_message text,
  p_request_id uuid
) returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare v_count integer := 0;
begin
  if coalesce(auth.role(), '') <> 'service_role' then
    raise exception using errcode = '42501', message = 'Service role required';
  end if;
  if p_actor_user_id is null or p_request_id is null
     or p_title is null or char_length(pg_catalog.btrim(p_title)) not between 1 and 160
     or p_message is null or char_length(pg_catalog.btrim(p_message)) not between 1 and 2000
     or p_all_customers is null
     or (p_all_customers and p_recipient_user_id is not null)
     or (not p_all_customers and p_recipient_user_id is null) then
    raise exception using errcode = '22023', message = 'Invalid notification request';
  end if;
  if not exists (
    select 1 from public.admin_memberships m
    where m.user_id = p_actor_user_id and m.status = 'active'
      and (m.role = 'super_admin' or 'admins:manage' = any(m.permissions))
  ) then
    raise exception using errcode = '42501', message = 'Active notification permission is required';
  end if;

  if p_all_customers then
    if not exists (select 1 from public.admin_memberships m where m.user_id = p_actor_user_id and m.role = 'super_admin' and m.status = 'active') then
      raise exception using errcode = '42501', message = 'Only the Super Admin can announce to all customers';
    end if;
    insert into public.user_notifications (
      recipient_user_id, sender_user_id, notification_type, title, message, source_event_key,
      delivery_channel, delivery_status, delivered_at
    )
    select profile.user_id, p_actor_user_id, 'announcement', pg_catalog.btrim(p_title), pg_catalog.btrim(p_message),
      'manual:' || p_actor_user_id::text || ':' || p_request_id::text || ':' || profile.user_id::text,
      'in_app', 'delivered', pg_catalog.now()
    from public.customer_profiles profile
    where not exists (select 1 from public.admin_memberships m where m.user_id = profile.user_id)
    on conflict (source_event_key) do nothing;
    get diagnostics v_count = row_count;
  else
    if not exists (
      select 1 from public.customer_profiles profile
      where profile.user_id = p_recipient_user_id
        and not exists (select 1 from public.admin_memberships m where m.user_id = profile.user_id)
    ) then
      raise exception using errcode = 'P0002', message = 'Customer profile was not found';
    end if;
    insert into public.user_notifications (
      recipient_user_id, sender_user_id, notification_type, title, message, source_event_key,
      delivery_channel, delivery_status, delivered_at
    ) values (
      p_recipient_user_id, p_actor_user_id, 'announcement', pg_catalog.btrim(p_title), pg_catalog.btrim(p_message),
      'manual:' || p_actor_user_id::text || ':' || p_request_id::text || ':' || p_recipient_user_id::text,
      'in_app', 'delivered', pg_catalog.now()
    ) on conflict (source_event_key) do nothing;
    get diagnostics v_count = row_count;
  end if;
  return pg_catalog.jsonb_build_object('created', v_count, 'already_sent', v_count = 0);
end;
$$;
revoke all on function public.send_admin_notification(uuid, uuid, boolean, text, text, uuid) from public, anon, authenticated;
grant execute on function public.send_admin_notification(uuid, uuid, boolean, text, text, uuid) to service_role;

notify pgrst, 'reload schema';
commit;
