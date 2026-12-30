-- Persist notification dismissals per signed-in admin across devices.
-- The notification source records are left untouched.

create table if not exists public.notification_dismissals (
  id bigint generated always as identity primary key,
  notification_id text not null,
  admin_id uuid not null references auth.users (id) on delete cascade,
  created_at timestamptz not null default now(),
  constraint notification_dismissals_notification_admin_key unique (notification_id, admin_id)
);

create unique index if not exists notification_dismissals_notification_admin_idx
  on public.notification_dismissals (notification_id, admin_id);

alter table public.notification_dismissals enable row level security;

drop policy if exists "Admins read their own dismissals" on public.notification_dismissals;
drop policy if exists "Admins add their own dismissals" on public.notification_dismissals;
drop policy if exists "Admins remove their own dismissals" on public.notification_dismissals;

create policy "Admins read their own dismissals"
  on public.notification_dismissals for select to authenticated
  using (auth.uid() = admin_id);

create policy "Admins add their own dismissals"
  on public.notification_dismissals for insert to authenticated
  with check (auth.uid() = admin_id);

create policy "Admins remove their own dismissals"
  on public.notification_dismissals for delete to authenticated
  using (auth.uid() = admin_id);

grant select, insert, delete on public.notification_dismissals to authenticated;
grant usage, select on sequence public.notification_dismissals_id_seq to authenticated;

notify pgrst, 'reload schema';
