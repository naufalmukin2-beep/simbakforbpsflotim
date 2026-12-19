import { activityHoursInPeriod, ALL_WEEKDAYS } from './workdays.js'
import { supabase } from './supabaseClient.js'
import {
  signInWithGoogle,
  signOut,
  getSessionSafely,
  readOAuthErrorFromUrl,
  signUpManual,
  signInManual
} from './auth.js'
import {
  fetchEmployees,
  fetchActivities,
  fetchProfileByUserId,
  completeProfile,
  updateOwnProfile,
  markProfileCompleted,
  adminCreateEmployee,
  updateEmployeeByAdmin,
  fetchHolidays,
  checkNipStatus,
  claimProfileByNip,
  insertActivity,
  updateActivity,
  deleteActivity,
  DEFAULT_PHOTO
} from './data.js'

const STANDARD_EFF_HOURS = 125
let holidaySet = new Set()
let selectedPeriod = currentPeriodKey()

// 'YYYY-MM' untuk bulan ini
function currentPeriodKey() {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`
}

function periodLabel(key) {
  const [y, mo] = key.split('-').map(Number)
  return new Date(y, mo - 1, 1).toLocaleDateString('id-ID', { month: 'long', year: 'numeric' })
}

// ---------------------------------------------------------------
// STATE
// ---------------------------------------------------------------
let currentUser = null       // { id, empId, isAdmin, name, role, userId }
let employees = []
let activities = []
let tempNewPhotoUrl = null
let pendingSessionUser = null // user auth Supabase yang belum lengkapi profil

let chartDivisionInstance = null
let chartStatusInstance = null
let chartAnalyticsBarInstance = null
let chartAnalyticsRadarInstance = null

// ---------------------------------------------------------------
// HELPER UX: escape HTML, pencarian, angka berjalan, skeleton
// ---------------------------------------------------------------
const byId = id => document.getElementById(id)

// Nama/jabatan diisi user lain -> WAJIB di-escape sebelum masuk innerHTML
// (kalau tidak, orang bisa mendaftar dengan nama berisi <script> dan
// kode itu jalan di browser semua pegawai yang membuka halaman).
function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}

// huruf kecil + tanpa aksen, supaya "Maria", "maria", "MARÍA" dianggap sama
const normChar = c => c.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
const normalizeText = s => [...String(s ?? '')].map(normChar).join('')
const tokenize = q => normalizeText(q).trim().split(/\s+/).filter(Boolean)

// Bungkus huruf yang cocok dengan <mark>, tetap aman dari HTML injection.
function highlightMatch(text, tokens) {
  const raw = String(text ?? '')
  if (!tokens.length) return escapeHtml(raw)
  const chars = [...raw]
  const norm = chars.map(normChar)
  if (norm.some(n => n.length !== 1)) return escapeHtml(raw) // karakter aneh: jangan highlight, tapi tetap aman
  const flat = norm.join('')
  const marked = new Array(chars.length).fill(false)
  for (const t of tokens) {
    let i = flat.indexOf(t)
    while (i !== -1) {
      for (let k = i; k < i + t.length; k++) marked[k] = true
      i = flat.indexOf(t, i + t.length)
    }
  }
  let out = '', open = false
  chars.forEach((c, idx) => {
    if (marked[idx] && !open) { out += '<mark class="hl">'; open = true }
    else if (!marked[idx] && open) { out += '</mark>'; open = false }
    out += escapeHtml(c)
  })
  return open ? out + '</mark>' : out
}

const debounce = (fn, ms = 100) => {
  let t
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms) }
}

const withTimeout = (promise, ms, message) =>
  Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error(message)), ms))])

const prefersReducedMotion = () => window.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches

// Angka "berjalan" dari nilai sebelumnya ke nilai baru.
function animateNumber(el, to, { decimals = 0, suffix = '' } = {}) {
  if (!el) return
  const from = Number(el.dataset.val ?? 0) || 0
  el.dataset.val = to
  const fmt = v => v.toFixed(decimals) + suffix
  cancelAnimationFrame(el._raf)
  if (prefersReducedMotion() || from === to) { el.innerText = fmt(to); return }
  const start = performance.now(), dur = 700
  const tick = now => {
    const p = Math.min((now - start) / dur, 1)
    el.innerText = fmt(from + (to - from) * (1 - Math.pow(1 - p, 3)))
    if (p < 1) el._raf = requestAnimationFrame(tick)
  }
  el._raf = requestAnimationFrame(tick)
}

// Skeleton layar penuh. Class "app-booting" juga dipasang lebih awal oleh
// skrip kecil di <head> index.html supaya tidak ada kedipan form login.
function showSkeleton() {
  const saved = localStorage.getItem('theme')
  const dark = saved ? saved === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches
  document.documentElement.classList.toggle('dark', dark) // supaya warna skeleton sama dengan app
  const sk = byId('app-skeleton')
  if (sk && !document.documentElement.classList.contains('app-booting')) {
    sk.classList.remove('sk-out')
    sk.classList.add('sk-in')
  }
  document.documentElement.classList.add('app-booting')
}

function hideSkeleton() {
  const root = document.documentElement
  if (!root.classList.contains('app-booting')) return
  const sk = byId('app-skeleton')
  if (sk) sk.classList.add('sk-out')
  setTimeout(() => {
    root.classList.remove('app-booting')
    if (sk) sk.classList.remove('sk-out', 'sk-in')
  }, 350)
}

// Pasang event pencarian & filter lewat JS (bukan atribut onclick di HTML),
// jadi tidak bergantung pada fungsi global dan bisa di-debounce.
function setPeriod(key) {
  if (!key || key === selectedPeriod) return
  selectedPeriod = key
  ;['period-dash', 'period-analytics'].forEach(id => { const el = byId(id); if (el) el.value = key })
  ;['period-label-dash', 'period-label-analytics'].forEach(id => { const el = byId(id); if (el) el.textContent = periodLabel(key) })
  refreshAllViews()
}

function initInteractions() {
  ;['period-dash', 'period-analytics'].forEach(id => byId(id)?.addEventListener('change', e => setPeriod(e.target.value)))
  ;['period-dash', 'period-analytics'].forEach(id => { const el = byId(id); if (el) el.value = selectedPeriod })
  ;['period-label-dash', 'period-label-analytics'].forEach(id => { const el = byId(id); if (el) el.textContent = periodLabel(selectedPeriod) })
  // Expand/collapse kartu kegiatan (HP). Didelegasikan ke tbody supaya tidak perlu pasang listener per baris.
  byId('activities-table-body')?.addEventListener('click', e => {
    const btn = e.target.closest('.act-toggle')
    if (!btn) return
    const row = btn.closest('.act-row')
    const open = row.classList.toggle('open')
    btn.setAttribute('aria-expanded', String(open))
    btn.setAttribute('aria-label', open ? 'Tutup rincian' : 'Buka rincian')
  })

  // Tinggi header diukur supaya baris pencarian menempel tepat di bawahnya (HP & desktop)
  const syncHeaderHeight = () => {
    const hdr = document.querySelector('header')
    if (hdr) document.documentElement.style.setProperty('--hdr-h', hdr.offsetHeight + 'px')
  }
  syncHeaderHeight()
  window.addEventListener('resize', debounce(syncHeaderHeight, 120))
  if (window.ResizeObserver && document.querySelector('header')) new ResizeObserver(syncHeaderHeight).observe(document.querySelector('header'))

  // Crop foto profil: geser (pointer) dan zoom (slider / scroll)
  const stage = byId('crop-stage')
  if (stage) {
    stage.addEventListener('pointerdown', e => {
      if (!cropState) return
      cropState.drag = { px: e.clientX, py: e.clientY, x: cropState.x, y: cropState.y }
      stage.setPointerCapture(e.pointerId)
      stage.style.cursor = 'grabbing'
    })
    stage.addEventListener('pointermove', e => {
      const d = cropState && cropState.drag
      if (!d) return
      cropState.x = d.x + (e.clientX - d.px)
      cropState.y = d.y + (e.clientY - d.py)
      renderCrop()
    })
    const endDrag = () => { if (cropState) cropState.drag = null; stage.style.cursor = 'grab' }
    stage.addEventListener('pointerup', endDrag)
    stage.addEventListener('pointercancel', endDrag)
    stage.addEventListener('wheel', e => {
      if (!cropState) return
      e.preventDefault()
      const z = Math.min(3, Math.max(1, cropState.zoom * (e.deltaY < 0 ? 1.08 : 0.93)))
      setCropZoom(z)
      byId('crop-zoom').value = z
    }, { passive: false })
  }
  byId('crop-zoom')?.addEventListener('input', e => { if (cropState) setCropZoom(Number(e.target.value)) })
  byId('crop-apply')?.addEventListener('click', applyCrop)
  byId('crop-cancel')?.addEventListener('click', closeCrop)
  const wire = (inputId, clearId, selectId, render) => {
    const input = byId(inputId), clear = byId(clearId), select = byId(selectId)
    const syncClear = () => { if (clear && input) clear.classList.toggle('hidden', !input.value) }
    if (input) {
      input.setAttribute('autocomplete', 'off')
      input.addEventListener('input', syncClear)
      input.addEventListener('input', debounce(render, 90))
      input.addEventListener('keydown', e => {
        if (e.key === 'Escape' && input.value) { input.value = ''; syncClear(); render() }
      })
    }
    if (clear) clear.addEventListener('click', () => { input.value = ''; syncClear(); input.focus(); render() })
    if (select) select.addEventListener('change', render)
  }
  wire('search-employee', 'search-employee-clear', 'filter-employee-status', () => renderEmployeeGrid())
  wire('search-activity', 'search-activity-clear', 'filter-activity-division', () => renderActivitiesTable())
}

// ---------------------------------------------------------------
// INIT / AUTH FLOW
// (dibungkus try-catch total supaya kalau ada error apapun,
// halaman TIDAK blank putih -- selalu jatuh balik ke layar login)
// ---------------------------------------------------------------
async function init() {
  initInteractions()

  const oauthError = readOAuthErrorFromUrl()
  if (oauthError) {
    // Login Google ditolak database (mis. bukan email admin). Tampilkan
    // sesudah layar login dirender supaya toast-nya kelihatan.
    setTimeout(() => showToast(oauthError), 300)
  }

  try {
    const session = await getSessionSafely()
    if (session) {
      await handleAuthedSession(session)
    } else {
      showAuthScreen()
    }
  } catch (err) {
    console.error('[SIMBAK] init() error, fallback ke layar login:', err)
    showAuthScreen()
  }
  window.__simbakReady = true // memberi tahu skrip pengaman di <head> bahwa app sudah memegang kendali

  try {
    supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_IN' && session) {
        // SIGNED_IN juga muncul lagi saat tab difokuskan ulang; abaikan kalau sesi ini sudah aktif
        if (currentUser && currentUser.userId === session.user.id) return
        setTimeout(() => handleAuthedSession(session), 0)
      }
      if (event === 'SIGNED_OUT') {
        showAuthScreen()
      }
    })
  } catch (err) {
    console.error('[SIMBAK] onAuthStateChange gagal dipasang:', err)
  }
}

let authInFlight = false
const MIN_SKELETON_MS = 450 // skeleton minimal tampil segini lama, supaya tidak berkedip kalau server sangat cepat

async function handleAuthedSession(session) {
  if (authInFlight) return
  authInFlight = true
  showSkeleton()
  const startedAt = performance.now()

  try {
    // Profil + daftar pegawai + kegiatan diambil BERSAMAAN (sebelumnya berurutan,
    // jadi total waktunya penjumlahan semua).
    const [profile, emps, acts, hols] = await withTimeout(
      Promise.all([fetchProfileByUserId(session.user.id), fetchEmployees(), fetchActivities(), fetchHolidays()]),
      20000,
      'Koneksi ke server terlalu lama'
    )
    const dataSudahLengkap = profile && profile.nip && profile.nip !== '-' && profile.division && profile.division !== '-' && profile.role && profile.role !== '-'

    if (!profile || (!profile.profileCompleted && !dataSudahLengkap)) {
      pendingSessionUser = session.user
      showCompleteProfileScreen(session.user)
      return
    }

    if (dataSudahLengkap && !profile.profileCompleted) {
      markProfileCompleted(session.user.id) // fire-and-forget, tidak perlu ditunggu
    }

    currentUser = {
      id: profile.id,
      empId: profile.id,
      userId: profile.userId,
      isAdmin: profile.isAdmin,
      name: profile.name,
      role: profile.role
    }
    employees = emps
    activities = acts
    holidaySet = new Set(hols)

    const sisa = MIN_SKELETON_MS - (performance.now() - startedAt)
    if (sisa > 0) await new Promise(resolve => setTimeout(resolve, sisa))
    enterMainApp()
  } catch (err) {
    console.error('[SIMBAK] handleAuthedSession error:', err)
    showAuthScreen()
    showToast(String(err.message || '').includes('terlalu lama')
      ? 'Server lama merespons. Coba muat ulang halaman.'
      : 'Gagal memuat data. Coba login lagi.')
  } finally {
    authInFlight = false
  }
}

async function loadAllDataFromSupabase() {
  const [emps, acts, hols] = await Promise.all([fetchEmployees(), fetchActivities(), fetchHolidays()])
  employees = emps
  activities = acts
  holidaySet = new Set(hols)
}

function showAuthScreen() {
  document.documentElement.classList.remove('dark') // layar login selalu tema terang
  hideSkeleton()
  document.getElementById('auth-screen').classList.remove('hidden')
  document.getElementById('complete-profile-screen').classList.add('hidden')
  document.getElementById('main-app').classList.add('hidden')
}

function showCompleteProfileScreen(googleUser) {
  hideSkeleton()
  document.getElementById('auth-screen').classList.add('hidden')
  document.getElementById('main-app').classList.add('hidden')
  document.getElementById('complete-profile-screen').classList.remove('hidden')

  const meta = googleUser.user_metadata || {}
  document.getElementById('cp-google-photo').src = meta.avatar_url || DEFAULT_PHOTO
  document.getElementById('cp-input-name').value = meta.full_name || meta.name || ''

  // reset kondisi sisa dari percobaan sebelumnya
  ;['cp-input-name', 'cp-input-division', 'cp-input-role'].forEach(id => {
    document.getElementById(id).disabled = false
  })
  document.getElementById('cp-submit-btn').disabled = false
  document.getElementById('cp-nip-hint').classList.add('hidden')
}

// Dipanggil pas NIP di layar "Lengkapi Profil" selesai diketik.
// NIP belum dipakai -> isi manual; sudah ditambahkan Admin (belum login)
// -> auto-lengkap & diklaim saat simpan; sudah dipakai akun aktif -> ditolak.
async function handleCpNipBlur() {
  const nip = document.getElementById('cp-input-nip').value.trim()
  const hint = document.getElementById('cp-nip-hint')
  const nameEl = document.getElementById('cp-input-name')
  const divisionEl = document.getElementById('cp-input-division')
  const roleEl = document.getElementById('cp-input-role')
  const submitBtn = document.getElementById('cp-submit-btn')

  const unlock = () => {
    if (nameEl.disabled) {
      const meta = pendingSessionUser?.user_metadata || {}
      nameEl.value = meta.full_name || meta.name || ''
      roleEl.value = ''
    }
    nameEl.disabled = false
    divisionEl.disabled = false
    roleEl.disabled = false
  }

  submitBtn.disabled = false
  if (!nip) {
    unlock()
    hint.classList.add('hidden')
    return
  }

  const status = await checkNipStatus(nip)

  if (!status) {
    unlock()
    hint.classList.add('hidden')
    return
  }

  if (status.isClaimed) {
    unlock()
    submitBtn.disabled = true
    hint.innerText = `✕ NIP ${nip} sudah terdaftar & aktif atas nama ${status.fullName}. Pastikan NIP-nya benar, atau hubungi Admin.`
    hint.className = 'text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg p-2 leading-relaxed'
    hint.classList.remove('hidden')
    return
  }

  nameEl.value = status.fullName || ''
  if (status.timKerja) divisionEl.value = status.timKerja
  roleEl.value = status.jabatan || ''
  nameEl.disabled = true
  divisionEl.disabled = true
  roleEl.disabled = true
  hint.innerText = `✓ Data ditemukan untuk NIP ini: ${status.fullName}. Tinggal klik simpan.`
  hint.className = 'text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg p-2 leading-relaxed'
  hint.classList.remove('hidden')
}

async function handleGoogleSignIn() {
  const btn = byId('google-signin-btn')
  const original = btn ? btn.innerHTML : ''
  if (btn) {
    btn.disabled = true
    btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin"></i><span>Mengalihkan ke Google...</span>'
  }
  try {
    await signInWithGoogle()
  } finally {
    // Biasanya halaman sudah pindah ke Google. Kalau masih di sini (gagal / tombol Back), pulihkan tombol.
    setTimeout(() => {
      if (btn && document.body.contains(btn)) { btn.disabled = false; btn.innerHTML = original }
    }, 4000)
  }
  // Browser akan redirect ke Google lalu kembali lagi ke app;
  // sisanya ditangani oleh onAuthStateChange di init().
}

// main.js (Ganti fungsi handleCompleteProfileSubmit dengan kode ini)
async function handleCompleteProfileSubmit(event) {
  event.preventDefault()
  const btn = document.getElementById('cp-submit-btn')
  const originalText = btn.innerText

  try {
    btn.disabled = true
    btn.innerText = 'Menyimpan...'

    const fullName = document.getElementById('cp-input-name').value.trim()
    const nip = document.getElementById('cp-input-nip').value.trim()
    const division = document.getElementById('cp-input-division').value
    const role = document.getElementById('cp-input-role').value.trim()

    if (!fullName || !nip || !role) {
      alert('Semua kolom wajib diisi!')
      return
    }

    if (!pendingSessionUser) {
      alert('Sesi login tidak terdeteksi. Silakan login ulang.')
      return
    }

    const meta = pendingSessionUser?.user_metadata || {}

    // Cek NIP: tolak kalau sudah dipakai akun aktif, klaim kalau sudah
    // ditambahkan Admin (belum login), selain itu simpan profil baru.
    const nipStatus = await checkNipStatus(nip)
    if (nipStatus && nipStatus.isClaimed) {
      alert(`NIP ${nip} sudah terdaftar & aktif atas nama ${nipStatus.fullName}. Tidak bisa dipakai lagi.`)
      return
    }

    let profile = null
    if (nipStatus && !nipStatus.isClaimed) {
      profile = await claimProfileByNip(nip)
    }
    if (!profile) {
      profile = await completeProfile(pendingSessionUser.id, {
        fullName,
        nip,
        timKerja: division,
        jabatan: role,
        avatarUrl: meta.avatar_url || meta.picture || DEFAULT_PHOTO
      })
    }

    if (!profile) {
      throw new Error('Data profil tidak berhasil disimpan di database.')
    }

    currentUser = {
      id: profile.id,
      empId: profile.id,
      userId: profile.userId,
      isAdmin: profile.isAdmin,
      name: profile.name,
      role: profile.role
    }

    await loadAllDataFromSupabase()
    document.getElementById('complete-profile-screen').classList.add('hidden')
    enterMainApp()
    showToast('Profil berhasil dilengkapi. Selamat datang!')
  } catch (err) {
    console.error('[SIMBAK] handleCompleteProfileSubmit error:', err)
    alert('Gagal menyimpan profil: ' + (err.message || err))
  } finally {
    btn.disabled = false
    btn.innerText = originalText
  }
}

// ---------------------------------------------------------------
// LOGIN / DAFTAR MANUAL -- pegawai (email asli + password). Ini akun
// sungguhan di Supabase Auth, tersimpan real-time di database, sama
// sekali tidak ada mode offline/lokal.
// ---------------------------------------------------------------
async function handleLoginSubmit() {
  const btn = document.getElementById('login-submit-btn')
  const originalText = btn ? btn.innerText : ''
  try {
    const email = document.getElementById('login-input-email').value.trim()
    const password = document.getElementById('login-input-pass').value

    if (!email || !password) {
      alert('Email dan password wajib diisi!')
      return
    }

    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-2"></i>Memproses...' }
    await signInManual({ email, password })
    // Selanjutnya ditangani oleh onAuthStateChange (SIGNED_IN) di init().
  } catch (err) {
    console.error('[SIMBAK] handleLoginSubmit error:', err)
    alert('Gagal login: ' + (err.message || err))
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = originalText }
  }
}

// Dipanggil pas pegawai pindah keluar dari field NIP di form daftar.
// 3 kondisi: NIP belum pernah dipakai (form terbuka normal), NIP sudah
// ditambahkan Admin tapi belum ada login (auto-lengkap & terkunci, siap
// diklaim), atau NIP sudah py akun AKTIF (ditolak, supaya tidak duplikat).
async function handleRegNipBlur() {
  const nipInput = document.getElementById('reg-nip')
  const nip = nipInput.value.trim()
  const hint = document.getElementById('reg-nip-hint')
  const nameEl = document.getElementById('reg-name')
  const divisionEl = document.getElementById('reg-division')
  const roleEl = document.getElementById('reg-role')
  const submitBtn = document.getElementById('register-submit-btn')

  if (submitBtn) submitBtn.disabled = false

  if (!nip) {
    if (hint) hint.classList.add('hidden')
    return
  }

  const status = await checkNipStatus(nip)

  if (!status) {
    // NIP belum pernah dipakai sama sekali -> form dibuka normal.
    nameEl.disabled = false
    divisionEl.disabled = false
    roleEl.disabled = false
    if (hint) hint.classList.add('hidden')
    return
  }

  if (status.isClaimed) {
    // NIP ini sudah py akun login aktif -> TOLAK, cegah duplikat.
    if (submitBtn) submitBtn.disabled = true
    if (hint) {
      hint.innerText = `✕ NIP ${nip} sudah terdaftar & aktif atas nama ${status.fullName}. Kalau ini NIP kamu, silakan login lewat tab "Masuk / Login" (lupa password? hubungi Admin).`
      hint.className = 'text-[11px] text-red-700 bg-red-50 border border-red-200 rounded-lg p-2 leading-relaxed'
      hint.classList.remove('hidden')
    }
    return
  }

  // NIP sudah ditambahkan Admin, belum ada login -> auto-lengkap & kunci.
  nameEl.value = status.fullName || ''
  if (status.timKerja) divisionEl.value = status.timKerja
  roleEl.value = status.jabatan || ''
  nameEl.disabled = true
  divisionEl.disabled = true
  roleEl.disabled = true
  if (hint) {
    hint.innerText = `✓ Data ditemukan untuk NIP ini: ${status.fullName}. Tinggal isi email & password.`
    hint.className = 'text-[11px] text-emerald-700 bg-emerald-50 border border-emerald-200 rounded-lg p-2 leading-relaxed'
    hint.classList.remove('hidden')
  }
}

async function handleRegisterSubmit() {
  const btn = document.getElementById('register-submit-btn')
  const originalText = btn ? btn.innerText : ''
  try {
    const name = document.getElementById('reg-name').value.trim()
    const nip = document.getElementById('reg-nip').value.trim()
    const division = document.getElementById('reg-division').value
    const role = document.getElementById('reg-role').value.trim()
    const email = document.getElementById('reg-email').value.trim()
    const password = document.getElementById('reg-pass').value

    if (!name || !nip || !role || !email || !password) {
      alert('Semua kolom wajib diisi!')
      return
    }
    if (password.length < 6) {
      alert('Password minimal 6 karakter!')
      return
    }

    // Cek ulang (jaga-jaga event blur ke-skip) -- pastikan NIP belum
    // dipakai akun aktif lain sebelum benar-benar mendaftar.
    const nipStatus = await checkNipStatus(nip)
    if (nipStatus && nipStatus.isClaimed) {
      alert(`NIP ${nip} sudah terdaftar & aktif atas nama ${nipStatus.fullName}. Tidak bisa dipakai untuk daftar akun baru.`)
      return
    }

    if (btn) { btn.disabled = true; btn.innerHTML = '<i class="fa-solid fa-circle-notch fa-spin mr-2"></i>Mendaftarkan...' }
    const result = await signUpManual({ email, password, fullName: name, nip, timKerja: division, jabatan: role })

    if (result.session) {
      // Konfirmasi email nonaktif di project ini -> langsung dapat sesi.
      await handleAuthedSession(result.session)
      showToast('Akun berhasil dibuat. Selamat datang, ' + name + '!')
    } else {
      // Konfirmasi email aktif di project Supabase -> user harus cek inbox dulu.
      alert('Akun berhasil didaftarkan. Silakan cek email kamu untuk konfirmasi sebelum login.')
      toggleAuthTab('login')
    }
  } catch (err) {
    console.error('[SIMBAK] handleRegisterSubmit error:', err)
    alert('Gagal mendaftar: ' + (err.message || err))
  } finally {
    if (btn) { btn.disabled = false; btn.innerText = originalText }
  }
}

// ---------------------------------------------------------------
// UI HELPERS
// ---------------------------------------------------------------
function getNormaHours(act) {
  return act.normUnit === 'menit' ? act.normVal / 60 : act.normVal
}

// Jam yang masuk ke periode yang sedang dipilih (bukan total sepanjang waktu).
// Setiap kegiatan dibagi ke hari kerja pegawai itu dalam rentangnya.
function getEmployeeTotalHours(empId) {
  const emp = employees.find(e => e.id === empId)
  const workDays = new Set(emp && emp.workDays ? emp.workDays : ALL_WEEKDAYS)
  return activities
    .filter(a => a.empId === empId)
    .reduce((sum, a) => sum + activityHoursInPeriod(a, getNormaHours(a) * a.volume, workDays, holidaySet, selectedPeriod).hours, 0)
}

function getEmployeeWorkloadPercent(empId) {
  const hours = getEmployeeTotalHours(empId)
  return parseFloat(((hours / STANDARD_EFF_HOURS) * 100).toFixed(1))
}

function getWorkloadStatus(percent) {
  if (percent > 100) return { label: 'Overload', badgeClass: 'bg-red-100 text-red-800 border-red-200', textClass: 'text-red-600', barClass: 'bg-red-500' }
  if (percent >= 50) return { label: 'Optimal', badgeClass: 'bg-emerald-100 text-emerald-800 border-emerald-200', textClass: 'text-emerald-600', barClass: 'bg-emerald-500' }
  return { label: 'Underload', badgeClass: 'bg-amber-100 text-amber-800 border-amber-200', textClass: 'text-amber-600', barClass: 'bg-amber-500' }
}

function getActivityStatus(act) {
  if (act.progress >= 100) return { label: 'Selesai', class: 'bg-emerald-100 text-emerald-800 border-emerald-200' }
  const end = new Date(act.endDate)
  if (!act.endDate || isNaN(end)) return { label: 'Tanpa Deadline', class: 'bg-slate-100 text-slate-600 border-slate-200' }
  const diffDays = Math.ceil((end - new Date()) / (1000 * 60 * 60 * 24))
  if (diffDays < 0) return { label: 'Terlambat', class: 'bg-red-100 text-red-800 border-red-200' }
  if (diffDays <= 2) return { label: `Hampir Deadline (${diffDays} hr)`, class: 'bg-amber-100 text-amber-800 border-amber-200' }
  return { label: `Sedang Berjalan (${diffDays} hr)`, class: 'bg-blue-100 text-blue-800 border-blue-200' }
}

// --- DARK MODE ---
function handleThemeToggle(isDark, { skipCharts = false } = {}) {
  const html = document.documentElement
  const themeIcon = document.getElementById('theme-icon')
  const themeLabel = document.getElementById('theme-label-text')
  const profSwitch = byId('prof-theme-switch')
  if (profSwitch) profSwitch.checked = !!isDark

  // 1) Ganti tema SEKARANG (satu class di <html>, browser langsung menggambar ulang)
  if (isDark) {
    html.classList.add('dark')
    themeIcon.className = 'fa-solid fa-moon text-bps-blue text-lg'
    themeLabel.innerText = 'Dark Mode'
    localStorage.setItem('theme', 'dark')
  } else {
    html.classList.remove('dark')
    themeIcon.className = 'fa-solid fa-sun text-amber-500 text-lg'
    themeLabel.innerText = 'Light Mode'
    localStorage.setItem('theme', 'light')
  }

  // 2) Grafik (kerja berat) digambar ulang SETELAH tema terlihat berubah, dan hanya
  //    kalau grafiknya memang sedang tampil. Tab lain menggambar ulang saat dibuka.
  if (!skipCharts && currentUser) {
    requestAnimationFrame(() => setTimeout(() => {
      const tampil = ['dashboard', 'analytics'].some(t => {
        const el = byId(`tab-content-${t}`)
        return el && !el.classList.contains('hidden')
      })
      if (tampil) renderCharts()
    }, 0))
  }
}

function initTheme() {
  const savedTheme = localStorage.getItem('theme')
  const isDark = savedTheme ? savedTheme === 'dark' : window.matchMedia('(prefers-color-scheme: dark)').matches
  document.getElementById('theme-toggle-switch').checked = isDark
  handleThemeToggle(isDark, { skipCharts: true }) // refreshAllViews() sesudahnya sudah menggambar grafik
}

// --- EDIT PROFIL ---
function openModalProfile() {
  if (!currentUser) return
  const emp = employees.find(e => e.id === currentUser.empId) || employees[0]

  document.getElementById('profile-input-name').value = currentUser.name
  document.getElementById('profile-input-nip').value = emp ? emp.nip : ''
  document.getElementById('profile-preview-img').src = emp && emp.photo ? emp.photo : DEFAULT_PHOTO
  tempNewPhotoUrl = null
  closeCrop()

  document.getElementById('modal-profile').classList.remove('hidden')
}

function closeModalProfile() {
  document.getElementById('modal-profile').classList.add('hidden')
}

// Foto dari kamera HP bisa 3-8 MB. Disimpan mentah, ukuran itu ikut terunduh
// oleh SEMUA pegawai tiap membuka app. Dikecilkan jadi 256x256 JPEG (~15-30 KB).
function compressImageFile(file, size = 256, quality = 0.82) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file)
    const img = new Image()
    img.onload = () => {
      const side = Math.min(img.width, img.height) // potong tengah jadi persegi
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = size
      canvas.getContext('2d').drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size)
      URL.revokeObjectURL(url)
      resolve(canvas.toDataURL('image/jpeg', quality))
    }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('format gambar tidak didukung')) }
    img.src = url
  })
}

let cropState = null

async function previewProfilePhoto(event) {
  const file = event.target.files[0]
  if (!file) return
  openCropper(file)
}

function openCropper(file) {
  const panel = byId('crop-panel'), img = byId('crop-img')
  panel.classList.remove('hidden')
  const url = URL.createObjectURL(file)
  img.onload = () => { URL.revokeObjectURL(url); initCropState(img) }
  img.onerror = () => {
    URL.revokeObjectURL(url)
    closeCrop()
    showToast('Foto tidak bisa dibaca. Coba format JPG atau PNG.')
  }
  img.src = url
}

// Skala dasar = "cover" (gambar memenuhi lingkaran). zoom 1..3 di atasnya.
function initCropState(img) {
  const stage = byId('crop-stage').clientWidth
  const base = Math.max(stage / img.naturalWidth, stage / img.naturalHeight)
  const w = img.naturalWidth * base, h = img.naturalHeight * base
  cropState = { stage, base, zoom: 1, x: (stage - w) / 2, y: (stage - h) / 2, drag: null }
  img.style.width = img.naturalWidth + 'px'
  img.style.height = img.naturalHeight + 'px'
  byId('crop-zoom').value = 1
  renderCrop()
}

const cropScale = () => cropState.base * cropState.zoom

function renderCrop() {
  const st = cropState, img = byId('crop-img'), s = cropScale()
  const w = img.naturalWidth * s, h = img.naturalHeight * s
  // jangan sampai ada sisi lingkaran yang kosong
  st.x = Math.min(0, Math.max(st.stage - w, st.x))
  st.y = Math.min(0, Math.max(st.stage - h, st.y))
  img.style.transform = `translate(${st.x}px, ${st.y}px) scale(${s})`
}

// Zoom tetap berpusat di tengah lingkaran, tidak melompat.
function setCropZoom(z) {
  const st = cropState, oldS = cropScale()
  const cx = (st.stage / 2 - st.x) / oldS, cy = (st.stage / 2 - st.y) / oldS
  st.zoom = z
  const newS = cropScale()
  st.x = st.stage / 2 - cx * newS
  st.y = st.stage / 2 - cy * newS
  renderCrop()
}

function applyCrop() {
  if (!cropState) return
  const img = byId('crop-img'), st = cropState, s = cropScale()
  const side = st.stage / s
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 256
  canvas.getContext('2d').drawImage(img, -st.x / s, -st.y / s, side, side, 0, 0, 256, 256)
  tempNewPhotoUrl = canvas.toDataURL('image/jpeg', 0.85)
  byId('profile-preview-img').src = tempNewPhotoUrl
  closeCrop()
}

function closeCrop() {
  byId('crop-panel')?.classList.add('hidden')
  const img = byId('crop-img')
  if (img) img.removeAttribute('src')
  cropState = null
  document.querySelectorAll('input[type=file]').forEach(i => { i.value = '' })
}

async function handleSaveProfile(event) {
  event.preventDefault()
  const newName = document.getElementById('profile-input-name').value.trim()
  const newNip = document.getElementById('profile-input-nip').value.trim()

  if (!newName || !newNip) {
    alert('Nama dan NIP tidak boleh kosong!')
    return
  }

  const emp = employees.find(e => e.id === currentUser.empId)
  const sebelum = { name: currentUser.name, nip: emp ? emp.nip : newNip, photo: emp ? emp.photo : null }
  const namaBerubah = newName !== sebelum.name
  const nipBerubah = newNip !== sebelum.nip
  const fotoBaru = tempNewPhotoUrl

  // Tidak ada yang diubah (mis. cuma ganti tema -- tema sudah tersimpan saat tombolnya digeser)
  if (!namaBerubah && !nipBerubah && !fotoBaru) {
    closeModalProfile()
    showToast('Pengaturan tersimpan.')
    return
  }

  // 1) Terapkan ke layar SEKARANG, modal langsung tertutup (tanpa menunggu server)
  currentUser.name = newName
  if (emp) {
    emp.name = newName
    emp.nip = newNip
    if (fotoBaru) emp.photo = fotoBaru
  }
  tempNewPhotoUrl = null
  closeModalProfile()
  updateUserBadgeUI()
  renderDashboard()
  renderActivitiesTable()
  renderEmployeeGrid()
  if (namaBerubah) renderCharts() // nama pegawai tampil di label grafik
  showToast('Profil diperbarui.')

  // 2) Simpan ke server di belakang layar (satu permintaan, tanpa muat ulang semua data)
  try {
    const hasil = await updateOwnProfile(currentUser.userId, {
      fullName: newName,
      nip: newNip,
      avatarUrl: fotoBaru || undefined
    })
    if (!hasil) throw new Error('baris profil tidak ter-update (izin akses?)')
  } catch (err) {
    // 3) Gagal -> kembalikan tampilan ke kondisi semula dan beri tahu
    console.error('[SIMBAK] handleSaveProfile error:', err)
    currentUser.name = sebelum.name
    if (emp) {
      emp.name = sebelum.name
      emp.nip = sebelum.nip
      emp.photo = sebelum.photo
    }
    updateUserBadgeUI()
    renderDashboard()
    renderActivitiesTable()
    renderEmployeeGrid()
    if (namaBerubah) renderCharts()
    showToast('Gagal menyimpan, perubahan dibatalkan. Periksa koneksi lalu coba lagi.')
  }
}

// Foto, nama, NIP, jabatan di bar bawah (HP) dan halaman profil.
function renderOwnProfileUI(emp) {
  const photo = (emp && emp.photo) || DEFAULT_PHOTO
  const initials = currentUser.name.split(' ').map(n => n[0]).slice(0, 2).join('')
  const bImg = byId('bnav-avatar-img'), bTxt = byId('bnav-avatar-text')
  if (bImg && bTxt) {
    bImg.src = photo
    bImg.classList.remove('hidden')
    bTxt.classList.add('hidden')
    bTxt.innerText = initials
  }
  const pImg = byId('prof-avatar-img')
  if (pImg) pImg.src = photo
  if (byId('prof-name')) byId('prof-name').innerText = currentUser.name
  if (byId('prof-role')) byId('prof-role').innerText = emp ? emp.role : ''
  if (byId('prof-nip')) byId('prof-nip').innerText = emp ? `NIP ${emp.nip}` : ''
}

function updateUserBadgeUI() {
  if (!currentUser) return
  const emp = employees.find(e => e.id === currentUser.empId)
  renderOwnProfileUI(emp)

  document.getElementById('user-name-badge').innerText = currentUser.name

  const welcomeElem = document.getElementById('welcome-user-name')
  if (welcomeElem) welcomeElem.innerText = currentUser.name

  const initials = currentUser.name.split(' ').map(n => n[0]).slice(0, 2).join('')
  ;[['user-avatar-img', 'user-avatar-text'], ['header-avatar-img', 'header-avatar-text']].forEach(([imgId, textId]) => {
    const img = byId(imgId), txt = byId(textId)
    if (!img || !txt) return
    if (emp && emp.photo) {
      img.src = emp.photo
      img.classList.remove('hidden')
      txt.classList.add('hidden')
    } else {
      img.classList.add('hidden')
      txt.classList.remove('hidden')
      txt.innerText = initials
    }
  })
}

function toggleAuthTab(tab) {
  if (tab === 'login') {
    document.getElementById('auth-form-login').classList.remove('hidden')
    document.getElementById('auth-form-register').classList.add('hidden')
    document.getElementById('tab-btn-login').className = 'flex-1 py-2 rounded-lg bg-bps-blue text-white transition shadow'
    document.getElementById('tab-btn-register').className = 'flex-1 py-2 rounded-lg text-slate-300 hover:text-white transition'
  } else {
    document.getElementById('auth-form-login').classList.add('hidden')
    document.getElementById('auth-form-register').classList.remove('hidden')
    document.getElementById('tab-btn-register').className = 'flex-1 py-2 rounded-lg bg-bps-blue text-white transition shadow'
    document.getElementById('tab-btn-login').className = 'flex-1 py-2 rounded-lg text-slate-300 hover:text-white transition'
  }
}

function enterMainApp() {
  document.getElementById('auth-screen').classList.add('hidden')
  document.getElementById('complete-profile-screen').classList.add('hidden')
  const appEl = document.getElementById('main-app')
  appEl.classList.remove('hidden')
  appEl.classList.add('app-enter')

  updateUserBadgeUI()
  updateAdminGatedUI()
  initTheme()
  refreshAllViews()
  hideSkeleton()
}

// Tampilkan/sembunyikan elemen yang hanya boleh dipakai Admin
// (mis. "+ Tambah Kegiatan ABK", "+ Tambah Pegawai"). Elemen-elemen itu
// diberi class "admin-only" di index.html.
function updateAdminGatedUI() {
  const isAdmin = !!(currentUser && currentUser.isAdmin)
  document.querySelectorAll('.admin-only').forEach(el => {
    el.classList.toggle('hidden', !isAdmin)
  })
}

async function handleLogout() {
  await signOut()
}

const TAB_TITLES = {
  profile: 'Profil Saya',
  dashboard: 'Dashboard Beban Kerja',
  activities: 'Analisis Kegiatan (ABK)',
  employees: 'Direktori Pegawai',
  analytics: 'Visual Analytics'
}

function switchTab(tabName) {
  document.querySelectorAll('.tab-page').forEach(p => p.classList.add('hidden'))
  const targetPage = byId(`tab-content-${tabName}`)
  if (targetPage) targetPage.classList.remove('hidden')

  // Sidebar (laptop) + rail (tablet): satu set tombol yang sama, tampilannya diatur CSS
  document.querySelectorAll('.nav-btn').forEach(btn => {
    const aktif = btn.id === `nav-${tabName}`
    btn.classList.toggle('bg-bps-blue', aktif)
    btn.classList.toggle('text-white', aktif)
    btn.classList.toggle('shadow', aktif)
    btn.classList.toggle('nav-active', aktif)
    btn.classList.toggle('text-slate-300', !aktif)
    btn.classList.toggle('hover:bg-slate-800', !aktif)
    btn.classList.toggle('hover:text-white', !aktif)
    aktif ? btn.setAttribute('aria-current', 'page') : btn.removeAttribute('aria-current')
  })

  // Bar navigasi bawah (HP)
  document.querySelectorAll('.bnav-item').forEach(btn => {
    const aktif = btn.dataset.tab === tabName
    btn.classList.toggle('is-active', aktif)
    aktif ? btn.setAttribute('aria-current', 'page') : btn.removeAttribute('aria-current')
  })

  // Judul halaman ikut menu aktif (di HP/tablet tidak ada sidebar yang menunjukkan posisi)
  const titleEl = byId('page-title-dyn')
  if (titleEl) titleEl.textContent = TAB_TITLES[tabName] || ''

  // Pindah menu = mulai dari atas halaman
  const scroller = byId('main-scroll')
  if (scroller) scroller.scrollTo({ top: 0 })

  if (tabName === 'dashboard' || tabName === 'analytics') {
    setTimeout(() => renderCharts(), 100)
  }
}

// ---------------------------------------------------------------
// RENDER
// ---------------------------------------------------------------
function renderDashboard() {
  const totalEmps = employees.length || 1
  let totalWorkloadSum = 0, overloadCount = 0, optimalCount = 0, underloadCount = 0

  const empDataList = employees.map(emp => {
    const hours = getEmployeeTotalHours(emp.id)
    const percent = parseFloat(((hours / STANDARD_EFF_HOURS) * 100).toFixed(1))
    const status = getWorkloadStatus(percent)
    const actCount = activities.filter(a => a.empId === emp.id).length

    totalWorkloadSum += percent
    if (percent > 100) overloadCount++
    else if (percent >= 50) optimalCount++
    else underloadCount++

    return { ...emp, hours, percent, status, actCount }
  })

  animateNumber(byId('kpi-total-employees'), employees.length)
  animateNumber(byId('kpi-avg-workload'), totalWorkloadSum / totalEmps, { decimals: 1, suffix: '%' })
  animateNumber(byId('kpi-overload-count'), overloadCount)
  animateNumber(byId('kpi-optimal-count'), optimalCount)
  animateNumber(byId('kpi-underload-count'), underloadCount)

  const sorted = [...empDataList].sort((a, b) => b.percent - a.percent)
  const tbody = document.getElementById('dashboard-priority-table-body')
  tbody.innerHTML = ''

  sorted.forEach(emp => {
    const tr = document.createElement('tr')
    tr.className = 'hover:bg-slate-50 transition'
    tr.innerHTML = `
      <td data-primary class="py-3.5 px-4 sm:px-6 font-semibold text-slate-800">
        <div>${escapeHtml(emp.name)}</div>
        <div class="text-xs text-slate-400 font-normal">NIP: ${escapeHtml(emp.nip)}</div>
      </td>
      <td data-label="Fungsi / Tim" class="py-3.5 px-4 sm:px-6 text-slate-600">${escapeHtml(emp.division)}</td>
      <td data-label="Jumlah Kegiatan" class="py-3.5 px-4 sm:px-6 font-medium text-slate-700">${emp.actCount} Kegiatan</td>
      <td data-label="Total Jam" class="py-3.5 px-4 sm:px-6 font-bold text-slate-800">${emp.hours.toFixed(1)} Jam</td>
      <td data-label="Beban Kerja" class="py-3.5 px-4 sm:px-6 font-bold ${emp.status.textClass}">${emp.percent}%</td>
      <td data-label="Status" class="py-3.5 px-4 sm:px-6">
        <span class="inline-flex items-center px-2.5 py-1 rounded-md text-xs font-semibold border ${emp.status.badgeClass}">
          ${emp.status.label}
        </span>
      </td>
    `
    tbody.appendChild(tr)
  })
}

function renderActivitiesTable() {
  const rawQuery = byId('search-activity')?.value || ''
  const tokens = tokenize(rawQuery)
  const filterDiv = byId('filter-activity-division')?.value || 'ALL'
  const tbody = byId('activities-table-body')
  const countEl = byId('activity-result-count')
  tbody.innerHTML = ''

  const empById = new Map(employees.map(e => [e.id, e]))
  const filtered = activities.filter(act => {
    const emp = empById.get(act.empId)
    const hay = normalizeText(`${act.name} ${emp ? emp.name : ''} ${emp ? emp.division : ''}`)
    const matchesSearch = tokens.every(t => hay.includes(t))
    const matchesDiv = filterDiv === 'ALL' || (emp && emp.division === filterDiv)
    return matchesSearch && matchesDiv
  })

  if (countEl) {
    const aktif = tokens.length > 0 || filterDiv !== 'ALL'
    countEl.textContent = aktif ? `Menampilkan ${filtered.length} dari ${activities.length} kegiatan` : `${activities.length} kegiatan`
  }

  if (filtered.length === 0) {
    const pesan = tokens.length
      ? `Tidak ada kegiatan yang cocok dengan “${escapeHtml(rawQuery.trim())}”`
      : (activities.length ? 'Tidak ada kegiatan untuk filter ini.' : 'Belum ada kegiatan.')
    tbody.innerHTML = `<tr><td colspan="7" class="text-center py-10 text-slate-400"><i class="fa-regular fa-folder-open text-2xl mb-2 block"></i>${pesan}</td></tr>`
    return
  }

  filtered.forEach(act => {
    const emp = employees.find(e => e.id === act.empId)
    const totalHours = (getNormaHours(act) * act.volume).toFixed(1)
    const status = getActivityStatus(act)
    const isOwner = currentUser && currentUser.empId === act.empId
    const isAdmin = currentUser && currentUser.isAdmin
    const canManage = isAdmin || isOwner // admin: full edit; owner: hanya update progress (dikunci di modal)

    const tr = document.createElement('tr')
    tr.className = 'act-row hover:bg-slate-50 transition'
    tr.innerHTML = `
      <td data-primary class="py-3.5 px-4 sm:px-6 font-semibold text-slate-800">${highlightMatch(act.name, tokens)}<button type="button" class="act-toggle" aria-label="Buka rincian" aria-expanded="false"><i class="fa-solid fa-chevron-down text-[11px]"></i></button></td>
      <td data-label="Penanggung Jawab" class="py-3.5 px-4 sm:px-6 text-slate-700">
        <div class="font-bold">${emp ? highlightMatch(emp.name, tokens) : '-'}</div>
        <div class="text-[11px] text-slate-400">${emp ? escapeHtml(emp.division) : ''}</div>
      </td>
      <td data-label="Norma Waktu" class="act-detail py-3.5 px-4 sm:px-6 text-center font-medium">${act.normVal} ${act.normUnit}</td>
      <td data-label="Volume Target" class="act-detail py-3.5 px-4 sm:px-6 text-center font-medium">${act.volume} Target</td>
      <td data-label="Total Jam" class="act-detail py-3.5 px-4 sm:px-6 text-center font-bold text-bps-blue">${totalHours} h</td>
      <td data-label="Deadline & Status" class="act-detail py-3.5 px-4 sm:px-6">
        <span class="inline-block px-2.5 py-1 rounded-md text-[11px] font-bold border ${status.class}">
          ${status.label}
        </span>
      </td>
      <td data-label="Aksi" class="act-detail py-3.5 px-4 sm:px-6 text-center">
        ${canManage ? `
          <button onclick="openModalEditActivity('${act.id}')" title="${isAdmin ? 'Edit Kegiatan' : 'Update Progress'}" aria-label="${isAdmin ? 'Edit kegiatan' : 'Update progress'}" class="act-btn"><i class="fa-solid fa-pen-to-square ico-pen"></i></button>
          ${isAdmin ? `<button onclick="handleDeleteActivity('${act.id}')" title="Hapus Kegiatan" aria-label="Hapus kegiatan" class="act-btn act-del"><i class="fa-solid fa-trash-can ico-bin"></i></button>` : ''}
        ` : `<span class="text-xs text-slate-300 italic">-</span>`}
      </td>
    `
    tbody.appendChild(tr)
  })
}

// ---------------------------------------------------------------
// TAMBAH PEGAWAI LANGSUNG (khusus Admin) -- membuat baris profil tanpa
// akun login. Kalau pegawai itu nanti mau login sendiri, dia daftar
// manual terpisah (lihat catatan di supabase/schema.sql).
// ---------------------------------------------------------------
function openModalAddEmployee() {
  if (!currentUser || !currentUser.isAdmin) return
  byId('form-emp-id').value = ''
  byId('emp-form-title').textContent = 'Tambah Pegawai'
  byId('emp-form-submit').textContent = 'Simpan Pegawai'
  setWorkDayChecks([1, 2, 3, 4, 5])
  byId('emp-form-note').textContent = 'Pegawai ini belum punya akun login. Kalau nanti perlu login sendiri, dia bisa daftar manual lewat layar login (email asli + password).'
  document.getElementById('form-emp-name').value = ''
  document.getElementById('form-emp-nip').value = ''
  document.getElementById('form-emp-division').value = 'Subbagian Umum'
  document.getElementById('form-emp-role').value = ''
  document.getElementById('modal-add-employee').classList.remove('hidden')
}

// Admin: ubah data pegawai (nama, NIP, tim, jabatan) lewat form yang sama dengan "Tambah Pegawai".
function openModalEditEmployee() {
  if (!currentUser || !currentUser.isAdmin) return
  const emp = employees.find(e => e.id === detailEmpId)
  if (!emp) return
  byId('form-emp-id').value = emp.id
  byId('form-emp-name').value = emp.name === 'Tanpa Nama' ? '' : emp.name
  byId('form-emp-nip').value = emp.nip === '-' ? '' : emp.nip
  byId('form-emp-division').value = emp.division === '-' ? 'Subbagian Umum' : emp.division
  byId('form-emp-role').value = emp.role === '-' ? '' : emp.role
  byId('emp-form-title').textContent = 'Edit Data Pegawai'
  byId('emp-form-submit').textContent = 'Simpan Perubahan'
  setWorkDayChecks(emp.workDays || [1, 2, 3, 4, 5])
  byId('emp-form-note').textContent = 'Perubahan langsung tersimpan ke database dan berlaku untuk semua pengguna. NIP harus tetap unik.'
  closeModalEmployeeDetail()
  byId('modal-add-employee').classList.remove('hidden')
}

function setWorkDayChecks(days) {
  document.querySelectorAll('input[name="emp-wd"]').forEach(i => { i.checked = days.includes(Number(i.value)) })
}

function closeModalAddEmployee() {
  document.getElementById('modal-add-employee').classList.add('hidden')
}

async function handleSaveNewEmployee(event) {
  event.preventDefault()
  const fullName = document.getElementById('form-emp-name').value.trim()
  const nip = document.getElementById('form-emp-nip').value.trim()
  const timKerja = document.getElementById('form-emp-division').value
  const workDays = [...document.querySelectorAll('input[name="emp-wd"]:checked')].map(i => Number(i.value))
  if (!workDays.length) {
    alert('Pilih minimal satu hari kerja.')
    return
  }
  const jabatan = document.getElementById('form-emp-role').value.trim()

  if (!fullName || !nip || !jabatan) {
    alert('Nama, NIP, dan Jabatan wajib diisi!')
    return
  }

  const editId = byId('form-emp-id').value
  try {
    if (editId) {
      await updateEmployeeByAdmin(editId, { fullName, nip, timKerja, jabatan, workDays })
      await loadAllDataFromSupabase()
      closeModalAddEmployee()
      refreshAllViews()
      showToast('Data pegawai diperbarui.')
      return
    }
    await adminCreateEmployee({ fullName, nip, timKerja, jabatan, workDays })
    await loadAllDataFromSupabase()
    closeModalAddEmployee()
    refreshAllViews()
    showToast('Pegawai baru berhasil ditambahkan!')
  } catch (err) {
    console.error('[SIMBAK] handleSaveNewEmployee error:', err)
    alert(err.message && err.message.startsWith('NIP')
      ? err.message
      : 'Gagal menambahkan pegawai (cek koneksi/izin akses).')
  }
}

function renderEmployeeGrid(opts = {}) {
  const animate = !!opts.animate // animasi masuk hanya saat membuka tab, bukan tiap ketikan
  const rawQuery = byId('search-employee')?.value || ''
  const tokens = tokenize(rawQuery)
  const statusFilter = byId('filter-employee-status')?.value || 'ALL'
  const container = byId('employee-grid-container')
  const countEl = byId('employee-result-count')

  const metrics = new Map(employees.map(emp => {
    const percent = getEmployeeWorkloadPercent(emp.id)
    return [emp.id, { percent, status: getWorkloadStatus(percent), hours: getEmployeeTotalHours(emp.id) }]
  }))

  const filtered = employees.filter(emp => {
    const hay = normalizeText(`${emp.name} ${emp.role} ${emp.division} ${emp.nip}`)
    const matchesSearch = tokens.every(t => hay.includes(t))
    const matchesStatus = statusFilter === 'ALL' || metrics.get(emp.id).status.label.toUpperCase() === statusFilter
    return matchesSearch && matchesStatus
  })

  // Saat mencari: yang namanya diawali huruf yang diketik tampil duluan, lalu urut abjad.
  if (tokens.length) {
    const q0 = normalizeText(rawQuery).trim()
    const rank = emp => {
      const n = normalizeText(emp.name)
      if (n.startsWith(q0)) return 0
      if (n.split(/\s+/).some(w => tokens.some(t => w.startsWith(t)))) return 1
      if (tokens.every(t => n.includes(t))) return 2
      return 3
    }
    filtered.sort((x, y) => rank(x) - rank(y) || x.name.localeCompare(y.name, 'id'))
  }

  if (countEl) {
    const aktif = tokens.length > 0 || statusFilter !== 'ALL'
    countEl.textContent = aktif ? `Menampilkan ${filtered.length} dari ${employees.length} pegawai` : `${employees.length} pegawai`
  }

  container.innerHTML = ''

  if (filtered.length === 0) {
    const aktif = tokens.length > 0 || statusFilter !== 'ALL'
    const pesan = tokens.length
      ? `Tidak ada pegawai yang cocok dengan “${escapeHtml(rawQuery.trim())}”`
      : (aktif ? 'Tidak ada pegawai untuk filter ini.' : 'Belum ada pegawai.')
    container.innerHTML = `<div class="col-span-full text-center py-12 text-slate-400">
      <i class="fa-regular fa-face-frown text-3xl mb-3 block"></i>
      <p class="font-semibold text-slate-500">${pesan}</p>
      ${aktif ? '<button type="button" id="employee-reset-filter" class="mt-3 text-xs font-bold text-bps-blue hover:underline">Reset pencarian & filter</button>' : ''}
    </div>`
    const resetBtn = byId('employee-reset-filter')
    if (resetBtn) resetBtn.onclick = () => {
      byId('search-employee').value = ''
      byId('filter-employee-status').value = 'ALL'
      byId('search-employee-clear')?.classList.add('hidden')
      renderEmployeeGrid()
    }
    return
  }

  filtered.forEach((emp, i) => {
    const { hours, percent, status } = metrics.get(emp.id)

    const card = document.createElement('div')
    card.onclick = () => openModalEmployeeDetail(emp.id)
    card.className = 'bg-white p-4 sm:p-5 rounded-2xl border border-slate-200/80 shadow-sm cursor-pointer lift' + (animate ? ' fade-up' : '')
    if (animate) card.style.setProperty('--d', `${Math.min(i, 11) * 45}ms`)
    card.innerHTML = `
      <div class="flex items-center gap-3 mb-4">
        <img src="${escapeHtml(emp.photo || DEFAULT_PHOTO)}" alt="Foto ${escapeHtml(emp.name)}" loading="lazy" decoding="async" onerror="this.onerror=null;this.src='${DEFAULT_PHOTO}'" class="w-12 h-12 rounded-full object-cover border-2 border-slate-100">
        <div class="overflow-hidden">
          <p class="font-bold text-sm text-slate-800 truncate">${highlightMatch(emp.name, tokens)}</p>
          <p class="text-xs text-slate-500 truncate">${highlightMatch(emp.role, tokens)}</p>
          <span class="inline-block mt-1 text-[10px] font-semibold px-2 py-0.5 bg-blue-50 text-bps-blue rounded-md">${highlightMatch(emp.division, tokens)}</span>
        </div>
      </div>
      <div class="space-y-1.5">
        <div class="flex justify-between items-center text-[11px]">
          <span class="text-slate-400">Jam Kerja Efektif:</span>
          <span class="font-bold text-slate-700">${hours.toFixed(1)} / ${STANDARD_EFF_HOURS} h</span>
        </div>
        <div class="w-full bg-slate-100 rounded-full h-2 overflow-hidden">
          <div class="${status.barClass} h-2 rounded-full${animate ? ' bar-grow' : ''}" style="width: ${Math.min(percent, 100)}%"></div>
        </div>
        <div class="flex justify-between items-center text-[11px]">
          <span class="text-slate-400">Persentase Beban:</span>
          <span class="font-extrabold ${status.textClass}">${percent}% (${status.label})</span>
        </div>
      </div>

      <div class="mt-4 pt-3 border-t border-slate-100 flex items-center justify-between text-xs text-bps-blue font-bold">
        <span>Lihat Rincian Kegiatan ABK</span>
        <i class="fa-solid fa-chevron-right"></i>
      </div>
    `
    container.appendChild(card)
  })
}

// Warna chart mengikuti tema (Chart.js tidak otomatis ikut CSS).
function getChartTheme() {
  const dark = document.documentElement.classList.contains('dark')
  return dark
    ? { text: '#9db0bf', grid: 'rgba(255,255,255,0.08)', surface: '#16222d', standardBar: '#3d5468', pointBg: '#5aaaff', radarFill: 'rgba(90,170,255,0.25)', radarLine: '#5aaaff' }
    : { text: '#64748b', grid: 'rgba(0,0,0,0.08)', surface: '#ffffff', standardBar: '#E2E8F0', pointBg: '#002B49', radarFill: 'rgba(0,123,255,0.2)', radarLine: '#007BFF' }
}

function renderCharts() {
  const ct = getChartTheme()
  Chart.defaults.color = ct.text
  Chart.defaults.borderColor = ct.grid
  const divisions = ["Subbagian Umum", "Tim Statistik Sosial", "Tim Statistik Produksi", "Tim Statistik Distribusi", "Tim Nerwilis", "Tim IPDS"]
  const divAvgData = divisions.map(div => {
    const divEmps = employees.filter(e => e.division === div)
    if (divEmps.length === 0) return 0
    return parseFloat((divEmps.reduce((sum, e) => sum + getEmployeeWorkloadPercent(e.id), 0) / divEmps.length).toFixed(1))
  })

  const ctxDiv = document.getElementById('chartWorkloadByDivision')
  if (ctxDiv) {
    if (chartDivisionInstance) chartDivisionInstance.destroy()
    chartDivisionInstance = new Chart(ctxDiv, {
      type: 'bar',
      data: {
        labels: divisions.map(d => d.replace('Tim ', '')),
        datasets: [{ data: divAvgData, backgroundColor: divAvgData.map(v => v > 100 ? '#E63946' : (v >= 50 ? '#00A896' : '#FFB703')), borderRadius: 8 }]
      },
      options: { responsive: true, maintainAspectRatio: false, plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true, suggestedMax: 100 } } }
    })
  }

  const ctxStatus = document.getElementById('chartWorkloadStatus')
  if (ctxStatus) {
    let overload = 0, optimal = 0, underload = 0
    employees.forEach(e => {
      const pct = getEmployeeWorkloadPercent(e.id)
      if (pct > 100) overload++; else if (pct >= 50) optimal++; else underload++
    })

    if (chartStatusInstance) chartStatusInstance.destroy()
    chartStatusInstance = new Chart(ctxStatus, {
      type: 'doughnut',
      data: { labels: ['Overload', 'Optimal', 'Underload'], datasets: [{ data: [overload, optimal, underload], backgroundColor: ['#E63946', '#00A896', '#FFB703'], borderColor: ct.surface, borderWidth: 2 }] },
      options: { responsive: true, maintainAspectRatio: false }
    })
  }

  const ctxAnalyticsBar = document.getElementById('chartAnalyticsBar')
  if (ctxAnalyticsBar) {
    if (chartAnalyticsBarInstance) chartAnalyticsBarInstance.destroy()
    chartAnalyticsBarInstance = new Chart(ctxAnalyticsBar, {
      type: 'bar',
      data: {
        labels: employees.map(e => e.name.split(',')[0]),
        datasets: [
          { label: 'Jam Terisi', data: employees.map(e => getEmployeeTotalHours(e.id)), backgroundColor: '#007BFF', borderRadius: 6 },
          { label: 'Standar Jam (125h)', data: employees.map(() => STANDARD_EFF_HOURS), backgroundColor: ct.standardBar, borderRadius: 6 }
        ]
      },
      options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, suggestedMax: STANDARD_EFF_HOURS } } }
    })
  }

  const ctxAnalyticsRadar = document.getElementById('chartAnalyticsRadar')
  if (ctxAnalyticsRadar) {
    if (chartAnalyticsRadarInstance) chartAnalyticsRadarInstance.destroy()
    chartAnalyticsRadarInstance = new Chart(ctxAnalyticsRadar, {
      type: 'radar',
      data: {
        labels: divisions.map(d => d.replace('Tim ', '')),
        datasets: [{ label: 'Intensitas Workload (%)', data: divAvgData, backgroundColor: ct.radarFill, borderColor: ct.radarLine, pointBackgroundColor: ct.pointBg }]
      },
      options: { responsive: true, maintainAspectRatio: false, scales: { r: { beginAtZero: true, suggestedMax: 100, ticks: { backdropColor: 'transparent' } } } }
    })
  }

  // Ringkasan Analisis Beban Kerja Satker -- DIHITUNG dari data asli
  // (sebelumnya ini teks statis dari template, sekarang dinamis).
  const highestEl = document.getElementById('highest-section-info')
  const lowestEl = document.getElementById('lowest-section-info')
  const recEl = document.getElementById('recommendation-info')
  const divWithData = divisions
    .map((div, i) => ({ div, avg: divAvgData[i], count: employees.filter(e => e.division === div).length }))
    .filter(d => d.count > 0)

  if (divWithData.length === 0) {
    if (highestEl) highestEl.innerText = 'Belum ada data pegawai untuk dianalisis.'
    if (lowestEl) lowestEl.innerText = 'Belum ada data pegawai untuk dianalisis.'
    if (recEl) recEl.innerText = 'Tambahkan pegawai & kegiatan ABK dulu supaya rekomendasi bisa dihitung.'
  } else {
    const highest = divWithData.reduce((a, b) => (b.avg > a.avg ? b : a))
    const lowest = divWithData.reduce((a, b) => (b.avg < a.avg ? b : a))
    if (highestEl) highestEl.innerText = `${highest.div} memiliki rata-rata beban tertinggi (${highest.avg}%). ${highest.avg > 100 ? 'Disarankan untuk membagi tugas lapangan.' : 'Masih dalam batas wajar.'}`
    if (lowestEl) lowestEl.innerText = `${lowest.div} memiliki kapasitas paling longgar (sisa ${(100 - lowest.avg).toFixed(1)}%). Dapat diperdayakan untuk membantu fungsi lain.`
    if (recEl) {
      recEl.innerText = highest.avg > 100
        ? `Pertimbangkan realokasi sebagian tugas dari ${highest.div} ke ${lowest.div} untuk menyeimbangkan beban kerja.`
        : 'Beban kerja antar tim masih dalam batas wajar, belum ada yang perlu direalokasi.'
    }
  }
}

function populateAssigneeSelect() {
  const select = document.getElementById('form-activity-assignee')
  select.innerHTML = ''
  employees.forEach(emp => {
    const opt = document.createElement('option')
    opt.value = emp.id
    opt.text = `${emp.name} (${emp.division})`
    select.appendChild(opt)
  })
}

function calculateCalculatedHours() {
  const normVal = parseFloat(document.getElementById('form-activity-norm-val').value) || 0
  const normUnit = document.getElementById('form-activity-norm-unit').value
  const vol = parseFloat(document.getElementById('form-activity-volume').value) || 0
  const normInHours = normUnit === 'menit' ? normVal / 60 : normVal
  document.getElementById('form-activity-calc-preview').innerText = `${(normInHours * vol).toFixed(2)} Jam Efektif`
}

// Field yang dikunci buat pegawai (bukan admin): cuma "Penanggung Jawab"
// yang dikunci ke diri sendiri (nggak bisa nge-assign ke orang lain).
// Field lainnya (nama kegiatan, norma, volume, tanggal, progress) BOLEH
// diubah pegawai kalau itu kegiatan miliknya sendiri.
const OWNER_LOCKED_ACTIVITY_FIELDS = ['form-activity-assignee']

function setActivityFormLocked(locked) {
  OWNER_LOCKED_ACTIVITY_FIELDS.forEach(id => {
    const el = document.getElementById(id)
    if (el) el.disabled = locked
  })
  const hint = document.getElementById('modal-activity-lock-hint')
  if (hint) hint.classList.toggle('hidden', !locked)
}

function openModalAddActivity() {
  if (!currentUser) return
  const isAdmin = !!currentUser.isAdmin
  populateAssigneeSelect()
  document.getElementById('modal-activity-title').innerText = 'Tambah Kegiatan ABK Baru'
  document.getElementById('form-activity-id').value = ''
  document.getElementById('form-activity-name').value = ''
  document.getElementById('form-activity-norm-val').value = ''
  document.getElementById('form-activity-volume').value = ''
  document.getElementById('form-activity-start').value = '2026-09-10T08:00'
  document.getElementById('form-activity-end').value = '2026-09-25T16:00'
  document.getElementById('form-activity-progress').value = 0
  document.getElementById('form-activity-progress-label').innerText = '0%'

  if (!isAdmin) {
    // Pegawai cuma boleh bikin kegiatan buat dirinya sendiri.
    document.getElementById('form-activity-assignee').value = currentUser.empId
  }
  setActivityFormLocked(!isAdmin)
  calculateCalculatedHours()
  document.getElementById('modal-activity').classList.remove('hidden')
}

function openModalEditActivity(actId) {
  const act = activities.find(a => a.id === actId)
  if (!act) return
  const isAdmin = !!(currentUser && currentUser.isAdmin)
  const isOwner = currentUser && currentUser.empId === act.empId
  if (!isAdmin && !isOwner) return

  populateAssigneeSelect()
  setActivityFormLocked(!isAdmin)
  document.getElementById('modal-activity-title').innerText = isAdmin ? 'Edit Kegiatan ABK' : 'Edit Kegiatan Saya'
  document.getElementById('form-activity-id').value = act.id
  document.getElementById('form-activity-name').value = act.name
  document.getElementById('form-activity-assignee').value = act.empId
  document.getElementById('form-activity-norm-val').value = act.normVal
  document.getElementById('form-activity-norm-unit').value = act.normUnit || 'jam'
  document.getElementById('form-activity-volume').value = act.volume
  document.getElementById('form-activity-start').value = act.startDate || '2026-09-01T08:00'
  document.getElementById('form-activity-end').value = act.endDate || '2026-09-30T16:00'
  document.getElementById('form-activity-progress').value = act.progress || 0
  document.getElementById('form-activity-progress-label').innerText = (act.progress || 0) + '%'
  calculateCalculatedHours()
  document.getElementById('modal-activity').classList.remove('hidden')
}

function closeModalActivity() {
  document.getElementById('modal-activity').classList.add('hidden')
}

async function handleSaveActivity(event) {
  event.preventDefault()
  const id = document.getElementById('form-activity-id').value
  const isAdmin = !!(currentUser && currentUser.isAdmin)
  const name = document.getElementById('form-activity-name').value
  let empId = document.getElementById('form-activity-assignee').value
  if (!isAdmin) empId = currentUser.empId // paksa ke diri sendiri, jaga-jaga field ke-utak-atik
  if (!isAdmin && !id && empId !== currentUser.empId) return // pegawai cuma boleh assign ke diri sendiri
  const normVal = parseFloat(document.getElementById('form-activity-norm-val').value)
  const normUnit = document.getElementById('form-activity-norm-unit').value
  const volume = parseFloat(document.getElementById('form-activity-volume').value)
  const startDate = document.getElementById('form-activity-start').value
  const endDate = document.getElementById('form-activity-end').value
  const progress = parseInt(document.getElementById('form-activity-progress').value)

  const payload = { name, empId, normVal, normUnit, volume, startDate, endDate, progress }

  try {
    if (id) {
      await updateActivity(id, payload)
      showToast('Kegiatan ABK diperbarui!')
    } else {
      await insertActivity(payload)
      showToast('Kegiatan ABK baru ditambahkan!')
    }
    await loadAllDataFromSupabase()

    closeModalActivity()
    refreshAllViews()
  } catch (err) {
    console.error('[SIMBAK] handleSaveActivity error:', err)
    showToast('Gagal menyimpan kegiatan (cek koneksi/izin akses).')
  }
}

async function handleDeleteActivity(actId) {
  if (!confirm('Yakin ingin menghapus kegiatan ini?')) return
  try {
    await deleteActivity(actId)
    await loadAllDataFromSupabase()
    showToast('Kegiatan dihapus.')
    refreshAllViews()
  } catch (err) {
    console.error('[SIMBAK] handleDeleteActivity error:', err)
    showToast('Gagal menghapus kegiatan (cek koneksi/izin akses).')
  }
}

let detailEmpId = null

function openModalEmployeeDetail(empId) {
  const emp = employees.find(e => e.id === empId)
  if (!emp) return
  detailEmpId = empId
  byId('modal-emp-edit-btn')?.classList.toggle('hidden', !(currentUser && currentUser.isAdmin))

  const hours = getEmployeeTotalHours(emp.id).toFixed(1)
  const percent = getEmployeeWorkloadPercent(emp.id)
  const status = getWorkloadStatus(percent)
  const empActivities = activities.filter(a => a.empId === emp.id)

  document.getElementById('modal-emp-photo').src = emp.photo || DEFAULT_PHOTO
  document.getElementById('modal-emp-name').innerText = emp.name
  document.getElementById('modal-emp-role-div').innerText = `${emp.role} • ${emp.division}`
  document.getElementById('modal-emp-hours').innerText = `${hours} Jam`
  document.getElementById('modal-emp-percent').innerText = `${percent}%`

  const badgeEl = document.getElementById('modal-emp-status-badge')
  badgeEl.innerText = status.label
  badgeEl.className = `mt-1 inline-block px-2.5 py-0.5 text-xs font-semibold rounded-md border ${status.badgeClass}`

  const listTbody = document.getElementById('modal-emp-activities-list')
  listTbody.innerHTML = ''

  if (empActivities.length === 0) {
    listTbody.innerHTML = `<tr><td colspan="6" class="p-4 text-center text-slate-400 italic">Belum ada kegiatan yang dialokasikan.</td></tr>`
  } else {
    empActivities.forEach(a => {
      const actStatus = getActivityStatus(a)
      const totalHours = (getNormaHours(a) * a.volume).toFixed(1)
      const tr = document.createElement('tr')
      tr.innerHTML = `
        <td data-primary class="p-3 font-semibold text-slate-800">${escapeHtml(a.name)}</td>
        <td data-label="Norma Waktu" class="p-3 text-center">${a.normVal} ${a.normUnit}</td>
        <td data-label="Target" class="p-3 text-center">${a.volume} Target</td>
        <td data-label="Total Jam" class="p-3 text-center font-bold text-bps-blue">${totalHours} h</td>
        <td data-label="Progress" class="p-3">
          <div class="space-y-1">
            <div class="w-full bg-slate-200 rounded-full h-1.5 overflow-hidden">
              <div class="bg-bps-blue h-1.5 rounded-full" style="width: ${a.progress}%"></div>
            </div>
            <div class="text-[10px] text-slate-400 font-semibold">${a.progress}% Selesai</div>
          </div>
        </td>
        <td data-label="Status" class="p-3 text-center">
          <span class="inline-block px-2 py-0.5 rounded text-[10px] font-bold border ${actStatus.class}">${actStatus.label}</span>
        </td>
      `
      listTbody.appendChild(tr)
    })
  }

  document.getElementById('modal-employee-detail').classList.remove('hidden')
}

function closeModalEmployeeDetail() {
  document.getElementById('modal-employee-detail').classList.add('hidden')
}

function showToast(msg) {
  const toast = document.getElementById('toast')
  document.getElementById('toast-message').innerText = msg
  toast.classList.remove('translate-y-20', 'opacity-0')
  toast.classList.add('translate-y-0', 'opacity-100')
  setTimeout(() => {
    toast.classList.remove('translate-y-0', 'opacity-100')
    toast.classList.add('translate-y-20', 'opacity-0')
  }, 3000)
}

function refreshAllViews() {
  renderDashboard()
  renderActivitiesTable()
  renderEmployeeGrid({ animate: true })
  renderCharts()
}

function exportAllCSV() {
  let csvContent = "data:text/csv;charset=utf-8,NIP,Nama Pegawai,Fungsi/Tim,Total Jam Effective,Kapasitas Std (Jam),Beban Kerja (%),Status\n"
  employees.forEach(e => {
    const hours = getEmployeeTotalHours(e.id).toFixed(1)
    const percent = getEmployeeWorkloadPercent(e.id)
    const status = getWorkloadStatus(percent).label
    csvContent += `"${e.nip}","${e.name}","${e.division}",${hours},${STANDARD_EFF_HOURS},${percent}%,"${status}"\n`
  })
  const encodedUri = encodeURI(csvContent)
  const link = document.createElement("a")
  link.setAttribute("href", encodedUri)
  link.setAttribute("download", `SI-BEBAN_BPS_Flores_Timur_Report.csv`)
  document.body.appendChild(link)
  link.click()
  document.body.removeChild(link)
  showToast("Laporan CSV diunduh!")
}

// ---------------------------------------------------------------
// EXPOSE ke window (supaya onclick="..." di HTML tetap jalan)
// ---------------------------------------------------------------
Object.assign(window, {
  handleGoogleSignIn,
  handleCompleteProfileSubmit,
  handleLoginSubmit,
  handleRegisterSubmit,
  handleRegNipBlur,
  handleCpNipBlur,
  handleThemeToggle,
  openModalProfile,
  closeModalProfile,
  previewProfilePhoto,
  handleSaveProfile,
  toggleAuthTab,
  handleLogout,
  switchTab,
  populateAssigneeSelect,
  calculateCalculatedHours,
  openModalAddActivity,
  openModalEditActivity,
  closeModalActivity,
  handleSaveActivity,
  handleDeleteActivity,
  openModalEmployeeDetail,
  closeModalEmployeeDetail,
  openModalAddEmployee,
  openModalEditEmployee,
  closeModalAddEmployee,
  handleSaveNewEmployee,
  exportAllCSV
})

// ---------------------------------------------------------------
// START
// ---------------------------------------------------------------
init()