import { supabase } from './supabaseClient.js'

export const DEFAULT_PHOTO = 'https://images.unsplash.com/photo-1535713875002-d1d0cf377fde?w=150&auto=format&fit=crop&q=80'

// ---------- Mapping helpers (DB snake_case -> UI camelCase) ----------
function mapProfile(p) {
  return {
    id: p.id,
    userId: p.user_id,
    nip: p.nip || '-',
    name: p.full_name || 'Tanpa Nama',
    division: p.tim_kerja || '-',
    role: p.jabatan || '-',
    photo: p.avatar_url || DEFAULT_PHOTO,
    isAdmin: !!p.is_admin,
    workDays: Array.isArray(p.work_days) && p.work_days.length ? p.work_days : [1, 2, 3, 4, 5],
    profileCompleted: !!p.profile_completed,
    email: p.email
  }
}

function mapActivity(a) {
  return {
    id: a.id,
    name: a.name,
    empId: a.assignee_id,
    normVal: Number(a.norma_waktu),
    normUnit: a.norma_unit,
    volume: Number(a.volume),
    startDate: a.start_date ? a.start_date.substring(0, 16) : '',
    endDate: a.end_date ? a.end_date.substring(0, 16) : '',
    progress: a.progress
  }
}

// ---------- PROFILES ----------
export async function fetchEmployees() {
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('profile_completed', true)
    .order('created_at', { ascending: true })

  if (error) {
    console.error('[SIMBAK] Gagal fetch employees:', error.message)
    return []
  }
  return data.map(mapProfile)
}

export async function fetchProfileByUserId(userId) {
  const { data, error } = await supabase
    .from('profiles')
    .select('*')
    .eq('user_id', userId)
    .maybeSingle()

  if (error) {
    console.error('[SIMBAK] Gagal fetch profile:', error.message)
    return null
  }
  return data ? mapProfile(data) : null
}

// data.js (Ganti fungsi completeProfile dengan kode ini)
export async function completeProfile(userId, { fullName, nip, timKerja, jabatan, avatarUrl }) {
  const { data, error } = await supabase
    .from('profiles')
    .upsert({
      user_id: userId,
      full_name: fullName,
      nip: nip,
      tim_kerja: timKerja,
      jabatan: jabatan,
      avatar_url: avatarUrl,
      profile_completed: true
    }, { onConflict: 'user_id' })
    .select()
    .maybeSingle()

  if (error) throw error
  return data ? mapProfile(data) : null
}

// Dipakai Admin untuk menambahkan pegawai langsung dari menu Direktori
// Pegawai, TANPA akun login (user_id kosong). Kalau pegawai itu nanti
// daftar sendiri pakai NIP yang sama, otomatis "nyambung" ke baris ini
// (lihat migrasi klaim-by-NIP), BUKAN bikin duplikat.
export async function adminCreateEmployee({ fullName, nip, timKerja, jabatan, workDays }) {
  const trimmedNip = (nip || '').trim()

  if (trimmedNip) {
    const { data: existingRows, error: checkErr } = await supabase
      .from('profiles')
      .select('id, full_name, user_id')
      .eq('nip', trimmedNip)
      .limit(1)

    if (checkErr) throw checkErr
    if (existingRows && existingRows.length > 0) {
      const existing = existingRows[0]
      const status = existing.user_id ? 'sudah aktif (sudah punya akun login)' : 'sudah ada di data pegawai (belum ada akun login)'
      throw new Error(`NIP ${trimmedNip} sudah terdaftar atas nama "${existing.full_name}" -- ${status}. Gunakan NIP lain, atau cek di Direktori Pegawai.`)
    }
  }

  const { data, error } = await supabase
    .from('profiles')
    .insert({
      full_name: fullName,
      nip: trimmedNip,
      tim_kerja: timKerja,
      jabatan,
      is_admin: false,
      profile_completed: true,
      work_days: workDays || [1, 2, 3, 4, 5]
    })
    .select()
    .single()

  if (error) throw error
  return mapProfile(data)
}

// Admin mengubah data pegawai. RLS (profiles_update_own_or_admin) mengizinkan ini;
// NIP tetap dicek unik, kecuali milik pegawai itu sendiri.
export async function updateEmployeeByAdmin(id, { fullName, nip, timKerja, jabatan, workDays }) {
  const trimmedNip = (nip || '').trim()
  const { data: dup, error: checkErr } = await supabase
    .from('profiles')
    .select('id, full_name')
    .eq('nip', trimmedNip)
    .neq('id', id)
    .limit(1)
  if (checkErr) throw checkErr
  if (dup && dup.length > 0) {
    throw new Error(`NIP ${trimmedNip} sudah dipakai oleh "${dup[0].full_name}". Gunakan NIP lain.`)
  }
  const { data, error } = await supabase
    .from('profiles')
    .update({ full_name: fullName, nip: trimmedNip, tim_kerja: timKerja, jabatan, work_days: workDays || [1, 2, 3, 4, 5] })
    .eq('id', id)
    .select()
    .single()
  if (error) throw error
  return mapProfile(data)
}

// Daftar hari libur (libur nasional & cuti bersama) untuk pembagian jam.
// Kalau tabel belum ada / gagal, dianggap kosong supaya aplikasi tetap jalan.
export async function fetchHolidays() {
  const { data, error } = await supabase.from('holidays').select('day')
  if (error) {
    console.warn('[SIMBAK] Daftar libur belum bisa dibaca:', error.message)
    return []
  }
  return (data || []).map(r => String(r.day).slice(0, 10))
}

// Dipanggil dari form "Daftar Akun Baru" begitu pegawai ngetik NIP.
// Membedakan 3 kondisi:
// - null (NIP belum pernah dipakai sama sekali) -> form dibuka normal.
// - { isClaimed: false, ... } (sudah ditambahkan Admin, belum ada login)
//   -> form di-autofill & dikunci, siap diklaim lewat pendaftaran ini.
// - { isClaimed: true, ... } (NIP ini sudah py akun aktif) -> pendaftaran
//   HARUS ditolak, supaya tidak terjadi duplikat.
export async function checkNipStatus(nip) {
  const { data, error } = await supabase
    .rpc('check_nip_registration_status', { p_nip: nip })

  if (error) {
    console.error('[SIMBAK] Gagal cek status NIP:', error.message)
    return null
  }
  const row = (data && data.length > 0) ? data[0] : null
  if (!row || !row.exists_row) return null
  return {
    isClaimed: !!row.is_claimed,
    fullName: row.full_name,
    timKerja: row.tim_kerja,
    jabatan: row.jabatan
  }
}

// Dipakai di layar "Lengkapi Profil" (login Google): kalau NIP-nya sudah
// ditambahkan Admin dan belum ada login, akun ini disambungkan ke baris itu
// (bukan bikin duplikat). Return null kalau tidak ada yang cocok.
export async function claimProfileByNip(nip) {
  const { data, error } = await supabase.rpc('claim_profile_by_nip', { p_nip: nip })
  if (error) throw error
  return data ? mapProfile(data) : null
}

// Perbaikan otomatis: kalau datanya sebenernya udah lengkap tapi flag
// profile_completed di database masih kebaca false (mis. gara-gara
// migrasi lama), betulkan diam-diam di background biar konsisten
// (dan biar muncul di fetchEmployees(), yang filter profile_completed=true).
export async function markProfileCompleted(userId) {
  const { error } = await supabase
    .from('profiles')
    .update({ profile_completed: true })
    .eq('user_id', userId)
  if (error) console.error('[SIMBAK] Gagal auto-fix profile_completed:', error.message)
}

export async function updateOwnProfile(userId, { fullName, nip, avatarUrl }) {
  const payload = { full_name: fullName, nip }
  if (avatarUrl) payload.avatar_url = avatarUrl

  const { data, error } = await supabase
    .from('profiles')
    .update(payload)
    .eq('user_id', userId)
    .select()
    .maybeSingle()

  if (error) throw error
  return data ? mapProfile(data) : null
}

// ---------- ACTIVITIES ----------
export async function fetchActivities() {
  const { data, error } = await supabase
    .from('activities')
    .select('*')
    .order('created_at', { ascending: true })

  if (error) {
    console.error('[SIMBAK] Gagal fetch activities:', error.message)
    return []
  }
  return data.map(mapActivity)
}

export async function insertActivity(payload) {
  const { data, error } = await supabase
    .from('activities')
    .insert({
      name: payload.name,
      assignee_id: payload.empId,
      norma_waktu: payload.normVal,
      norma_unit: payload.normUnit,
      volume: payload.volume,
      start_date: payload.startDate || null,
      end_date: payload.endDate || null,
      progress: payload.progress
    })
    .select()
    .single()

  if (error) throw error
  return mapActivity(data)
}

export async function updateActivity(id, payload) {
  const { data, error } = await supabase
    .from('activities')
    .update({
      name: payload.name,
      assignee_id: payload.empId,
      norma_waktu: payload.normVal,
      norma_unit: payload.normUnit,
      volume: payload.volume,
      start_date: payload.startDate || null,
      end_date: payload.endDate || null,
      progress: payload.progress
    })
    .eq('id', id)
    .select()
    .single()

  if (error) throw error
  return mapActivity(data)
}

export async function deleteActivity(id) {
  const { error } = await supabase.from('activities').delete().eq('id', id)
  if (error) throw error
}