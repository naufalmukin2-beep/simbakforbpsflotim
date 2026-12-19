// Pembagian jam kegiatan ke hari kerja pegawai (per bulan).
// Hari: 1 = Senin ... 5 = Jumat, 6 = Sabtu, 7 = Minggu (ISO).
const MAX_DAYS = 3700 // pengaman: rentang > ~10 tahun dianggap tidak valid

const pad = n => String(n).padStart(2, '0')
const toKey = d => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
const fromKey = k => new Date(Number(k.slice(0, 4)), Number(k.slice(5, 7)) - 1, Number(k.slice(8, 10)))

// Hitung hari kerja (sesuai pola pegawai, tanpa hari libur) dalam rentang tanggal inklusif.
export function countWorkDays(startKey, endKey, workDays, holidays) {
  if (!startKey || !endKey || endKey < startKey) return 0
  const cur = fromKey(startKey), end = fromKey(endKey)
  let count = 0, guard = 0
  while (cur <= end && guard++ < MAX_DAYS) {
    const dow = cur.getDay() || 7
    if (workDays.has(dow) && !holidays.has(toKey(cur))) count++
    cur.setDate(cur.getDate() + 1)
  }
  return count
}

// Jam kegiatan yang jatuh di bulan tertentu (periodKey = 'YYYY-MM').
// Total jam dibagi rata ke hari kerja pegawai dalam rentang kegiatan.
// status: 'ok' | 'no-date' | 'invalid' | 'no-workday'
export function activityHoursInPeriod(act, totalHours, workDays, holidays, periodKey) {
  const s = (act.startDate || '').slice(0, 10)
  const e = (act.endDate || '').slice(0, 10)
  if (!s || !e) return { hours: 0, status: 'no-date' }
  if (e < s) return { hours: 0, status: 'invalid' }

  const totalDays = countWorkDays(s, e, workDays, holidays)
  if (totalDays === 0) return { hours: 0, status: 'no-workday' }

  const monthStart = `${periodKey}-01`
  const lastDay = fromKey(monthStart)
  lastDay.setMonth(lastDay.getMonth() + 1)
  lastDay.setDate(0)
  const monthEnd = toKey(lastDay)

  const from = s > monthStart ? s : monthStart
  const to = e < monthEnd ? e : monthEnd
  const days = countWorkDays(from, to, workDays, holidays)
  return { hours: (totalHours * days) / totalDays, status: 'ok' }
}

export const ALL_WEEKDAYS = [1, 2, 3, 4, 5]