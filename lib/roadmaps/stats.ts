import type { SupabaseClient } from '@supabase/supabase-js'
import type { Database } from '@/types/database'
import { visibleTopicsInTreeOrder, type RoadmapTopicRow } from '@/lib/roadmaps/topic-order'
import { isCopiedAnswer, type TaskSignals } from '@/lib/attempts/integrity'

type Client = SupabaseClient<Database>

// Статистика программы за период (кнопка «Статистика» на странице программы).
// Считается по СДАННЫМ попыткам: период фильтрует attempts.submitted_at, а не
// дату выдачи задания — учителя интересует «что ученики сделали за эти даты».
// Задание попадает в отчёт, если в периоде есть хотя бы одна его сдача.
//
// Источник правды по баллам — student_final_results (накопительный итог по
// назначению, см. lib/grading/finalize.ts), но итог не привязан к периоду,
// поэтому баллы здесь берутся из самих попыток периода: это ответ на вопрос
// «как написали в эти даты», а не «сколько в сумме набрано за всё время».

/** Попытка считается сданной (и попадает в период) в этих статусах */
const SUBMITTED = ['submitted', 'checked'] as const

export interface StatsPeriod {
  /** YYYY-MM-DD, включительно */
  from: string
  /** YYYY-MM-DD, включительно (до конца суток) */
  to: string
}

export interface StudentStatRow {
  student_id: string
  full_name: string
  /** Сдано работ за период */
  submitted: number
  /** Заданий программы, доступных ученику в периоде */
  assigned: number
  /** Средний процент по сданным работам периода; null — ничего не сдавал */
  avg_pct: number | null
  score: number
  max_score: number
  /** Сдано после дедлайна */
  late: number
  /** Отметок «н» на очных работах периода */
  absent: number
  /** Суммарное активное время на работах периода, мс (118) */
  active_ms: number
  /** Заданий, где ответ вставлен из буфера (118) */
  copied_tasks: number
  /** Самое слабое задание ученика: процент ниже всех */
  weakest: { title: string; pct: number } | null
}

export interface AssignmentStatRow {
  assignment_id: string
  title: string
  kind: 'homework' | 'test'
  topic_title: string
  mode: 'online' | 'offline'
  ends_at: string | null
  /** Сдали за период */
  submitted: number
  /** Кому выдано (учеников программы) */
  assigned: number
  avg_pct: number | null
  /** Сдали после дедлайна */
  late: number
  absent: number
  /** Медианное активное время на работу, мс; null — нет данных */
  median_active_ms: number | null
}

export interface TaskStatRow {
  task_id: string
  assignment_title: string
  /** Тест, которому принадлежит задание — чтобы открыть его в предпросмотре */
  test_id: string | null
  task_number: number
  prompt: string
  max_score: number
  answered: number
  /** Доля верных среди ответивших, 0..100 */
  correct_pct: number
}

export interface WeekPoint {
  /** Понедельник недели, YYYY-MM-DD */
  week: string
  submitted: number
  avg_pct: number | null
}

export interface RoadmapStats {
  id: string
  title: string
  period: StatsPeriod
  students_total: number
  /** Сдали хотя бы одну работу периода */
  students_active: number
  assignments_in_period: number
  submitted_total: number
  avg_pct: number | null
  late_total: number
  absent_total: number
  /** Данные о добросовестности собираются только с 27.11.2026 (миграция 118) */
  copied_total: number
  students: StudentStatRow[]
  assignments: AssignmentStatRow[]
  /** Самые проваленные задания тестов (до 15) */
  hardest_tasks: TaskStatRow[]
  weeks: WeekPoint[]
}

const pct = (score: number, max: number): number | null =>
  max > 0 ? Math.round((score / max) * 1000) / 10 : null

/**
 * Повтор одиночного запроса: связь до Supabase рвётся по таймауту, и без
 * повтора базовая выборка (темы, участники, попытки) роняла бы всю страницу
 * в «не найдено» вместо отчёта.
 */
async function withRetry<T>(run: () => PromiseLike<{ data: T | null }>, tries = 3): Promise<T | null> {
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const { data, error } = await run() as { data: T | null; error?: { message: string } | null }
      if (error) throw new Error(error.message)
      return data
    } catch {
      if (attempt === tries) return null
      await new Promise(r => setTimeout(r, 400 * attempt))
    }
  }
  return null
}

/**
 * Выборка по списку id частями. Один `.in()` на сотни id — это длинный URL и
 * тяжёлый запрос, который на слабой сети обрывается по таймауту и уносит с
 * собой весь отчёт. Частями запрос дешевле, а сбой одной части теряет только
 * её: разбор по заданиям важен, но не настолько, чтобы ронять статистику.
 */
async function selectInChunks<T>(
  ids: string[],
  chunkSize: number,
  // PostgREST-билдер — thenable, а не Promise, поэтому тип именно такой
  run: (chunk: string[]) => PromiseLike<{ data: T[] | null }>,
): Promise<T[]> {
  const chunks: string[][] = []
  for (let i = 0; i < ids.length; i += chunkSize) chunks.push(ids.slice(i, i + chunkSize))

  // Части идут параллельно: последовательно в большой группе набегали бы
  // десятки запросов подряд и страница открывалась бы секундами. Параллелизм
  // ограничен, чтобы не открывать разом сотню соединений к Supabase.
  const CONCURRENCY = 4
  // Общий бюджет на выборку: при обрывах связи каждая часть ждёт свой таймаут,
  // и без этого ограничения страница висела бы минутами вместо того, чтобы
  // показать отчёт по уже полученным данным.
  const deadline = Date.now() + 20_000
  const out: T[] = []
  for (let i = 0; i < chunks.length; i += CONCURRENCY) {
    if (Date.now() > deadline) break
    const wave = await Promise.all(chunks.slice(i, i + CONCURRENCY).map(async chunk => {
      // Одиночный обрыв связи до Supabase — обычное дело, поэтому часть
      // повторяется; после двух неудач она пропускается, и отчёт строится по
      // тому, что получено, вместо того чтобы упасть целиком.
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const { data, error } = await run(chunk) as { data: T[] | null; error?: { message: string } | null }
          if (error) throw new Error(error.message)
          return data ?? []
        } catch {
          if (attempt === 2) return []
          await new Promise(r => setTimeout(r, 400))
        }
      }
      return []
    }))
    for (const rows of wave) out.push(...rows)
  }
  return out
}

// Своя медиана, а не median() из integrity: там порог «меньше трёх значений —
// null» защищает вывод о списывании, здесь же медиана времени по заданию
// полезна и для двух сдавших.
function medianOf(values: number[]): number | null {
  if (values.length === 0) return null
  const v = [...values].sort((a, b) => a - b)
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : Math.round((v[mid - 1] + v[mid]) / 2)
}

/** Понедельник недели даты (ISO), YYYY-MM-DD */
function weekStart(iso: string): string {
  const d = new Date(iso)
  const day = (d.getUTCDay() + 6) % 7
  d.setUTCDate(d.getUTCDate() - day)
  return d.toISOString().slice(0, 10)
}

export async function getRoadmapStats(
  admin: Client,
  roadmapId: string,
  period: StatsPeriod,
): Promise<RoadmapStats | null> {
  const roadmap = await withRetry<{ id: string; title: string; group_id: string | null }>(() => admin
    .from('roadmaps')
    .select('id, title, group_id')
    .eq('id', roadmapId)
    .single())
  if (!roadmap) return null

  const fromIso = `${period.from}T00:00:00.000Z`
  const toIso = `${period.to}T23:59:59.999Z`

  const [topicsRaw, members] = await Promise.all([
    withRetry<RoadmapTopicRow[]>(() => admin.from('roadmap_topics')
      .select('id, roadmap_id, parent_id, title, sort_order, visible_to_students')
      .eq('roadmap_id', roadmapId).order('sort_order').limit(1000)),
    roadmap.group_id
      ? withRetry<{ user_id: string }[]>(() => admin.from('group_members').select('user_id').eq('group_id', roadmap.group_id!).limit(1000))
      : Promise.resolve([] as { user_id: string }[]),
  ])
  const topics = (topicsRaw ?? []) as RoadmapTopicRow[]
  const topicTitle = new Map(topics.map(t => [t.id, t.title]))
  // Темы, скрытые от учеников, в статистику не идут — как в мониторинге
  const topicIds = visibleTopicsInTreeOrder(topics, roadmapId).map(e => e.topic.id)
  const studentIds = (members ?? []).map(m => m.user_id)

  const empty: RoadmapStats = {
    id: roadmap.id, title: roadmap.title, period,
    students_total: studentIds.length, students_active: 0,
    assignments_in_period: 0, submitted_total: 0, avg_pct: null,
    late_total: 0, absent_total: 0, copied_total: 0,
    students: [], assignments: [], hardest_tasks: [], weeks: [],
  }
  if (topicIds.length === 0 || studentIds.length === 0) return empty

  type AssignmentRow = {
    id: string; roadmap_topic_id: string | null; kind: string | null
    ends_at: string | null; mode: string; test_version_id: string
    test_versions: { tests: { id: string; title: string; kind: string } | null } | null
  }
  const assignmentRows = await withRetry<AssignmentRow[]>(() => admin
    .from('assignments')
    .select(`
      id, roadmap_topic_id, kind, ends_at, mode, test_version_id,
      test_versions!test_version_id ( tests!test_id ( id, title, kind ) )
    `)
    .in('roadmap_topic_id', topicIds).limit(2000) as unknown as PromiseLike<{ data: AssignmentRow[] | null }>)
  const assignments = assignmentRows ?? []
  if (assignments.length === 0) return empty

  const assignmentIds = assignments.map(a => a.id)

  // Попытки периода: только сдача попала в [from; to]. Очные работы (116)
  // сюда входят наравне с онлайновыми — у них submitted_at = полдень дня
  // проведения (lib/assignments/offline.ts).
  type AttemptRow = {
    id: string; assignment_id: string; student_id: string; status: string
    score: number | null; max_score: number | null
    submitted_at: string | null; submitted_late: boolean | null
  }
  const [attemptsRaw, profiles, absences] = await Promise.all([
    withRetry<AttemptRow[]>(() => admin.from('attempts')
      .select('id, assignment_id, student_id, status, score, max_score, submitted_at, submitted_late')
      .in('assignment_id', assignmentIds)
      .in('student_id', studentIds)
      .in('status', SUBMITTED)
      .gte('submitted_at', fromIso)
      .lte('submitted_at', toIso)
      // предохранитель: выборка и так сужена программой и периодом
      .limit(20000)),
    withRetry<{ id: string; full_name: string }[]>(() =>
      admin.from('profiles').select('id, full_name').in('id', studentIds).limit(1000)),
    withRetry<{ assignment_id: string; student_id: string }[]>(() => admin.from('assignment_absences')
      .select('assignment_id, student_id')
      .in('assignment_id', assignments.filter(a => a.mode === 'offline').map(a => a.id)).limit(20000)),
  ])
  const attempts = attemptsRaw ?? []
  const nameById = new Map((profiles ?? []).map(p => [p.id, p.full_name]))

  // Лучшая попытка на пару (назначение, ученик) за период: если ученик
  // пересдавал внутри периода, в среднем проценте учитывается лучший
  // результат — как и в накопительном итоге программы.
  const bestByKey = new Map<string, typeof attempts[number]>()
  const lateKeys = new Set<string>()
  for (const a of attempts) {
    const key = `${a.assignment_id}_${a.student_id}`
    const prev = bestByKey.get(key)
    // −1 для попытки без максимума: такая не вытеснит нормальную, но и
    // единственной в своём ключе останется (её вытеснять нечем)
    const score = pct(a.score ?? 0, a.max_score ?? 0) ?? -1
    const prevScore = prev ? pct(prev.score ?? 0, prev.max_score ?? 0) ?? -1 : -1
    if (!prev || score > prevScore) bestByKey.set(key, a)
    if (a.submitted_late) lateKeys.add(key)
  }

  const periodAssignmentIds = new Set([...bestByKey.keys()].map(k => k.split('_')[0]))

  // Признаки добросовестности (118) и разбор по заданиям — только по попыткам
  // периода. Оба запроса по attempt_id, поэтому идут одной волной.
  const attemptIds = [...bestByKey.values()].map(a => a.id)
  // Ответы берём плоским запросом, а тексты заданий — вторым: embed
  // test_tasks!task_id в attempt_task_answers на этих объёмах уходит в
  // таймаут (проверено на живых данных), а два простых запроса отвечают сразу.
  const [signals, taskAnswers] = await Promise.all([
    selectInChunks<TaskSignals & { attempt_id: string | null }>(attemptIds, 25, chunk =>
      admin.from('attempt_task_signals')
        .select('attempt_id, task_id, active_ms, away_count, away_ms, paste_count, pasted_chars, typed_inputs, away_paste_count, blind_paste_count')
        .in('attempt_id', chunk).limit(5000)),
    selectInChunks<{ attempt_id: string | null; task_id: string | null; is_correct: boolean | null }>(attemptIds, 25, chunk =>
      admin.from('attempt_task_answers')
        .select('attempt_id, task_id, is_correct')
        .in('attempt_id', chunk).limit(5000)),
  ])

  const answeredTaskIds = [...new Set(taskAnswers.map(r => r.task_id).filter(Boolean) as string[])]
  const taskRows = await selectInChunks<{ id: string; task_number: number; prompt_text: string | null; max_score: number | null }>(
    answeredTaskIds, 40, chunk =>
      admin.from('test_tasks').select('id, task_number, prompt_text, max_score').in('id', chunk).limit(5000))
  const taskById = new Map(taskRows.map(t => [t.id, t]))

  const attemptOwner = new Map([...bestByKey.values()].map(a => [a.id, a]))
  const activeByStudent = new Map<string, number>()
  const copiedByStudent = new Map<string, number>()
  const activeByAssignment = new Map<string, number[]>()
  const activeByAttempt = new Map<string, number>()
  for (const s of signals) {
    const attemptId = s.attempt_id
    const owner = attemptId ? attemptOwner.get(attemptId) : undefined
    if (!owner || !attemptId) continue
    activeByStudent.set(owner.student_id, (activeByStudent.get(owner.student_id) ?? 0) + s.active_ms)
    activeByAttempt.set(attemptId, (activeByAttempt.get(attemptId) ?? 0) + s.active_ms)
    if (isCopiedAnswer(s)) copiedByStudent.set(owner.student_id, (copiedByStudent.get(owner.student_id) ?? 0) + 1)
  }
  for (const [attemptId, ms] of activeByAttempt.entries()) {
    const owner = attemptOwner.get(attemptId)
    if (!owner) continue
    const arr = activeByAssignment.get(owner.assignment_id) ?? []
    arr.push(ms)
    activeByAssignment.set(owner.assignment_id, arr)
  }

  // ── Разбор по заданиям тестов: где группа чаще всего ошибается ──────────
  type TaskAgg = { title: string; testId: string | null; number: number; prompt: string; max: number; answered: number; correct: number }
  const taskAgg = new Map<string, TaskAgg>()
  const testOfAssignment = new Map(assignments.map(a => [
    a.id,
    (a.test_versions as unknown as { tests: { id: string; title: string } | null } | null)?.tests ?? null,
  ]))
  const titleByAssignment = new Map(assignments.map(a => [
    a.id,
    (a.test_versions as unknown as { tests: { title: string } | null } | null)?.tests?.title ?? 'Работа',
  ]))
  for (const row of taskAnswers) {
    // is_correct = null — задание ещё не проверено учителем, в долю не идёт
    if (!row.task_id || row.is_correct === null) continue
    const task = taskById.get(row.task_id)
    const owner = row.attempt_id ? attemptOwner.get(row.attempt_id) : undefined
    if (!task || !owner) continue
    const agg = taskAgg.get(row.task_id) ?? {
      title: titleByAssignment.get(owner.assignment_id) ?? 'Работа',
      testId: testOfAssignment.get(owner.assignment_id)?.id ?? null,
      number: task.task_number,
      prompt: (task.prompt_text ?? '').replace(/­/g, '').replace(/\s+/g, ' ').trim().slice(0, 120),
      max: task.max_score ?? 1,
      answered: 0, correct: 0,
    }
    agg.answered++
    if (row.is_correct) agg.correct++
    taskAgg.set(row.task_id, agg)
  }
  const hardest_tasks: TaskStatRow[] = [...taskAgg.entries()]
    // один ответ ни о чём не говорит: нужно минимум двое решавших (в малой
    // группе треть — это и есть двое), и хотя бы одна ошибка
    .filter(([, a]) => a.answered >= 2 && a.correct < a.answered)
    .map(([task_id, a]) => ({
      task_id, assignment_title: a.title, test_id: a.testId, task_number: a.number, prompt: a.prompt,
      max_score: a.max, answered: a.answered,
      correct_pct: Math.round((a.correct / a.answered) * 100),
    }))
    .sort((x, y) => x.correct_pct - y.correct_pct || y.answered - x.answered)
    .slice(0, 15)

  // ── По ученикам ────────────────────────────────────────────────────────
  const absentByStudent = new Map<string, number>()
  const absentByAssignment = new Map<string, number>()
  for (const r of absences ?? []) {
    if (!periodAssignmentIds.has(r.assignment_id)) continue
    absentByStudent.set(r.student_id, (absentByStudent.get(r.student_id) ?? 0) + 1)
    absentByAssignment.set(r.assignment_id, (absentByAssignment.get(r.assignment_id) ?? 0) + 1)
  }

  const students: StudentStatRow[] = studentIds.map(sid => {
    let score = 0, max = 0, submitted = 0, late = 0
    let weakest: { title: string; pct: number } | null = null
    for (const aid of periodAssignmentIds) {
      const best = bestByKey.get(`${aid}_${sid}`)
      if (!best) continue
      submitted++
      score += best.score ?? 0
      max += best.max_score ?? 0
      if (lateKeys.has(`${aid}_${sid}`)) late++
      const p = pct(best.score ?? 0, best.max_score ?? 0)
      if (p !== null && (!weakest || p < weakest.pct)) {
        weakest = { title: titleByAssignment.get(aid) ?? 'Работа', pct: p }
      }
    }
    return {
      student_id: sid,
      full_name: nameById.get(sid) ?? 'Ученик',
      submitted,
      assigned: periodAssignmentIds.size,
      avg_pct: pct(score, max),
      score, max_score: max,
      late,
      absent: absentByStudent.get(sid) ?? 0,
      active_ms: activeByStudent.get(sid) ?? 0,
      copied_tasks: copiedByStudent.get(sid) ?? 0,
      weakest: submitted > 1 ? weakest : null,
    }
  }).sort((a, b) => (b.avg_pct ?? -1) - (a.avg_pct ?? -1) || a.full_name.localeCompare(b.full_name, 'ru'))

  // ── По заданиям ────────────────────────────────────────────────────────
  const assignmentStats: AssignmentStatRow[] = assignments
    .filter(a => periodAssignmentIds.has(a.id))
    .map(a => {
      let score = 0, max = 0, submitted = 0, late = 0
      for (const sid of studentIds) {
        const best = bestByKey.get(`${a.id}_${sid}`)
        if (!best) continue
        submitted++
        score += best.score ?? 0
        max += best.max_score ?? 0
        if (lateKeys.has(`${a.id}_${sid}`)) late++
      }
      const test = (a.test_versions as unknown as { tests: { title: string; kind: string } | null } | null)?.tests
      return {
        assignment_id: a.id,
        title: test?.title ?? 'Работа',
        kind: (a.kind ?? test?.kind) === 'homework' ? 'homework' as const : 'test' as const,
        topic_title: a.roadmap_topic_id ? topicTitle.get(a.roadmap_topic_id) ?? '—' : '—',
        mode: a.mode === 'offline' ? 'offline' as const : 'online' as const,
        ends_at: a.ends_at,
        submitted,
        assigned: studentIds.length,
        avg_pct: pct(score, max),
        late,
        absent: absentByAssignment.get(a.id) ?? 0,
        median_active_ms: medianOf(activeByAssignment.get(a.id) ?? []),
      }
    })
    .sort((a, b) => (a.avg_pct ?? 101) - (b.avg_pct ?? 101))

  // ── Динамика по неделям ────────────────────────────────────────────────
  const weekAgg = new Map<string, { submitted: number; score: number; max: number }>()
  for (const a of bestByKey.values()) {
    if (!a.submitted_at) continue
    const w = weekStart(a.submitted_at)
    const agg = weekAgg.get(w) ?? { submitted: 0, score: 0, max: 0 }
    agg.submitted++
    agg.score += a.score ?? 0
    agg.max += a.max_score ?? 0
    weekAgg.set(w, agg)
  }
  const weeks: WeekPoint[] = [...weekAgg.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([week, v]) => ({ week, submitted: v.submitted, avg_pct: pct(v.score, v.max) }))

  const totalScore = students.reduce((s, r) => s + r.score, 0)
  const totalMax = students.reduce((s, r) => s + r.max_score, 0)

  return {
    id: roadmap.id,
    title: roadmap.title,
    period,
    students_total: studentIds.length,
    students_active: students.filter(s => s.submitted > 0).length,
    assignments_in_period: periodAssignmentIds.size,
    submitted_total: bestByKey.size,
    avg_pct: pct(totalScore, totalMax),
    late_total: students.reduce((s, r) => s + r.late, 0),
    absent_total: students.reduce((s, r) => s + r.absent, 0),
    copied_total: students.reduce((s, r) => s + r.copied_tasks, 0),
    students,
    assignments: assignmentStats,
    hardest_tasks,
    weeks,
  }
}
