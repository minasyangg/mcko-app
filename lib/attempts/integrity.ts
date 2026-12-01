// Признаки списывания (миграция 118): выводы по счётчикам поведения
// ученика (attempt_task_signals), которые копит плеер теста. Модуль чистый —
// его используют окно проверки учителя (AttemptDrawer), предупреждение
// ученику перед сдачей и финализация ДЗ (lib/grading/finalize.ts).
//
// Правило ДЗ: ответ, вставленный из буфера, а не набранный, считается
// скопированным (готовый ответ из ИИ/интернета). Такое задание засчитывается
// только с фото решения — его оценивает учитель, без фото — 0 баллов.
// Уходы на другие вкладки сами по себе нарушением не считаются: ученик может
// разбираться в теме по другим источникам.

export interface TaskSignals {
  task_id: string
  active_ms: number
  away_count: number
  away_ms: number
  paste_count: number
  pasted_chars: number
  typed_inputs: number
  away_paste_count: number
  blind_paste_count: number
}

export type IntegrityLevel = 'likely' | 'suspect'

export interface IntegrityFlag {
  level: IntegrityLevel
  reasons: string[]
}

/** «Слишком быстро»: не меньше этой медианы класса… */
const FAST_MIN_MEDIAN_MS = 45_000
/** …и активное время меньше этой доли медианы (но не меньше FAST_FLOOR_MS) */
const FAST_SHARE = 0.2
const FAST_FLOOR_MS = 8_000
/** Медиана класса считается, когда есть хотя бы столько попыток */
const MEDIAN_MIN_SAMPLES = 3
/** Вставка такой длины — уже готовое развёрнутое решение, а не число */
const LONG_PASTE_CHARS = 40

export function formatDuration(ms: number): string {
  const s = Math.round(ms / 1000)
  if (s < 60) return `${s} с`
  const m = Math.floor(s / 60)
  if (m < 60) return s % 60 ? `${m} мин ${s % 60} с` : `${m} мин`
  return `${Math.floor(m / 60)} ч ${m % 60} мин`
}

export function median(values: number[]): number | null {
  if (values.length < MEDIAN_MIN_SAMPLES) return null
  const v = [...values].sort((a, b) => a - b)
  const mid = Math.floor(v.length / 2)
  return v.length % 2 ? v[mid] : (v[mid - 1] + v[mid]) / 2
}

/**
 * Ответ скопирован: в поле ответа хотя бы раз вставляли из буфера (или
 * перетаскивали текст). Любая вставка, а не только «без набора»: иначе
 * правило обходится одной набранной буквой перед вставкой.
 */
export function isCopiedAnswer(s: TaskSignals | undefined): boolean {
  return !!s && s.paste_count > 0
}

/**
 * Метка для учителя по одному заданию. correct — ответ засчитан полностью
 * (null — ещё не проверен); classMedianMs — медиана активного времени класса
 * на этом задании (null — мало данных); hasPhoto — приложено фото решения.
 */
export function assessTask(
  s: TaskSignals | undefined,
  { correct, classMedianMs, hasPhoto }: { correct: boolean | null; classMedianMs: number | null; hasPhoto: boolean },
): IntegrityFlag | null {
  if (!s) return null

  if (isCopiedAnswer(s)) {
    const how = s.away_paste_count > 0
      ? 'ушёл со вкладки и сразу после возвращения вставил ответ'
      : s.pasted_chars >= LONG_PASTE_CHARS
        ? `развёрнутый ответ вставлен целиком (${s.pasted_chars} симв.)`
        : 'ответ вставлен из буфера, а не набран'
    return {
      level: 'likely',
      // в ДЗ без фото это 0 баллов, с фото — оценка учителя (finalize.ts);
      // в контрольных правило не действует, поэтому здесь — только факт
      reasons: [how, hasPhoto ? 'фото решения приложено' : 'фото решения нет'],
    }
  }

  // Быстро — только подсказка учителю: списывать может весь класс, поэтому
  // медиана — характеристика неточная, и на балл она не влияет
  if (
    correct === true && classMedianMs !== null && classMedianMs >= FAST_MIN_MEDIAN_MS &&
    s.active_ms < Math.max(FAST_FLOOR_MS, classMedianMs * FAST_SHARE)
  ) {
    return { level: 'suspect', reasons: [`верно за ${formatDuration(s.active_ms)} при медиане класса ${formatDuration(classMedianMs)}`] }
  }
  return null
}

export interface AttemptIntegritySummary {
  activeMs: number
  classMedianMs: number | null
  pasteCount: number
  awayCount: number
  awayMs: number
}

/** Итог по попытке: суммарное активное время против медианы класса и общие счётчики */
export function summarizeAttempt(
  signals: TaskSignals[],
  classTotalsMs: number[],
): AttemptIntegritySummary | null {
  if (signals.length === 0) return null
  return {
    activeMs: signals.reduce((sum, s) => sum + s.active_ms, 0),
    classMedianMs: median(classTotalsMs),
    pasteCount: signals.reduce((sum, s) => sum + s.paste_count, 0),
    awayCount: signals.reduce((sum, s) => sum + s.away_count, 0),
    awayMs: signals.reduce((sum, s) => sum + s.away_ms, 0),
  }
}
