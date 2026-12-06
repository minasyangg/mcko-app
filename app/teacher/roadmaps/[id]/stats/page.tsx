import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { redirect, notFound } from 'next/navigation'
import { getAuthUser } from '@/lib/supabase/auth-user'
import { getRoadmapStats } from '@/lib/roadmaps/stats'
import { RoadmapStatsClient } from '@/components/teacher/RoadmapStatsClient'

export const metadata = { title: 'Статистика программы' }

/** По умолчанию — последние 30 дней */
function defaultPeriod(): { from: string; to: string } {
  const to = new Date()
  const from = new Date(to)
  from.setDate(from.getDate() - 29)
  return { from: from.toISOString().slice(0, 10), to: to.toISOString().slice(0, 10) }
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

export default async function RoadmapStatsPage({
  params, searchParams,
}: {
  params: Promise<{ id: string }>
  searchParams: Promise<{ from?: string; to?: string }>
}) {
  const { id } = await params
  const { from: fromRaw, to: toRaw } = await searchParams

  const supabase = await createClient()
  const { data: { user } } = await getAuthUser(supabase)
  if (!user) redirect('/login')

  // RLS: учитель видит свою программу, админ — программы своей организации
  const { data: roadmap } = await supabase
    .from('roadmaps').select('id, title, subject').eq('id', id).single()
  if (!roadmap) notFound()

  const def = defaultPeriod()
  const period = {
    from: fromRaw && DATE_RE.test(fromRaw) ? fromRaw : def.from,
    to: toRaw && DATE_RE.test(toRaw) ? toRaw : def.to,
  }
  // перепутанные местами даты не роняют отчёт, а меняются местами
  if (period.from > period.to) [period.from, period.to] = [period.to, period.from]

  // Доступ уже проверен выборкой через RLS выше; дальше читаем попытки и
  // ответы service-role клиентом — иначе RLS учителя отсечёт часть строк
  const stats = await getRoadmapStats(createAdminClient(), id, period)
  if (!stats) notFound()

  return <RoadmapStatsClient stats={stats} subject={roadmap.subject} />
}
