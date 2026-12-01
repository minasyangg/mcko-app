'use client'

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Loader2, ShieldAlert } from 'lucide-react'

export interface IntegrityWarning {
  taskId: string
  taskNumber: number
  hasPhoto: boolean
}

interface SubmitDialogProps {
  open: boolean
  onClose: () => void
  onConfirm: () => void
  answeredCount: number
  totalCount: number
  /** Задания с ручной проверкой, к которым не приложено фото решения */
  missingPhotoTaskNumbers?: number[]
  /** Задания ДЗ со скопированным ответом (lib/attempts/integrity.ts → isCopiedAnswer) */
  integrityWarnings?: IntegrityWarning[]
  onGoToTask?: (taskId: string) => void
  isSubmitting: boolean
}

export function SubmitDialog({
  open,
  onClose,
  onConfirm,
  answeredCount,
  totalCount,
  missingPhotoTaskNumbers = [],
  integrityWarnings = [],
  onGoToTask,
  isSubmitting,
}: SubmitDialogProps) {
  const unanswered = totalCount - answeredCount
  const hasUnanswered = unanswered > 0

  return (
    <AlertDialog open={open} onOpenChange={(isOpen) => { if (!isOpen) onClose() }}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>Завершить тест?</AlertDialogTitle>
          <AlertDialogDescription>
            {hasUnanswered ? (
              <>
                Вы ответили на <strong>{answeredCount}</strong> из{' '}
                <strong>{totalCount}</strong> задач.{' '}
                <span className="text-destructive font-medium">
                  {unanswered} {unanswered === 1 ? 'задача' : unanswered < 5 ? 'задачи' : 'задач'} без ответа.
                </span>{' '}
                После завершения изменить ответы будет невозможно.
              </>
            ) : (
              <>
                Вы ответили на все <strong>{totalCount}</strong> задачи. После
                завершения изменить ответы будет невозможно.
              </>
            )}
            {/* span, а не p: Description сам рендерится как <p> */}
            {missingPhotoTaskNumbers.length > 0 && (
              <span className="mt-2 block text-amber-700 dark:text-amber-400">
                Нет фото решения в {missingPhotoTaskNumbers.length === 1 ? 'задании' : 'заданиях'}{' '}
                {'№ '}{missingPhotoTaskNumbers.join(', ')} — их проверяет учитель, без фото балл
                может быть снижен.
              </span>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {integrityWarnings.length > 0 && (
          <div className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-sm dark:border-amber-800 dark:bg-amber-950/40">
            <p className="flex items-center gap-1.5 font-medium text-amber-900 dark:text-amber-300">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              Система зафиксировала, что эти задания выполнены не самостоятельно
            </p>
            <p className="mt-1 text-amber-900/90 dark:text-amber-200/90">
              Скопированный ответ ничего не даёт для подготовки. Рекомендуем вернуться и решить их
              самому. Если вставляете ответ — опишите подробнее ход решения или прикрепите фото решения.
            </p>
            <div className="mt-2 flex flex-wrap gap-1.5">
              {integrityWarnings.map((w) => (
                <button
                  key={w.taskId}
                  type="button"
                  onClick={() => onGoToTask?.(w.taskId)}
                  disabled={isSubmitting}
                  className={w.hasPhoto
                    ? 'rounded border border-green-400 bg-background px-1.5 py-0.5 text-xs font-medium text-green-800 hover:bg-green-50 dark:border-green-800 dark:text-green-300 dark:hover:bg-green-950/50'
                    : 'rounded border border-amber-400 bg-background px-1.5 py-0.5 text-xs font-medium hover:bg-amber-100 dark:border-amber-700 dark:hover:bg-amber-900/50'}
                >
                  № {w.taskNumber}{w.hasPhoto ? ' · фото есть' : ''}
                </button>
              ))}
            </div>
          </div>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onClose} disabled={isSubmitting}>
            Отмена
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={(e) => {
              e.preventDefault()
              onConfirm()
            }}
            disabled={isSubmitting}
            className={hasUnanswered ? 'bg-destructive text-destructive-foreground hover:bg-destructive/90' : ''}
          >
            {isSubmitting ? (
              <>
                <Loader2 className="mr-2 h-4 w-4 animate-spin" />
                Отправка...
              </>
            ) : (
              'Завершить тест'
            )}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
