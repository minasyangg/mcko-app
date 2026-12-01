import { createAdminClient } from '@/lib/supabase/admin'
import { checkAnswer } from '@/lib/grading/checker'
import { formatAnswerJson } from '@/lib/grading/format-answer-display'
import { isCopiedAnswer, type TaskSignals } from '@/lib/attempts/integrity'
import type { ClosedReason } from '@/lib/assignments/completion'

export type AdminClient = ReturnType<typeof createAdminClient>

// Словарь причин закрытия живёт в отдельном чистом модуле — его же импортируют
// клиентские компоненты учителя, а сюда тянется admin-клиент.
export type { ClosedReason } from '@/lib/assignments/completion'

// AI-проверка письменных ответов (manual/text с эталоном). Вынесена из
// submit-роута, чтобы её могли использовать и ученик (submit), и админ
// (принудительное завершение).
async function checkWithAI(
  _studentAnswer: string,
  _correctAnswer: string,
  _maxScore: number,
  _criteria?: string | null
): Promise<{ is_correct: boolean; awarded_score: number } | null> {
  // Отключено 2026-08-30 после утечки/злоупотребления ключом (см. память
  // project_deepseek_key_incident) — письменные ответы временно не проверяются
  // ИИ и уходят учителю на ручную проверку (обычный fallback-путь ниже).
  // Для повторного включения — убрать этот return.
  return null

  /*
  const apiKey = process.env.DEEPSEEK_API_KEY
  if (!apiKey || !studentAnswer.trim() || !correctAnswer.trim()) return null

  const systemPrompt =
    'Ты ассистент-преподаватель, проверяющий письменные ответы учеников на школьных экзаменах ' +
    '(ОГЭ, ЕГЭ, ВПР). Оценивай по смыслу, а не по дословному совпадению. ' +
    'Синонимы и перефразировки засчитываются. Отвечай строго валидным JSON.'

  const scoringSection = criteria?.trim()
    ? `Критерии оценивания (используй их как основу для выставления балла):\n${criteria.trim()}`
    : maxScore === 1
      ? `Шкала оценивания:\n- 1 балл: ответ верный по смыслу\n- 0 баллов: ответ неверный или не по теме`
      : `Шкала оценивания:\n` + [
          `- ${maxScore} баллов: ответ полностью верный, раскрыт полностью`,
          maxScore >= 3 ? `- ${Math.round(maxScore * 0.67)}–${maxScore - 1} баллов: ответ в основном верный, но неполный или с незначительными ошибками` : null,
          `- 1 балл: ответ частично верный, но с существенными пропусками или ошибками`,
          `- 0 баллов: ответ неверный, не по теме или отсутствует`,
        ].filter(Boolean).join('\n')

  const userPrompt =
    `Оцени письменный ответ ученика по шкале от 0 до ${maxScore}.\n\n` +
    `Эталонный ответ: ${correctAnswer.slice(0, 800)}\n\n` +
    `Ответ ученика: ${studentAnswer.slice(0, 800)}\n\n` +
    `${scoringSection}\n\n` +
    `Орфография и пунктуация не учитываются.\n\n` +
    `Верни JSON: {"awarded_score": <целое число от 0 до ${maxScore}>}`

  try {
    const res = await fetch('https://api.deepseek.com/v1/chat/completions', {
      method: 'POST',
      headers: { Authorization: `Bearer ${apiKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: 'deepseek-chat',
        messages: [
          { role: 'system', content: systemPrompt },
          { role: 'user', content: userPrompt },
        ],
        response_format: { type: 'json_object' },
        temperature: 0.0,
        max_tokens: 50,
      }),
    })
    if (!res.ok) return null
    const json = await res.json()
    const content = JSON.parse(json.choices?.[0]?.message?.content ?? '{}')
    const awarded = Math.min(Math.max(Math.round(Number(content.awarded_score)) || 0, 0), maxScore)
    return { is_correct: awarded === maxScore, awarded_score: awarded }
  } catch {
    return null
  }
  */
}

// Финализирует попытку: авто-проверяет ответы (объективные — по ключам,
// письменные — AI при наличии эталона), пишет баллы, переводит attempt в
// checked/submitted и пересчитывает накопительный итог (student_final_results).
// Работает через admin-клиент, БЕЗ зависимости от сессии ученика — поэтому
// используется и в submit (ученик), и в принудительном завершении (админ).
// Требует, чтобы попытка была in_progress (иначе вернёт null).
export async function finalizeAttempt(
  attemptId: string,
  opts?: { admin?: AdminClient }
): Promise<{ score: number; max_score: number; status: 'checked' | 'submitted' } | null> {
  const admin = opts?.admin ?? createAdminClient()

  const { data: attempt } = await admin
    .from('attempts')
    .select('id, student_id, status, assignment_id')
    .eq('id', attemptId)
    .single()
  if (!attempt || attempt.status !== 'in_progress') return null

  const { data: assignment } = await admin
    .from('assignments')
    .select('id, kind, test_version_id, max_attempts, extra_attempts, ends_at, test_versions!test_version_id(tests!test_id(scoring_rule_id))')
    .eq('id', attempt.assignment_id)
    .single()
  if (!assignment) return null

  const scoringRuleId: string | null =
    ((assignment as unknown as { test_versions?: { tests?: { scoring_rule_id?: string | null } } }).test_versions?.tests?.scoring_rule_id) ?? null

  const { data: tasks } = await admin
    .from('test_tasks')
    .select('id, task_number, max_score, task_type, grading_method')
    .eq('test_version_id', assignment.test_version_id)
    .order('sort_order', { ascending: true })
  if (!tasks) return null

  const taskIds = tasks.map(t => t.id)

  // ДЗ: скопированный ответ (вставлен из буфера, а не набран — см.
  // lib/attempts/integrity.ts) засчитывается только с фото решения
  const isHomework = assignment.kind === 'homework'
  const [{ data: answerKeys }, { data: savedAnswers }, { data: criteriaItems }, { data: pasted }, { data: photos }] = await Promise.all([
    admin.from('task_answer_keys')
      .select('task_id, correct_answer, grading_method, grading_config, partial_score_rules')
      .in('task_id', taskIds),
    admin.from('attempt_task_answers')
      .select('task_id, answer_json, is_locked, awarded_score, is_correct')
      .eq('attempt_id', attemptId),
    scoringRuleId
      ? admin.from('scoring_rule_items').select('task_number, note').eq('rule_id', scoringRuleId)
      : Promise.resolve({ data: [] as { task_number: number; note: string | null }[] }),
    isHomework
      ? admin.from('attempt_task_signals').select('task_id, paste_count').eq('attempt_id', attemptId).gt('paste_count', 0).limit(500)
      : Promise.resolve({ data: [] as { task_id: string; paste_count: number }[] }),
    isHomework
      ? admin.from('attempt_answer_media').select('task_id').eq('attempt_id', attemptId).limit(1000)
      : Promise.resolve({ data: [] as { task_id: string | null }[] }),
  ])
  const copiedTaskIds = new Set((pasted ?? []).filter(s => isCopiedAnswer(s as TaskSignals)).map(s => s.task_id))
  const photoTaskIds = new Set((photos ?? []).map(p => p.task_id))

  const answerKeyMap = new Map((answerKeys ?? []).map(k => [k.task_id, k]))
  const savedAnswerMap = new Map((savedAnswers ?? []).map(a => [a.task_id, a]))
  const criteriaMap = new Map<number, string>()
  for (const item of criteriaItems ?? []) {
    if (item.task_number && item.note?.trim()) criteriaMap.set(item.task_number, item.note.trim())
  }

  const now = new Date().toISOString()
  let totalScore = 0
  let totalMaxScore = 0
  let allAutoChecked = true
  // maxScore нужен, чтобы блокировку считать по «набран полный балл», а не по
  // флагу is_correct (см. комментарий у upsert ниже)
  const updates: Array<{ taskId: string; is_correct: boolean | null; awarded_score: number; auto_checked: boolean; maxScore: number }> = []

  for (const task of tasks) {
    const maxScore = task.max_score ?? 1
    totalMaxScore += maxScore

    const savedAnswer = savedAnswerMap.get(task.id)
    const answerKey = answerKeyMap.get(task.id)

    if (savedAnswer?.is_locked) {
      totalScore += savedAnswer.awarded_score ?? 0
      continue
    }

    const effectiveMethod = answerKey?.grading_method ?? task.grading_method ?? 'manual'

    if (!answerKey) { allAutoChecked = false; continue }

    if (!savedAnswer) {
      if (effectiveMethod !== 'manual') {
        updates.push({ taskId: task.id, is_correct: false, awarded_score: 0, auto_checked: true, maxScore })
      } else {
        allAutoChecked = false
      }
      continue
    }

    const isManual = effectiveMethod === 'manual'
    const isTextTask = ['short_text', 'manual_review', 'composite'].includes(task.task_type)

    // Скопированный ответ автопроверка не засчитывает: с фото решения задание
    // ждёт учителя (как ручное), без фото — 0 и не блокируется, чтобы его
    // можно было решить самому в следующей попытке
    if (!isManual && copiedTaskIds.has(task.id)) {
      if (photoTaskIds.has(task.id)) {
        allAutoChecked = false
      } else {
        updates.push({ taskId: task.id, is_correct: false, awarded_score: 0, auto_checked: true, maxScore })
      }
      continue
    }

    if (isManual && isTextTask) {
      const correctVal = formatAnswerJson(answerKey.correct_answer)
      const studentVal = formatAnswerJson(savedAnswer.answer_json)

      if (correctVal && correctVal !== '—' && studentVal && studentVal !== '—') {
        const criteria = criteriaMap.get(task.task_number) ?? null
        const aiResult = await checkWithAI(studentVal, correctVal, maxScore, criteria)
        if (aiResult) {
          totalScore += aiResult.awarded_score
          updates.push({ taskId: task.id, is_correct: aiResult.is_correct, awarded_score: aiResult.awarded_score, auto_checked: true, maxScore })
          continue
        }
      }
      allAutoChecked = false
      continue
    }

    if (isManual) { allAutoChecked = false; continue }

    const result = checkAnswer(
      savedAnswer.answer_json ?? null,
      answerKey.correct_answer,
      effectiveMethod,
      answerKey.grading_config,
      maxScore,
      answerKey.partial_score_rules
    )
    totalScore += result.awarded_score
    updates.push({ taskId: task.id, is_correct: result.is_correct, awarded_score: result.awarded_score, auto_checked: true, maxScore })
  }

  // Блокирует ответ навсегда ТОЛЬКО полный балл — зеркалит ручную проверку
  // учителем (app/api/attempts/[id]/grade/route.ts): задание не появляется для
  // повторного решения и не может случайно потерять балл при пересчёте.
  // Условие — awarded_score >= maxScore, а не флаг is_correct: частично верный
  // ответ обязан остаться доступным, иначе ученик не сможет дотянуть его до
  // максимума, ради чего и даются повторные попытки.
  //
  // upsert, а не update: у пропущенного задания (ветка `!savedAnswer` выше)
  // строки в attempt_task_answers нет вообще, и update молча задевал 0 строк —
  // нулевой балл нигде не фиксировался, а проверяющий учитель не видел
  // задание в списке ответов.
  // Ключи во всех объектах батча одинаковые — PostgREST иначе отвергает upsert
  // («All object keys must match»); поэтому is_locked/locked_in_attempt_id
  // задаются явно, а не условным спредом. Снять блокировку это не может: уже
  // заблокированные задания отсеяны выше (ветка `savedAnswer?.is_locked`) и в
  // updates не попадают.
  if (updates.length > 0) {
    await admin.from('attempt_task_answers').upsert(
      updates.map(u => {
        const full = u.awarded_score >= u.maxScore
        return {
          attempt_id: attemptId,
          task_id: u.taskId,
          is_correct: u.is_correct,
          awarded_score: u.awarded_score,
          auto_checked_at: u.auto_checked ? now : null,
          is_locked: full,
          locked_in_attempt_id: full ? attemptId : null,
        }
      }),
      { onConflict: 'attempt_id,task_id' }
    )
  }

  const newStatus: 'checked' | 'submitted' = allAutoChecked ? 'checked' : 'submitted'

  // Факт «сдано после дедлайна» — фиксируется один раз здесь, единственном
  // месте, где попытка переходит in_progress → submitted/checked. null, если
  // у назначения нет срока (нечего сравнивать), а не false — чтобы отличать
  // «сдано вовремя» от «срок вообще не был задан» в будущей статистике.
  const submittedLate = assignment.ends_at != null
    ? new Date(now).getTime() > new Date(assignment.ends_at).getTime()
    : null

  // Попытка сверх исходного лимита — её добавил учитель (112). Номер попытки —
  // эта плюс ранее сданные; исходный лимит = max_attempts - extra_attempts.
  // В аналитике такая сдача — «решено в доп. попытку», а не опоздание, поэтому
  // флаг отдельный, а submitted_late остаётся честным фактом о сроке.
  const extraAttempts = assignment.extra_attempts ?? 0
  let isExtraAttempt = false
  if (extraAttempts > 0) {
    const { count: prevCompleted } = await admin
      .from('attempts')
      .select('id', { count: 'exact', head: true })
      .eq('assignment_id', attempt.assignment_id)
      .eq('student_id', attempt.student_id)
      .in('status', ['submitted', 'checked'])
      .neq('id', attemptId)
    isExtraAttempt = (prevCompleted ?? 0) + 1 > (assignment.max_attempts ?? 1) - extraAttempts
  }

  await admin.from('attempts').update({
    is_extra_attempt: isExtraAttempt,
    status: newStatus,
    submitted_at: now,
    score: totalScore,
    max_score: totalMaxScore,
    last_activity_at: now,
    submitted_late: submittedLate,
    ...(allAutoChecked ? { checked_at: now } : {}),
  }).eq('id', attemptId)

  await updateCumulativeResult(admin, attempt.assignment_id, attempt.student_id)

  return { score: totalScore, max_score: totalMaxScore, status: newStatus }
}

// Пересчитывает и записывает накопительный итог по assignment для ученика:
// по каждому заданию берётся MAX(awarded_score) среди ВСЕХ завершённых попыток
// (submitted/checked), а не только последней — иначе баллы за задание, уже
// решённое на максимум в прошлой попытке, терялись бы, если следующая попытка
// хуже или пустая.
//
// ЕДИНСТВЕННЫЙ источник истины по итогу: сюда сходятся авто-финализация
// (finalizeAttempt — сдача учеником и принудительное завершение админом),
// ручная проверка учителем (api/attempts/[id]/grade) и удаление попытки
// админом (api/admin/attempts/[id]). Своих формул итога у них быть не должно.
//
// Итог уникален по (student_id, assignment_id), а не по версии теста: один и
// тот же тест бывает назначен ученику дважды (обычное назначение + привязка к
// теме программы), и общая строка на версию теста означала бы, что назначения
// затирают итоги друг друга (см. миграцию 032).
//
// Здесь же решается, ЗАКРЫТО ли назначение для ученика (closed_reason, 038):
// полный балл, исчерпанные попытки или решение учителя. Отдельного места для
// этого нет специально — закрытие зависит от итогового балла и счётчика
// попыток, которые считаются только тут.
export async function updateCumulativeResult(
  admin: AdminClient,
  assignmentId: string,
  studentId: string,
  opts?: {
    preserveAttemptCount?: boolean
    forceCloseBy?: string
    /** true — ученик убирает в архив, false — возвращает; без поля метка не меняется (113) */
    archive?: boolean
  }
): Promise<{
  finalScore: number
  maxScore: number
  attemptCount: number
  closedReason: ClosedReason
} | null> {
  const { data: assignment } = await admin
    .from('assignments')
    .select('max_attempts, test_version_id')
    .eq('id', assignmentId)
    .single()
  if (!assignment) return null

  // Существующая строка нужна всегда, а не только при preserveAttemptCount:
  // из неё берётся «липкое» принудительное закрытие и момент закрытия, которые
  // пересчитать из попыток нельзя.
  const [{ data: completedAttempts }, { data: tasks }, { data: existing }] = await Promise.all([
    admin.from('attempts')
      .select('id')
      .eq('assignment_id', assignmentId)
      .eq('student_id', studentId)
      .in('status', ['submitted', 'checked']),
    admin.from('test_tasks')
      .select('max_score')
      .eq('test_version_id', assignment.test_version_id),
    admin.from('student_final_results')
      .select('attempt_count, closed_at, closed_by, closed_reason, archived_at')
      .eq('student_id', studentId)
      .eq('assignment_id', assignmentId)
      .maybeSingle(),
  ])

  const attemptIds = (completedAttempts ?? []).map(a => a.id)

  // preserveAttemptCount — для удаления попытки админом: попытка считается
  // потраченной, вернуть её ученику удалением нельзя, поэтому счётчик не
  // уменьшаем (см. api/admin/attempts/[id]).
  const liveCount = attemptIds.length
  const attemptCount = opts?.preserveAttemptCount
    ? Math.max(existing?.attempt_count ?? 0, liveCount)
    : liveCount

  const taskBest = new Map<string, number>()
  if (attemptIds.length > 0) {
    const { data: allTaskAnswers } = await admin
      .from('attempt_task_answers')
      .select('task_id, awarded_score')
      .in('attempt_id', attemptIds)
    for (const ans of allTaskAnswers ?? []) {
      if (!ans.task_id) continue
      const prev = taskBest.get(ans.task_id) ?? 0
      taskBest.set(ans.task_id, Math.max(prev, ans.awarded_score ?? 0))
    }
  }
  const finalScore = [...taskBest.values()].reduce((s, v) => s + v, 0)

  const maxScore = (tasks ?? []).reduce((s, t) => s + (t.max_score ?? 1), 0)

  // Причина закрытия. Приоритет — у решения учителя: forced «липкий», обычный
  // пересчёт его не снимает (снять можно только явным переоткрытием, см.
  // DELETE /api/assignments/[id]/close).
  //
  // max_score раньше остальных расчётных причин: ученик, набравший полный балл,
  // завершил тест, даже если попытки остались. Дальнейшие попытки не могут
  // изменить итог — он считается как MAX(awarded_score) по каждому заданию
  // среди всех попыток, то есть уже упёрся в потолок.
  const forced = opts?.forceCloseBy != null || existing?.closed_reason === 'forced'
  const perfect = maxScore > 0 && finalScore >= maxScore
  const allUsed = attemptCount >= (assignment.max_attempts ?? 1)

  const now = new Date().toISOString()

  // Архив ученика (113) — тоже «липкий», но последний по приоритету: он
  // закрывает назначение, только если ничто другое его уже не закрыло, —
  // настоящая причина («попытки исчерпаны», полный балл) информативнее.
  const archivedAt = opts?.archive === true ? (existing?.archived_at ?? now)
    : opts?.archive === false ? null
    : existing?.archived_at ?? null
  const closedReason: ClosedReason =
    forced ? 'forced' : perfect ? 'max_score' : allUsed ? 'attempts_exhausted' : archivedAt ? 'archived' : null

  await admin.from('student_final_results').upsert({
    student_id: studentId,
    assignment_id: assignmentId,
    test_version_id: assignment.test_version_id,
    final_score: finalScore,
    max_score: maxScore || null,
    attempt_count: attemptCount,
    last_completed_at: now,
    status: closedReason ? 'completed' : 'in_progress',
    closed_reason: closedReason,
    // момент первого закрытия не переписываем — иначе каждая пересдача/проверка
    // сдвигала бы дату «тест завершён»
    closed_at: closedReason ? (existing?.closed_at ?? now) : null,
    closed_by: closedReason === 'forced' ? (opts?.forceCloseBy ?? existing?.closed_by ?? null) : null,
    archived_at: archivedAt,
    // возврат из архива запоминаем: автоархив прошлого года (115) не уберёт снова
    ...(opts?.archive === false ? { unarchived_at: now } : {}),
    updated_at: now,
  }, { onConflict: 'student_id,assignment_id' })

  return { finalScore, maxScore, attemptCount, closedReason }
}
