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

  // Роль проверяем ЯВНО, не полагаясь на RLS: политика
  // «roadmaps: student read member» пускает к строке программы и ученика,
  // который в ней состоит, а ниже отчёт читается service-role клиентом в
  // обход RLS — без этой проверки ученик увидел бы баллы всей группы.
  const { data: profile } = await supabase
    .from('profiles').select('role, organization_id').eq('id', user.id).single()
  if (!profile || !['teacher', 'admin'].includes(profile.role)) notFound()

  const { data: roadmap } = await supabase
    .from('roadmaps').select('id, title, subject, created_by, organization_id').eq('id', id).single()
  if (!roadmap) notFound()
  // Учитель — только свою программу, админ — любую в своей организации
  // (та же граница, что в authorizeRoadmap и /api/assignments/[id]/stats)
  const allowed = profile.role === 'admin'
    ? roadmap.organization_id === profile.organization_id
    : roadmap.created_by === user.id
  if (!allowed) notFound()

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
