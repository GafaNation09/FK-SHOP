-- Additive administrator lifecycle controls. Financial and webhook records remain intact.
alter table public.payment_transactions
  add column if not exists failure_reason text,
  add column if not exists archived_at timestamptz,
  add column if not exists archived_by uuid references auth.users(id) on delete set null,
  add column if not exists archive_reason text;

create index if not exists payment_transactions_active_admin_idx
  on public.payment_transactions (status, reconciliation_required, created_at desc)
  where archived_at is null;

create table if not exists public.payment_admin_actions (
  id uuid primary key default gen_random_uuid(),
  transaction_id uuid references public.payment_transactions(id) on delete set null,
  order_id uuid references public.orders(id) on delete set null,
  actor_user_id uuid references auth.users(id) on delete set null,
  action text not null check (action in ('archive_payment', 'cancel_abandoned_order')),
  reason text not null check (char_length(btrim(reason)) between 3 and 500),
  created_at timestamptz not null default now()
);
create index if not exists payment_admin_actions_created_idx
  on public.payment_admin_actions (created_at desc);

alter table public.payment_admin_actions enable row level security;
revoke all on table public.payment_admin_actions from public, anon, authenticated;
grant select on public.payment_admin_actions to authenticated;
create policy payment_admin_actions_active_admin_read on public.payment_admin_actions
  for select to authenticated
  using ((select private.is_active_store_admin()));

drop function if exists public.admin_archive_payment_transaction(uuid, text);
create or replace function public.admin_archive_payment_transaction(
  p_transaction_id uuid,
  p_reason text
)
returns boolean
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_payment public.payment_transactions%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
begin
  if not private.is_active_store_admin() then raise exception 'administrator access is required' using errcode = '42501'; end if;
  if char_length(v_reason) not between 3 and 500 then raise exception 'archive reason is required' using errcode = '22023'; end if;

  select * into v_payment from public.payment_transactions where id = p_transaction_id for update;
  if not found then raise exception 'payment transaction was not found' using errcode = 'P0002'; end if;
  if v_payment.archived_at is not null then return true; end if;
  if v_payment.status not in ('failed', 'cancelled', 'revoked')
     and not (v_payment.status in ('pending', 'processing', 'requires_action')
              and v_payment.created_at <= now() - interval '24 hours'
              and coalesce(v_payment.reconciliation_required, false) = false) then
    raise exception 'only confirmed failed or abandoned payments can be archived' using errcode = '22023';
  end if;
  if coalesce(v_payment.reconciliation_required, false) then
    raise exception 'payment requires reconciliation and cannot be archived' using errcode = '22023';
  end if;

  update public.payment_transactions
     set archived_at = now(), archived_by = auth.uid(), archive_reason = v_reason
   where id = v_payment.id and archived_at is null;
  insert into public.payment_admin_actions(transaction_id, order_id, actor_user_id, action, reason)
  values (v_payment.id, v_payment.order_id, auth.uid(), 'archive_payment', v_reason);
  return true;
end;
$$;
revoke all on function public.admin_archive_payment_transaction(uuid, text) from public, anon;
grant execute on function public.admin_archive_payment_transaction(uuid, text) to authenticated;

drop function if exists public.admin_cancel_abandoned_order(uuid, text);
create or replace function public.admin_cancel_abandoned_order(
  p_order_id uuid,
  p_reason text
)
returns boolean
language plpgsql
security definer
set search_path = public, private
as $$
declare
  v_order public.orders%rowtype;
  v_reason text := btrim(coalesce(p_reason, ''));
  v_has_paid boolean;
  v_has_reconciliation boolean;
begin
  if not private.is_active_store_admin() then raise exception 'administrator access is required' using errcode = '42501'; end if;
  if char_length(v_reason) not between 3 and 500 then raise exception 'cancellation reason is required' using errcode = '22023'; end if;

  select * into v_order from public.orders where id = p_order_id for update;
  if not found then raise exception 'order was not found' using errcode = 'P0002'; end if;
  if v_order.order_status in ('cancelled', 'revoked', 'delivered') or v_order.payment_status in ('paid', 'refunded', 'partially_refunded') then
    raise exception 'this order is not eligible for abandoned-order cancellation' using errcode = '22023';
  end if;
  if v_order.created_at > now() - interval '24 hours' then
    raise exception 'only orders abandoned for at least 24 hours can be cancelled' using errcode = '22023';
  end if;

  select exists(select 1 from public.payment_transactions where order_id = v_order.id and status in ('paid', 'refunded', 'partially_refunded')) into v_has_paid;
  select exists(select 1 from public.payment_transactions where order_id = v_order.id and reconciliation_required) into v_has_reconciliation;
  if v_has_paid then raise exception 'a paid transaction exists for this order' using errcode = '22023'; end if;
  if v_has_reconciliation then raise exception 'this order requires payment reconciliation' using errcode = '22023'; end if;

  update public.orders set order_status = 'cancelled' where id = v_order.id;
  update public.payment_transactions
     set status = case when status in ('pending', 'processing', 'requires_action') then 'cancelled' else status end
   where order_id = v_order.id and status in ('pending', 'processing', 'requires_action');
  insert into public.payment_admin_actions(order_id, actor_user_id, action, reason)
  values (v_order.id, auth.uid(), 'cancel_abandoned_order', v_reason);
  return true;
end;
$$;
revoke all on function public.admin_cancel_abandoned_order(uuid, text) from public, anon;
grant execute on function public.admin_cancel_abandoned_order(uuid, text) to authenticated;
