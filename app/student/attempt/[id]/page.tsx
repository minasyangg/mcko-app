import { createClient } from '@/lib/supabase/server'
import { createAdminClient } from '@/lib/supabase/admin'
import { redirect } from 'next/navigation'
import { TestPlayer } from '@/components/test-player/TestPlayer'
import { enrichTaskMediaWithUrls, generateSignedUrls } from '@/lib/media/signed-urls'
import type { Json } from '@/types/database'
import type { TestTask, TaskMediaWithUrl } from '@/types/domain'
import type { SolutionPhoto } from '@/components/test-player/SolutionPhotoUpload'
import { getAuthUser } from '@/lib/supabase/auth-user'
import { loadTestTheory } from '@/lib/theory/load'
import { openedAt } from '@/lib/assignments/opening'
import { joinedTooLate } from '@/lib/settings/registry'
import { getAppSettings } from '@/lib/settings/server'
import { AnswerSheetPlayer } from '@/components/test-player/AnswerSheetPlayer'
import { loadSheetMaterials } from '@/lib/tests/answer-sheet'

export const metadata = { title: 'Выполнение задания' }

interface PageProps {
  params: Promise<{ id: string }>
}

export default async function AttemptPage({ params }: PageProps) {
  const { id: assignmentId } = await params
  const supabase = await createClient()

  // Auth check
  const { data: { user }, error: authError } = await getAuthUser(supabase)
  if (authError || !user) {
    redirect('/login')
  }

  // Load assignment with test version + test info
  const { data: assignment, error: assignmentError } = await supabase
    .from('assignments')
    .select(`
      id,
      student_id,
      group_id,
      test_version_id,
      max_attempts,
      time_limit_override_sec,
      starts_at,
      ends_at,
      closed_at,
      created_at,
      preserve_answers,
      roadmap_topic_id,
      mode,
      kind,
      test_versions!test_version_id (
        id,
        time_limit_sec,
        result_visibility,
        tests!test_id (
          id,
          title,
          subject,
          exam_type,
          answer_sheet,
          scores_only
        )
      )
    `)
    .eq('id', assignmentId)
    .single()

  if (assignmentError || !assignment) {
    redirect('/student')
  }

  // Доступ: назначено лично либо через группу. Проверка членства, список
  // попыток и итог назначения не зависят друг от друга, поэтому идут одной
  // волной — раньше членство было отдельным круговым запросом ПЕРЕД ними, и
  // при полном классе это давало лишний последовательный круг на каждого
  // ученика (см. нагрузочный тест: открытие теста — самая медленная фаза).
  const needMembershipCheck = assignment.student_id !== user.id && !!assignment.group_id

  const [{ data: membership }, { data: existingAttempts }, { data: finalResult }, { data: absence }] = await Promise.all([
    needMembershipCheck
      ? supabase
          .from('group_members')
          .select('user_id, added_at')
          .eq('group_id', assignment.group_id!)
          .eq('user_id', user.id)
          .maybeSingle()
      : Promise.resolve({ data: null }),
    supabase
      .from('attempts')
      .select('id, status, started_at')
      .eq('assignment_id', assignmentId)
      .eq('student_id', user.id)
      .in('status', ['in_progress', 'not_started', 'submitted', 'checked'])
      .order('created_at', { ascending: false }),
    supabase
      .from('student_final_results')
      .select('closed_reason')
      .eq('assignment_id', assignmentId)
      .eq('student_id', user.id)
      .maybeSingle(),
    // Очная работа (116): онлайн её пишет только отмеченный «н»
    assignment.mode === 'offline'
      ? supabase
          .from('assignment_absences')
          .select('student_id')
          .eq('assignment_id', assignmentId)
          .eq('student_id', user.id)
          .maybeSingle()
      : Promise.resolve({ data: null }),
  ])

  // Групповое назначение не показываем, если ученик вступил в группу больше
  // чем на late_join_days дней ПОЗЖЕ, чем оно открылось (см. миграции 058, 110, 114 и RLS-двойник
  // student_sees_group_assignment): иначе, придя в давнюю группу, ученик
  // получает прямую ссылку доступа ко всей истории назначений группы.
  // Само неоткрытое назначение ученику не отдаёт RLS — сюда оно не доходит.
  const { late_join_days: lateJoinDays } = await getAppSettings()
  const joinedLate = joinedTooLate(membership?.added_at, openedAt(assignment), lateJoinDays)
  const hasAccess = assignment.student_id === user.id || (!!membership && !joinedLate)
  if (!hasAccess) {
    redirect('/student')
  }

  const tv = assignment.test_versions as any
  const test = tv?.tests as any

  // Теория к уроку (модуль lib/theory) — ученику её отдаёт RLS 098 только по
  // назначенным тестам. Запрос стартует сразу и ждётся перед рендером.
  const theoryPromise = test?.id ? loadTestTheory(supabase, test.id) : Promise.resolve([])

  const timeLimitSec: number | null =
    assignment.time_limit_override_sec ?? tv?.time_limit_sec ?? null

  // «Программа» — таб на главной странице, не отдельный роут (см.
  // components/student/StudentHome.tsx)
  const listHref = assignment.roadmap_topic_id != null ? '/student?tab=roadmap' : '/student'


  // Count completed attempts to check if more are available
  const completedAttempts = (existingAttempts ?? []).filter(
    (a) => a.status === 'submitted' || a.status === 'checked'
  )
  const maxAttempts = (assignment as any).max_attempts ?? 1
  const attemptsLeft = maxAttempts - completedAttempts.length

  // Only redirect to results if no more attempts are available AND student has no active attempt
  const activeAttempt = existingAttempts?.find(
    (a) => a.status === 'in_progress' || a.status === 'not_started'
  )
  if (completedAttempts.length > 0 && attemptsLeft <= 0 && !activeAttempt) {
    redirect(`/student/attempt/${assignmentId}/result`)
  }

  // Назначение завершено досрочно — новых попыток не даём, даже если лимит не
  // исчерпан. Это ЕДИНСТВЕННОЕ место, где реально создаётся попытка, поэтому
  // проверка здесь, а не только в кнопках на списках.
  // Активной попытки после закрытия быть не должно (closeAssignment
  // финализирует in_progress и гасит not_started), но если она осталась из-за
  // гонки — закрытие важнее: дорешивать в закрытом назначении нечего.
  // Очная работа без отметки «н»: ученик писал её на бумаге, баллы вносит
  // учитель — начать онлайн нельзя; работу «только баллы» (117) не начать и
  // отсутствовавшему — писать нечего (то же правило в check_attempt_startable)
  const offlineLocked = assignment.mode === 'offline' && (!absence || !!test?.scores_only)
  const isClosed = assignment.closed_at != null || finalResult?.closed_reason != null || offlineLocked
  if (isClosed) {
    // на страницу результата — только если есть что показать: иначе она
    // отправит обратно сюда и получится цикл редиректов
    redirect(completedAttempts.length > 0 ? `/student/attempt/${assignmentId}/result` : listHref)
  }

  let attempt = existingAttempts?.find(
    (a) => a.status === 'in_progress' || a.status === 'not_started'
  )

  const now = new Date().toISOString()

  // Задания теста зависят только от назначения — запускаем загрузку сразу,
  // параллельно с созданием попытки/переносом ответов ниже, а не после них.
  // .then() обязателен: запрос Supabase ленивый и без него ушёл бы только при
  // await ниже — то есть снова последовательно.
  const tasksPromise = supabase
    .from('test_tasks')
    .select('*')
    .eq('test_version_id', assignment.test_version_id)
    .order('sort_order', { ascending: true })
    .then((res) => res)

  if (!attempt) {
    // Create a new attempt
    const { data: newAttempt, error: createError } = await supabase
      .from('attempts')
      .insert({
        assignment_id: assignmentId,
        student_id: user.id,
        status: 'in_progress',
        started_at: now,
        last_activity_at: now,
        current_task_number: 1,
      })
      .select('id, status, started_at')
      .single()

    // Copy previous attempt answers with scores and lock status (always for multi-attempt tests)
    const asgn = assignment as any
    const maxAttempts = asgn?.max_attempts ?? 1
    const carriesAnswers = !!asgn?.preserve_answers || maxAttempts > 1

    if (createError || !newAttempt) {
      // Отказ вставки — почти всегда гонка: страница открылась дважды в одно
      // мгновение (двойной клик, две вкладки), и параллельный запрос уже создал
      // попытку. База вторую незавершённую не пускает (миграции 106/107) —
      // подхватываем ту, что создана, а не выбрасываем ученика в список.
      const { data: raced } = await supabase
        .from('attempts')
        .select('id, status, started_at')
        .eq('assignment_id', assignmentId)
        .eq('student_id', user.id)
        .in('status', ['in_progress', 'not_started'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle()

      if (!raced) {
        redirect('/student')
      }
      attempt = raced

      // Ответы прошлой попытки переносит запрос, создавший попытку, одной
      // вставкой сразу после неё. Дожидаемся её, иначе этот запрос прочитал бы
      // попытку пустой и показал задания без зафиксированных ответов.
      if (carriesAnswers && completedAttempts.length > 0) {
        for (let i = 0; i < 5; i++) {
          const { count } = await supabase
            .from('attempt_task_answers')
            .select('id', { count: 'exact', head: true })
            .eq('attempt_id', raced.id)
          if ((count ?? 0) > 0) break
          await new Promise((resolve) => setTimeout(resolve, 150))
        }
      }
    } else {
      attempt = newAttempt

      if (carriesAnswers) {
        // Find most recent completed attempt
        const prevAttempt = [...(existingAttempts ?? [])]
          .sort((a, b) => new Date(b.started_at ?? 0).getTime() - new Date(a.started_at ?? 0).getTime())
          .find((a) => a.status === 'submitted' || a.status === 'checked')

        if (prevAttempt) {
          const { data: prevAnswers } = await supabase
            .from('attempt_task_answers')
            .select('task_id, answer_json, awarded_score, is_correct, is_locked, locked_in_attempt_id')
            .eq('attempt_id', prevAttempt.id)

          if (prevAnswers && prevAnswers.length > 0) {
            // service-role клиент: перенос awarded_score/is_correct/is_locked
            // заблокирован для обычных сессий триггером
            // prevent_student_self_grading (029) — легитимный перенос идёт в обход него
            const admin = createAdminClient()
            await admin.from('attempt_task_answers').insert(
              prevAnswers.map((a) => ({
                attempt_id: newAttempt.id,
                task_id: a.task_id,
                answer_json: a.answer_json,
                awarded_score: a.awarded_score,       // carry forward score
                is_correct: a.is_correct,              // carry forward correctness
                is_locked: a.is_locked,                // carry forward lock
                locked_in_attempt_id: a.locked_in_attempt_id,
              }))
            )
          }
        }
      }
    }
  } else if (attempt.status === 'not_started') {
    // Transition to in_progress
    await supabase
      .from('attempts')
      .update({ status: 'in_progress', started_at: now, last_activity_at: now })
      .eq('id', attempt.id)
    attempt = { ...attempt, status: 'in_progress', started_at: now }
  }

  // Load tasks (запрос запущен выше, параллельно с подготовкой попытки)
  const { data: tasks, error: tasksError } = await tasksPromise

  if (tasksError || !tasks) {
    redirect('/student')
  }

  const taskIds = tasks.map((t) => t.id)

  // Обратная связь с прошлой попытки: балл и комментарий учителя по каждому
  // НЕзаблокированному заданию. На странице результата это видно, а в режиме
  // решения не было — ученик видел разблокированное задание и не понимал, что
  // именно в нём не так. Берём с прошлой завершённой попытки, а не с текущей:
  // перенос ответов (carry forward выше) копирует балл, но не teacher_comment.
  const prevCompleted = [...(existingAttempts ?? [])]
    .sort((a, b) => new Date(b.started_at ?? 0).getTime() - new Date(a.started_at ?? 0).getTime())
    .find((a) => a.status === 'submitted' || a.status === 'checked')

  // Load saved answers (with lock status), task media, previously attached
  // solution photos and prior-attempt feedback in parallel. Сохранённые ответы
  // читаются ПОСЛЕ переноса ответов выше — иначе перенесённых не будет видно.
  const [{ data: savedAnswers }, { data: rawMedia }, { data: rawSolutionMedia }, { data: prevGraded }, { data: keyMethods }] = await Promise.all([
    supabase
      .from('attempt_task_answers')
      .select('task_id, answer_json, is_locked, awarded_score')
      .eq('attempt_id', attempt.id),
    supabase
      .from('task_media')
      .select('*')
      .in('task_id', taskIds)
      .order('sort_order', { ascending: true }),
    supabase
      .from('attempt_answer_media')
      .select('id, task_id, storage_path, sort_order')
      .eq('attempt_id', attempt.id)
      .order('sort_order', { ascending: true }),
    prevCompleted && prevCompleted.id !== attempt.id
      ? supabase
          .from('attempt_task_answers')
          .select('task_id, awarded_score, teacher_comment, is_locked')
          .eq('attempt_id', prevCompleted.id)
      : Promise.resolve({ data: null }),
    // Ключи ответов ученику по RLS недоступны — берём service-role, но только
    // grading_method: эталон (correct_answer) отсюда на клиент не уходит.
    createAdminClient()
      .from('task_answer_keys')
      .select('task_id, grading_method')
      .in('task_id', taskIds),
  ])

  // Ручная проверка — по тому же правилу, что finalize.ts: нет ключа или
  // метод ключа (при пустом — задания) равен 'manual'. Поле самого задания
  // расходится с ключом в десятках заданий, поэтому смотрим именно на ключ.
  const keyMethodMap = new Map((keyMethods ?? []).map((k) => [k.task_id, k.grading_method]))
  const photoRequiredTaskIds = tasks
    .filter((t) => {
      if (!keyMethodMap.has(t.id)) return true
      return (keyMethodMap.get(t.id) ?? t.grading_method ?? 'manual') === 'manual'
    })
    .map((t) => t.id)

  const priorFeedback: Record<string, { awardedScore: number; teacherComment: string | null }> = {}
  for (const a of prevGraded ?? []) {
    if (!a.task_id || a.awarded_score == null) continue
    // заблокированные (полный балл) тоже включаем: комментарий учителя к ним
    // бывает полезным советом на будущее и иначе в режиме решения не виден
    priorFeedback[a.task_id] = {
      awardedScore: a.awarded_score,
      teacherComment: a.teacher_comment,
    }
  }

  const initialAnswers: Record<string, Json> = {}
  const lockedTaskIds: string[] = []

  for (const ans of savedAnswers ?? []) {
    if (ans.answer_json !== null && ans.answer_json !== undefined) {
      initialAnswers[ans.task_id!] = ans.answer_json
    }
    if (ans.is_locked && ans.task_id) {
      lockedTaskIds.push(ans.task_id)
    }
  }

  // Signed URLs: картинки заданий и фото решения (photo, не screenshot доски —
  // см. attempt_answer_media), прикреплённые в предыдущих сессиях/до
  // перезагрузки страницы — приватный бакет. Два независимых запроса — разом.
  const [mediaWithUrls, solutionMediaUrls] = await Promise.all([
    enrichTaskMediaWithUrls(supabase, rawMedia ?? []),
    generateSignedUrls(
      supabase,
      (rawSolutionMedia ?? []).map((m) => ({ storage_path: m.storage_path, bucket: 'student-solution-media' as const }))
    ),
  ])

  const taskMediaMap: Record<string, TaskMediaWithUrl[]> = {}
  for (const m of mediaWithUrls) {
    if (!m.task_id) continue
    if (!taskMediaMap[m.task_id]) taskMediaMap[m.task_id] = []
    taskMediaMap[m.task_id].push(m)
  }

  const theory = await theoryPromise

  const solutionPhotosMap: Record<string, SolutionPhoto[]> = {}
  for (const m of rawSolutionMedia ?? []) {
    if (!m.task_id) continue
    if (!solutionPhotosMap[m.task_id]) solutionPhotosMap[m.task_id] = []
    solutionPhotosMap[m.task_id].push({
      id: m.id,
      sort_order: m.sort_order,
      url: solutionMediaUrls[m.storage_path] ?? '',
    })
  }

  const backLabel = assignment.roadmap_topic_id != null ? 'Вернуться в программы' : 'Вернуться к списку тестов'

  // Бланк ответов по PDF (116): условие в файлах работы, ученик вводит только
  // ответы и прикладывает до 3 фото на всю работу (task_id = null). Доступ к
  // назначению проверен выше — ссылки на файлы подписываем service-role.
  if (test?.answer_sheet) {
    const materials = await loadSheetMaterials(createAdminClient(), assignment.test_version_id)
    const sheetPhotos: SolutionPhoto[] = (rawSolutionMedia ?? [])
      .filter((m) => !m.task_id)
      .map((m) => ({ id: m.id, sort_order: m.sort_order, url: solutionMediaUrls[m.storage_path] ?? '' }))
    return (
      <AnswerSheetPlayer
        assignmentId={assignmentId}
        attemptId={attempt.id}
        startedAt={attempt.started_at ?? null}
        tasks={tasks.map((t) => ({ id: t.id, task_number: t.task_number, max_score: Number(t.max_score ?? 1) }))}
        initialAnswers={initialAnswers}
        lockedTaskIds={lockedTaskIds}
        materials={materials}
        sheetPhotos={sheetPhotos}
        timeLimitSec={timeLimitSec}
        testTitle={test?.title ?? 'Работа'}
        backHref={listHref}
        backLabel={backLabel}
      />
    )
  }

  return (
    <TestPlayer
      assignmentId={assignmentId}
      attemptId={attempt.id}
      startedAt={attempt.started_at ?? null}
      tasks={tasks as TestTask[]}
      initialAnswers={initialAnswers}
      lockedTaskIds={lockedTaskIds}
      priorFeedback={priorFeedback}
      taskMediaMap={taskMediaMap}
      solutionPhotosMap={solutionPhotosMap}
      photoRequiredTaskIds={photoRequiredTaskIds}
      timeLimitSec={timeLimitSec}
      testTitle={test?.title ?? 'Тест'}
      subject={test?.subject ?? null}
      examType={test?.exam_type ?? null}
      backHref={listHref}
      backLabel={backLabel}
      theory={theory}
      integrityWarning={assignment.kind === 'homework'}
    />
  )
}
