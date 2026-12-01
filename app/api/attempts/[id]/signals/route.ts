import { NextResponse } from 'next/server'
import { z } from 'zod'
import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { getAuthUser } from '@/lib/supabase/auth-user'
import { zUuid } from '@/lib/uuid'
import { assessTaskForStudent, median, type TaskSignals } from '@/lib/attempts/integrity'

// Приращения счётчиков поведения по заданиям попытки — признаки списывания
// (миграция 118, клиент — components/test-player/useIntegritySignals.ts).
// Владение попыткой, её статус и принадлежность заданий тесту проверяет сама
// add_attempt_task_signals: она пишет только в незавершённую попытку этого
// ученика, поэтому здесь — один запрос без предварительного чтения попытки.

const count = z.number().int().min(0)
const schema = z.object({
  rows: z.array(z.object({
    task_id: zUuid(),
    active_ms: count.optional(),
    away_count: count.optional(),
    away_ms: count.optional(),
    paste_count: count.optional(),
    pasted_chars: count.optional(),
    typed_inputs: count.optional(),
    away_paste_count: count.optional(),
    blind_paste_count: count.optional(),
  })).min(1).max(200),
})

export async function POST(
  request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: attemptId } = await params
  const supabase = await createClient()
  const { data: { user } } = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const parsed = schema.safeParse(await request.json().catch(() => null))
  if (!parsed.success || !zUuid().safeParse(attemptId).success) {
    return NextResponse.json({ error: 'Invalid body' }, { status: 400 })
  }

  const { error } = await createAdminClient().rpc('add_attempt_task_signals', {
    p_attempt_id: attemptId,
    p_student_id: user.id,
    p_rows: parsed.data.rows,
  })
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ ok: true })
}

const SIGNAL_COLUMNS = 'task_id, active_ms, away_count, away_ms, paste_count, pasted_chars, typed_inputs, away_paste_count, blind_paste_count'

// Предупреждение ученику перед сдачей ДЗ: по каким заданиям есть признаки
// списывания (без опоры на правильность — см. assessTaskForStudent). Только
// своя незавершённая попытка; медиана — по сданным попыткам с теми же заданиями.
export async function GET(
  _request: Request,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id: attemptId } = await params
  if (!zUuid().safeParse(attemptId).success) return NextResponse.json({ error: 'Invalid id' }, { status: 400 })
  const supabase = await createClient()
  const { data: { user } } = await getAuthUser(supabase)
  if (!user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

  const admin = createAdminClient()
  const { data: attempt } = await admin
    .from('attempts')
    .select('student_id, status')
    .eq('id', attemptId)
    .maybeSingle()
  if (!attempt || attempt.student_id !== user.id) return NextResponse.json({ error: 'Not found' }, { status: 404 })
  if (attempt.status !== 'in_progress') return NextResponse.json({ tasks: {} })

  const { data: own, error } = await admin
    .from('attempt_task_signals')
    .select(SIGNAL_COLUMNS)
    .eq('attempt_id', attemptId)
    .limit(200)
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  if (!own?.length) return NextResponse.json({ tasks: {} })

  const { data: others } = await admin
    .from('attempt_task_signals')
    .select('task_id, active_ms, attempts!inner(status)')
    .in('task_id', own.map((s) => s.task_id))
    .in('attempts.status', ['submitted', 'checked'])
    .neq('attempt_id', attemptId)
    .limit(5000)
  const byTask = new Map<string, number[]>()
  for (const r of others ?? []) byTask.set(r.task_id, [...(byTask.get(r.task_id) ?? []), r.active_ms])

  const tasks: Record<string, string[]> = {}
  for (const s of own as TaskSignals[]) {
    const reasons = assessTaskForStudent(s, median(byTask.get(s.task_id) ?? []))
    if (reasons.length) tasks[s.task_id] = reasons
  }
  return NextResponse.json({ tasks })
}
