'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import { Card, CardContent } from '@/components/ui/card'
import { ArrowLeft, Loader2, ChevronDown, ChevronRight, ShieldAlert } from 'lucide-react'
import { cn } from '@/lib/utils'
import { formatDuration } from '@/lib/attempts/integrity'
import { TestPreviewModalById } from '@/components/teacher/TestPreviewModalById'
import type { RoadmapStats, StudentStatRow } from '@/lib/roadmaps/stats'

const PRESETS: { label: string; days: number }[] = [
  { label: 'Неделя', days: 7 },
  { label: 'Месяц', days: 30 },
  { label: 'Четверть', days: 90 },
  { label: 'Учебный год', days: 365 },
]

function isoDaysAgo(days: number): string {
  const d = new Date()
  d.setDate(d.getDate() - (days - 1))
  return d.toISOString().slice(0, 10)
}

function formatDate(iso: string): string {
  const [y, m, d] = iso.split('-')
  return `${d}.${m}.${y}`
}

/** «1 работа», «3 работы», «7 работ» — без сокращений, иначе подпись читается как загадка */
function submittedLabel(n: number): string {
  const mod10 = n % 10
  const mod100 = n % 100
  if (mod10 === 1 && mod100 !== 11) return `${n} работа`
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${n} работы`
  return `${n} работ`
}

/** Цвет процента: ниже 40 — красный, до 70 — янтарный, выше — зелёный */
function pctClass(p: number | null): string {
  if (p === null) return 'text-muted-foreground'
  if (p < 40) return 'text-red-700 dark:text-red-400'
  if (p < 70) return 'text-amber-700 dark:text-amber-400'
  return 'text-green-700 dark:text-green-400'
}

function Pct({ value }: { value: number | null }) {
  return <span className={cn('tabular-nums font-medium', pctClass(value))}>{value === null ? '—' : `${value} %`}</span>
}

function Metric({ label, value, hint }: { label: string; value: React.ReactNode; hint?: string }) {
  return (
    <Card>
      <CardContent className="p-3 sm:p-4">
        <p className="text-xs text-muted-foreground">{label}</p>
        <p className="text-xl font-semibold mt-0.5">{value}</p>
        {hint && <p className="text-[11px] text-muted-foreground mt-0.5">{hint}</p>}
      </CardContent>
    </Card>
  )
}

// Статистика программы за период: сводка по группе, разворот по ученику,
// по работам и по заданиям тестов. Данные считает сервер
// (lib/roadmaps/stats.ts), здесь только период и отображение.
export function RoadmapStatsClient({ stats, subject }: { stats: RoadmapStats; subject: string | null }) {
  const router = useRouter()
  const [from, setFrom] = useState(stats.period.from)
  const [to, setTo] = useState(stats.period.to)
  const [pending, setPending] = useState(false)
  const [openStudent, setOpenStudent] = useState<string | null>(null)
  const [tab, setTab] = useState<'students' | 'assignments' | 'tasks'>('students')
  // предпросмотр задания целиком — тот же TestPreviewModal, что в программе
  const [preview, setPreview] = useState<{ testId: string; taskNumber: number } | null>(null)

  function apply(nextFrom: string, nextTo: string) {
    setPending(true)
    setFrom(nextFrom)
    setTo(nextTo)
    router.push(`/teacher/roadmaps/${stats.id}/stats?from=${nextFrom}&to=${nextTo}`)
    router.refresh()
    // спиннер снимаем, когда придёт новый серверный рендер
    setTimeout(() => setPending(false), 1500)
  }

  const empty = stats.submitted_total === 0

  return (
    <div className="space-y-5">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <Link href={`/teacher/roadmaps/${stats.id}`} className="text-sm text-muted-foreground hover:text-foreground inline-flex items-center gap-1">
            <ArrowLeft className="h-3.5 w-3.5" />К программе
          </Link>
          <h1 className="text-2xl font-semibold mt-1 wrap-break-word">{stats.title}</h1>
          <p className="text-sm text-muted-foreground mt-0.5">
            Статистика{subject ? ` · ${subject}` : ''} · {formatDate(stats.period.from)} — {formatDate(stats.period.to)}
          </p>
        </div>
      </div>

      {/* Период */}
      <Card>
        <CardContent className="p-3 sm:p-4 space-y-3">
          <div className="flex flex-wrap items-end gap-3">
            <div className="space-y-1">
              <Label htmlFor="from" className="text-xs">С</Label>
              <Input id="from" type="date" value={from} max={to} onChange={e => setFrom(e.target.value)} className="h-9 w-[150px]" />
            </div>
            <div className="space-y-1">
              <Label htmlFor="to" className="text-xs">По</Label>
              <Input id="to" type="date" value={to} min={from} onChange={e => setTo(e.target.value)} className="h-9 w-[150px]" />
            </div>
            <Button size="sm" className="h-9" disabled={pending} onClick={() => apply(from, to)}>
              {pending && <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" />}Показать
            </Button>
            <div className="flex flex-wrap gap-1.5">
              {PRESETS.map(p => (
                <button
                  key={p.days}
                  type="button"
                  onClick={() => apply(isoDaysAgo(p.days), new Date().toISOString().slice(0, 10))}
                  className="rounded border px-2 py-1 text-xs hover:bg-muted transition-colors"
                >
                  {p.label}
                </button>
              ))}
            </div>
          </div>
          <p className="text-[11px] text-muted-foreground">
            В отчёт попадают работы программы, сданные в выбранные даты. Если ученик пересдавал в этот период,
            учитывается его лучший результат.
          </p>
        </CardContent>
      </Card>

      {empty ? (
        <Card>
          <CardContent className="py-10 text-center text-sm text-muted-foreground">
            За выбранный период по этой программе нет сданных работ.
          </CardContent>
        </Card>
      ) : (
        <>
          {/* Сводка */}
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <Metric label="Средний результат" value={<Pct value={stats.avg_pct} />} hint={`${stats.submitted_total} сданных работ`} />
            <Metric
              label="Работали"
              value={`${stats.students_active} из ${stats.students_total}`}
              hint={stats.students_active < stats.students_total ? `${stats.students_total - stats.students_active} ничего не сдали` : 'все ученики'}
            />
            <Metric
              label="Работ в периоде"
              value={stats.assignments_in_period}
              hint={stats.late_total > 0 ? `${stats.late_total} сдано после срока` : 'все в срок'}
            />
            <Metric
              label="Пропуски и списывание"
              value={`${stats.absent_total} · ${stats.copied_total}`}
              hint="«н» на очных · заданий со вставкой ответа"
            />
          </div>

          {/* Динамика по неделям */}
          {stats.weeks.length > 1 && (
            <Card>
              <CardContent className="p-3 sm:p-4">
                <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground mb-1">По неделям</p>
                <p className="text-[11px] text-muted-foreground mb-3">
                  Столбик — средний результат за неделю, под ним — сколько работ сдали за эту неделю.
                </p>
                <div className="flex items-end gap-2 overflow-x-auto pb-1">
                  {stats.weeks.map(w => (
                    <div key={w.week} className="flex flex-col items-center gap-1 min-w-[52px]">
                      <span className={cn('text-[11px] tabular-nums', pctClass(w.avg_pct))}>
                        {w.avg_pct === null ? '—' : `${Math.round(w.avg_pct)}%`}
                      </span>
                      <div
                        className="w-7 rounded-t bg-primary/70"
                        style={{ height: `${Math.max(4, (w.avg_pct ?? 0) * 0.8)}px` }}
                        title={`${w.submitted} работ, средний ${w.avg_pct ?? '—'} %`}
                      />
                      <span className="text-[10px] text-muted-foreground whitespace-nowrap">{formatDate(w.week).slice(0, 5)}</span>
                      <span className="text-[10px] text-muted-foreground whitespace-nowrap">{submittedLabel(w.submitted)}</span>
                    </div>
                  ))}
                </div>
              </CardContent>
            </Card>
          )}

          {/* Вкладки */}
          <div className="flex gap-1 border-b">
            {([
              ['students', `Ученики (${stats.students.length})`],
              ['assignments', `Работы (${stats.assignments.length})`],
              ['tasks', `Трудные задания (${stats.hardest_tasks.length})`],
            ] as const).map(([key, label]) => (
              <button
                key={key}
                type="button"
                onClick={() => setTab(key)}
                className={cn(
                  'px-3 py-2 text-sm border-b-2 -mb-px transition-colors',
                  tab === key ? 'border-primary font-medium' : 'border-transparent text-muted-foreground hover:text-foreground',
                )}
              >
                {label}
              </button>
            ))}
          </div>

          {tab === 'students' && (
            <div className="space-y-1.5">
              {stats.students.map(s => (
                <StudentRow
                  key={s.student_id}
                  s={s}
                  open={openStudent === s.student_id}
                  onToggle={() => setOpenStudent(openStudent === s.student_id ? null : s.student_id)}
                />
              ))}
            </div>
          )}

          {tab === 'assignments' && (
            <div className="overflow-x-auto">
              <table className="w-full text-sm min-w-[720px]">
                <thead className="text-xs text-muted-foreground border-b">
                  <tr>
                    <th className="text-left font-medium py-2 pr-3">Работа</th>
                    <th className="text-left font-medium py-2 px-2">Тема</th>
                    <th className="text-right font-medium py-2 px-2">Сдали</th>
                    <th className="text-right font-medium py-2 px-2">Средний</th>
                    <th className="text-right font-medium py-2 px-2">После срока</th>
                    <th className="text-right font-medium py-2 pl-2" title="Медианное активное время решения. Собирается только по работам, начатым после 27.11.2026">
                      Время (медиана)
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {stats.assignments.map(a => (
                    <tr key={a.assignment_id} className="border-b last:border-0">
                      <td className="py-2 pr-3">
                        <span className="flex items-center gap-1.5">
                          <Badge variant={a.kind === 'homework' ? 'outline' : 'secondary'} className="text-[10px] shrink-0">
                            {a.kind === 'homework' ? 'ДЗ' : 'Тест'}
                          </Badge>
                          <span className="min-w-0 wrap-break-word">{a.title}</span>
                          {a.mode === 'offline' && <span className="text-[10px] text-muted-foreground shrink-0">очно</span>}
                        </span>
                      </td>
                      <td className="py-2 px-2 text-muted-foreground">{a.topic_title}</td>
                      <td className="py-2 px-2 text-right tabular-nums">
                        {a.submitted}/{a.assigned}
                        {a.absent > 0 && <span className="text-muted-foreground"> · н{a.absent}</span>}
                      </td>
                      <td className="py-2 px-2 text-right"><Pct value={a.avg_pct} /></td>
                      <td className="py-2 px-2 text-right tabular-nums">{a.late || '—'}</td>
                      <td className="py-2 pl-2 text-right tabular-nums text-muted-foreground">
                        {a.median_active_ms === null
                          ? <span title="Нет данных: работу сдали до того, как сайт начал замерять время">—</span>
                          : formatDuration(a.median_active_ms)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="text-[11px] text-muted-foreground mt-2">
                Прочерк в колонке времени — не ноль, а отсутствие данных: активное время сайт замеряет
                только у работ, начатых после 27.11.2026.
              </p>
            </div>
          )}

          {tab === 'tasks' && (
            stats.hardest_tasks.length === 0 ? (
              <p className="text-sm text-muted-foreground py-6">
                Пока мало данных: задание попадает сюда, когда его решила хотя бы треть группы.
              </p>
            ) : (
              <div className="space-y-1.5">
                <p className="text-xs text-muted-foreground">
                  Задания работ программы, где чаще всего ошибались. Подходят как план разбора на уроке.
                  Нажмите на задание, чтобы открыть его целиком.
                </p>
                {stats.hardest_tasks.map(t => (
                  <button
                    key={t.task_id}
                    type="button"
                    disabled={!t.test_id}
                    onClick={() => t.test_id && setPreview({ testId: t.test_id, taskNumber: t.task_number })}
                    className="w-full text-left rounded border px-3 py-2 enabled:hover:bg-muted/50 transition-colors disabled:cursor-default"
                    title={t.test_id ? 'Открыть задание целиком' : undefined}
                  >
                    <div className="flex items-start justify-between gap-3">
                      <div className="min-w-0">
                        <p className="text-xs text-muted-foreground">{t.assignment_title} · № {t.task_number}</p>
                        <p className="text-sm mt-0.5 wrap-break-word">{t.prompt || '—'}</p>
                      </div>
                      <div className="text-right shrink-0">
                        <Pct value={t.correct_pct} />
                        <p className="text-[11px] text-muted-foreground">верно · {t.answered} отв.</p>
                      </div>
                    </div>
                    <div className="mt-2 h-1.5 rounded bg-muted overflow-hidden">
                      <div
                        className={cn('h-full', t.correct_pct < 40 ? 'bg-red-500' : t.correct_pct < 70 ? 'bg-amber-500' : 'bg-green-500')}
                        style={{ width: `${t.correct_pct}%` }}
                      />
                    </div>
                  </button>
                ))}
              </div>
            )
          )}
        </>
      )}

      <TestPreviewModalById
        testId={preview?.testId ?? null}
        initialTaskNumber={preview?.taskNumber}
        onClose={() => setPreview(null)}
      />
    </div>
  )
}

function StudentRow({ s, open, onToggle }: { s: StudentStatRow; open: boolean; onToggle: () => void }) {
  const notStarted = s.submitted === 0
  return (
    <div className={cn('rounded border', notStarted && 'bg-muted/30')}>
      <button type="button" onClick={onToggle} className="w-full flex items-center gap-2 px-3 py-2 text-left">
        {open ? <ChevronDown className="h-4 w-4 shrink-0 text-muted-foreground" /> : <ChevronRight className="h-4 w-4 shrink-0 text-muted-foreground" />}
        <span className="min-w-0 flex-1 truncate text-sm">{s.full_name}</span>
        {s.copied_tasks > 0 && (
          <span className="flex items-center gap-0.5 text-[11px] text-amber-700 dark:text-amber-400 shrink-0" title="Заданий, где ответ вставлен из буфера">
            <ShieldAlert className="h-3.5 w-3.5" />{s.copied_tasks}
          </span>
        )}
        <span className="text-xs text-muted-foreground tabular-nums shrink-0">{s.submitted}/{s.assigned}</span>
        <span className="shrink-0 w-16 text-right"><Pct value={s.avg_pct} /></span>
      </button>
      {open && (
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 px-3 pb-3 pl-9 text-sm">
          <dt className="text-muted-foreground">Баллы</dt>
          <dd className="tabular-nums">{s.score} из {s.max_score}</dd>
          <dt className="text-muted-foreground">Сдано</dt>
          <dd>
            {s.submitted} из {s.assigned} работ периода
            {s.late > 0 && <span className="text-amber-700 dark:text-amber-400"> · {s.late} после срока</span>}
          </dd>
          {s.absent > 0 && (
            <>
              <dt className="text-muted-foreground">Пропуски</dt>
              <dd>{s.absent} отметок «н» на очных работах</dd>
            </>
          )}
          <dt className="text-muted-foreground">Активное время</dt>
          <dd className="tabular-nums">{s.active_ms > 0 ? formatDuration(s.active_ms) : '—'}</dd>
          {s.copied_tasks > 0 && (
            <>
              <dt className="text-muted-foreground">Вставки</dt>
              <dd className="text-amber-700 dark:text-amber-400">
                {s.copied_tasks} заданий с ответом из буфера — стоит посмотреть работы в проверке
              </dd>
            </>
          )}
          {s.weakest && (
            <>
              <dt className="text-muted-foreground">Слабее всего</dt>
              <dd className="wrap-break-word">{s.weakest.title} — <Pct value={s.weakest.pct} /></dd>
            </>
          )}
          {notStarted && (
            <>
              <dt className="text-muted-foreground">Статус</dt>
              <dd className="text-muted-foreground">За период не сдал ни одной работы программы</dd>
            </>
          )}
        </dl>
      )}
    </div>
  )
}
