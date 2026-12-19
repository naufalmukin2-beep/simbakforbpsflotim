-- ============================================================
-- MIGRASI: Pola hari kerja per pegawai + daftar hari libur.
-- AMAN dijalankan -- hanya menambah kolom & tabel, tidak mengubah data.
--
-- Angka hari (ISO): 1 = Senin ... 5 = Jumat, 6 = Sabtu, 7 = Minggu.
-- Default semua pegawai: Senin-Jumat.
-- ============================================================

-- 1. Pola hari kerja per pegawai
alter table public.profiles
  add column if not exists work_days int[] not null default '{1,2,3,4,5}';

alter table public.profiles
  drop constraint if exists profiles_work_days_valid;
alter table public.profiles
  add constraint profiles_work_days_valid
  check (
    array_length(work_days, 1) between 1 and 7
    and work_days <@ array[1,2,3,4,5,6,7]
  );

-- 2. Daftar hari libur (diisi admin: libur nasional, cuti bersama)
create table if not exists public.holidays (
  day date primary key,
  name text not null
);
alter table public.holidays enable row level security;

drop policy if exists "holidays_select_authenticated" on public.holidays;
create policy "holidays_select_authenticated"
  on public.holidays for select
  using (auth.role() = 'authenticated');

drop policy if exists "holidays_write_admin" on public.holidays;
create policy "holidays_write_admin"
  on public.holidays for all
  using (public.is_current_user_admin())
  with check (public.is_current_user_admin());

-- 3. Hak akses Data API untuk tabel BARU (wajib sejak 30 Oktober,
--    sesuai pemberitahuan Supabase). Tanpa ini API menolak akses.
grant select on public.holidays to anon;
grant select, insert, update, delete on public.holidays to authenticated, service_role;