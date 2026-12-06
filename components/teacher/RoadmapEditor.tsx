'use client'

import { useState, useEffect } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Badge } from '@/components/ui/badge'
import {
  Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter,
} from '@/components/ui/dialog'
import {
  AlertDialog, AlertDialogCancel, AlertDialogContent,
  AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogMedia, AlertDialogTitle, AlertDialogTrigger,
} from '@/components/ui/alert-dialog'
import { ConfirmDeleteAction } from '@/components/shared/ConfirmDeleteAction'
import { EditRoadmapDialog } from '@/components/teacher/EditRoadmapDialog'
import { BroadcastDialog } from '@/components/teacher/BroadcastDialog'
import { TestPreviewModalById } from '@/components/teacher/TestPreviewModalById'
import { AssignmentStatsModal } from '@/components/teacher/AssignmentStatsModal'
import { AddAttemptsDialog } from '@/components/teacher/AddAttemptsDialog'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { SearchableSelect } from '@/components/shared/SearchableSelect'
import {
  ArrowLeft, Plus, Trash2, Pencil, Check, ChevronRight, ChevronDown as ChevronDownIcon,
  Users, Loader2, X, AlertTriangle, Search, GripVertical, Eye, EyeOff, Info, ChartColumn,
  ArrowUp, ArrowDown, ArrowRight, ArrowUpDown, CornerDownRight,
} from 'lucide-react'
import { cn } from '@/lib/utils'
import { localInputToIso, opensLater, toLocalInputValue } from '@/lib/assignments/opening'
import { OpeningHint } from '@/components/teacher/OpeningHint'
import { OfflineResultsDialog } from '@/components/teacher/OfflineResultsDialog'
import { CreateAnswerSheetDialog } from '@/components/teacher/CreateAnswerSheetDialog'
import { formatConductedOn } from '@/lib/assignments/offline'

export interface EditorTopic {
  id: string
  title: string
  description: string | null
  sort_order: number
  parent_id: string | null
  visible_to_students: boolean
  items: {
    assignment_id: string; test_id: string | null; test_title: string; kind: 'homework' | 'test'
    max_attempts: number; starts_at: string | null; ends_at: string | null
    /** offline — очная работа (116): результаты вносит учитель */
    mode: 'online' | 'offline'; conducted_on: string | null
  }[]
}

interface TopicNode extends EditorTopic {
  children: TopicNode[]
  /** Скрыта не сама тема, а один из её предков — эффективно тоже невидима
   *  ученику (092: RoadmapTimeline применяет ту же логику "AND по цепочке
   *  предков"), но тоггл-иконка должна отражать состояние ИМЕННО этого узла
   *  (node.visible_to_students), иначе снятие видимости у родителя молча
   *  перезаписывало бы флаг всех детей и учитель не смог бы вернуть их
   *  обратно по отдельности после того, как снова откроет родителя. */
  effectivelyHidden: boolean
}

// Дерево из плоского списка — тот же приём, что buildTree в BookReader.tsx
// (components/teacher/BookReader.tsx), переиспользован без изменений логики,
// только на другом типе узла.
//
// effectivelyHidden нельзя посчитать в этом же цикле расстановки по
// родителям: topics приходит с сервера отсортированным по sort_order,
// которое уникально только СРЕДИ SIBLINGS одного parent_id (не глобально,
// см. app/student/page.tsx/topicsInTreeOrder) — порядок массива НЕ
// гарантирует, что родитель встретится раньше своего ребёнка. Каскад
// "родитель скрыт → скрыты все потомки" поэтому считается отдельным
// проходом propagate() ПОСЛЕ того, как дерево уже полностью собрано (у
// каждого узла уже есть ссылка на детей, независимо от исходного порядка).
function buildTopicTree(topics: EditorTopic[]): TopicNode[] {
  const byId = new Map<string, TopicNode>()
  for (const t of topics) byId.set(t.id, { ...t, children: [], effectivelyHidden: false })
  const roots: TopicNode[] = []
  for (const t of topics) {
    const node = byId.get(t.id) as TopicNode
    if (t.parent_id && byId.has(t.parent_id)) (byId.get(t.parent_id) as TopicNode).children.push(node)
    else roots.push(node)
  }
  function propagate(node: TopicNode, hiddenByAncestor: boolean) {
    node.effectivelyHidden = hiddenByAncestor || !node.visible_to_students
    for (const child of node.children) propagate(child, node.effectivelyHidden)
  }
  for (const root of roots) propagate(root, false)
  return roots
}

// Дерево в порядке показа (DFS) с глубиной — для списка «Переместить в…»
function flattenTopicTree(nodes: TopicNode[], depth = 0, out: { node: TopicNode; depth: number }[] = []) {
  for (const node of nodes) {
    out.push({ node, depth })
    flattenTopicTree(node.children, depth + 1, out)
  }
  return out
}
interface TestOption { id: string; title: string }
interface StudentOption { id: string; full_name: string; grade: string | null }
interface GroupOption { id: string; name: string; student_ids: string[] }
interface ScoringRuleOption { id: string; name: string; scoring_rule_items: { task_number: number; max_score: number }[] }
interface Roadmap { id: string; title: string; subject: string | null; description: string | null; group_id: string | null }

export function RoadmapEditor({ roadmap, topics, tests, students, memberIds, groups = [], sourceGroupIds = [] }: {
  roadmap: Roadmap
  topics: EditorTopic[]
  tests: TestOption[]
  students: StudentOption[]
  memberIds: string[]
  groups?: GroupOption[]
  /** Группы, уже зарегистрированные как «живой источник» (миграция 059) —
   *  их новые участники автоматически попадают в программу */
  sourceGroupIds?: string[]
}) {
  const router = useRouter()
  const [busy, setBusy] = useState(false)
  // Предпросмотр состава ДЗ/теста по клику на его название в списке темы —
  // переиспользует read-only TestPreviewModal (как на странице теста),
  // загружая tasks по testId вместо уже готового пропа.
  const [previewTestId, setPreviewTestId] = useState<string | null>(null)
  // Статистика одного назначения (иконка Info рядом с заданием) — когда
  // создано, дедлайн, попытки, кто из учеников уже решил.
  const [statsAssignmentId, setStatsAssignmentId] = useState<string | null>(null)
  // Таблица результатов очной работы (116)
  const [offlineAssignmentId, setOfflineAssignmentId] = useState<string | null>(null)
  // Новая работа по PDF (бланк ответов, 116) прямо из диалога привязки: после
  // создания сразу выбрана в списке, не дожидаясь обновления страницы
  const [sheetDialogOpen, setSheetDialogOpen] = useState(false)
  const [createdTests, setCreatedTests] = useState<{ id: string; title: string }[]>([])

  // — Ученики —
  const [studentsOpen, setStudentsOpen] = useState(false)
  const [checked, setChecked] = useState<Set<string>>(new Set(memberIds))
  // Поиск по имени/классу в диалоге — при большом числе учеников прокрутка
  // max-h-72 без фильтра превращается в долгий скролл вслепую
  const [studentQuery, setStudentQuery] = useState('')
  // Уже подтверждённые сервером связи-источники (что реально в БД) — не
  // меняются кликами в диалоге, только после успешного saveStudents/unlinkGroup.
  const [linkedGroupIds, setLinkedGroupIds] = useState<Set<string>>(new Set(sourceGroupIds))
  // Группы, отмеченные «привязать» в ЭТОМ открытии диалога, но ещё не
  // сохранённые — до saveStudents() это чисто локальное состояние, поэтому
  // «Отмена» откатывает его без сети (см. resetStudentsDialog).
  const [pendingLinkGroupIds, setPendingLinkGroupIds] = useState<Set<string>>(new Set())
  const memberCount = memberIds.length
  // ФИ участников программы для диалога рассылки — пересечение memberIds
  // (кто реально в системной группе программы) со students (профили,
  // закреплённые за учителем); студент программы всегда входит в students,
  // т.к. добавление в программу и так требует teacher_students-связи.
  const memberIdSet = new Set(memberIds)
  const broadcastMembers = students.filter(s => memberIdSet.has(s.id)).map(s => ({ id: s.id, full_name: s.full_name }))

  // Добавление целой группы. API принимает только закреплённых за учителем
  // учеников (teacher_students) и отклоняет весь запрос целиком, если попался
  // чужой — поэтому фильтруем здесь, по тому же списку students, что показан
  // в диалоге. Иначе группа со «свежим» учеником, ещё не закреплённым за
  // учителем, роняла бы сохранение всего состава с 403.
  const studentIdSet = new Set(students.map(s => s.id))

  const filteredStudents = studentQuery.trim()
    ? students.filter(s => {
        const q = studentQuery.trim().toLowerCase()
        return s.full_name.toLowerCase().includes(q) || (s.grade ?? '').toLowerCase().includes(q)
      })
    : students

  // Только локально отмечает чекбоксы и помечает группу «к привязке» —
  // ничего не уходит на сервер до нажатия «Сохранить» (saveStudents), чтобы
  // «Отмена» полностью откатывала клик по группе, как и раньше.
  function addGroup(g: GroupOption) {
    const allowed = g.student_ids.filter(id => studentIdSet.has(id))
    const skipped = g.student_ids.length - allowed.length
    if (allowed.length === 0 && linkedGroupIds.has(g.id)) {
      toast.info(`Группа «${g.name}» уже привязана как источник`)
      return
    }
    if (allowed.length === 0) {
      toast.error(skipped > 0
        ? `Ученики группы «${g.name}» не закреплены за вами`
        : `В группе «${g.name}» нет учеников`)
      return
    }
    const added = allowed.filter(id => !checked.has(id)).length
    setChecked(prev => {
      const n = new Set(prev)
      for (const id of allowed) n.add(id)
      return n
    })
    setPendingLinkGroupIds(prev => new Set(prev).add(g.id))
    toast.success(
      added > 0 ? `Добавлено учеников: ${added}. Группа будет привязана как источник — сохраните список.` : 'Группа будет привязана как источник — сохраните список',
      skipped > 0 ? { description: `Пропущено (не ваши ученики): ${skipped}` } : undefined,
    )
  }

  // Отвязка уже сохранённой связи — самостоятельное действие, вне
  //«Сохранить»/«Отмена»: участников не убирает, только останавливает приток.
  async function unlinkGroup(g: GroupOption) {
    setBusy(true)
    try {
      const res = await fetch(`/api/roadmaps/${roadmap.id}/source-groups?group_id=${g.id}`, { method: 'DELETE' })
      if (!res.ok) { const j = await res.json().catch(() => ({})); toast.error(j.error ?? 'Ошибка'); return }
      setLinkedGroupIds(prev => { const n = new Set(prev); n.delete(g.id); return n })
      toast.success(`Группа «${g.name}» отвязана — уже добавленные ученики остаются в программе`)
    } finally { setBusy(false) }
  }

  // Полный откат диалога («Отмена» или закрытие) — оба набора возвращаются к
  // тому, что реально сохранено на сервере, без единого сетевого запроса.
  function resetStudentsDialog() {
    setChecked(new Set(memberIds))
    setPendingLinkGroupIds(new Set())
    setStudentQuery('')
    setStudentsOpen(false)
  }

  // Сохраняет список учеников И регистрирует все группы, отмеченные в этом
  // открытии диалога, как живые источники — одним действием «Сохранить», а не
  // отдельным запросом на каждый клик по группе (иначе «Отмена» не могла бы
  // ничего откатить, см. resetStudentsDialog).
  async function saveStudents() {
    setBusy(true)
    try {
      const res = await fetch(`/api/roadmaps/${roadmap.id}/students`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ student_ids: [...checked] }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error(json.error ?? 'Ошибка'); return }

      const toLink = [...pendingLinkGroupIds].filter(id => !linkedGroupIds.has(id))
      const failedIds = new Set<string>()
      for (const groupId of toLink) {
        const r = await fetch(`/api/roadmaps/${roadmap.id}/source-groups`, {
          method: 'POST', headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ group_id: groupId }),
        })
        if (r.ok) setLinkedGroupIds(prev => new Set(prev).add(groupId))
        else failedIds.add(groupId)
      }
      // Только успешные снимаем из «к привязке» — неудавшиеся остаются
      // отмеченными «будет привязана», иначе состояние «нужно повторить»,
      // обещанное тостом ниже, нигде не сохранялось бы и группу пришлось бы
      // искать заново методом тыка.
      setPendingLinkGroupIds(failedIds)

      if (failedIds.size > 0) {
        toast.warning(`Ученики сохранены, но ${failedIds.size} групп(у) не удалось привязать как источник — повторите позже`)
      } else {
        toast.success('Ученики программы обновлены')
      }
      setStudentsOpen(false)
      router.refresh()
    } finally { setBusy(false) }
  }

  // — Темы (дерево) —
  const [newTopic, setNewTopic] = useState('')
  const topicTree = buildTopicTree(topics)
  // Перетаскиваемый объект — тема (кладётся до/после/внутрь другой темы) или
  // ДЗ-карточка (кладётся только внутрь темы, меняя её привязку). Общий на
  // весь редактор стейт, не локальный на узел, — иначе соседние узлы не
  // узнали бы, что где-то идёт перетаскивание.
  const [drag, setDrag] = useState<{ id: string; kind: 'topic' | 'item' } | null>(null)

  // parentId=null — новая тема верхнего уровня (как раньше, инпут внизу
  // страницы); иначе — дочерняя тема/деталь под конкретным узлом дерева
  // (кнопка «+ подтема» на каждом узле, см. TopicTreeItem).
  async function addTopicUnder(parentId: string | null, title: string) {
    if (title.trim().length < 1) return
    setBusy(true)
    try {
      const res = await fetch(`/api/roadmaps/${roadmap.id}/topics`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: title.trim(), parent_id: parentId }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error(json.error ?? 'Ошибка'); return }
      router.refresh()
    } finally { setBusy(false) }
  }

  async function renameTopic(topicId: string, title: string) {
    const res = await fetch(`/api/roadmaps/${roadmap.id}/topics/${topicId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) { toast.error(json.error ?? 'Ошибка сохранения'); return false }
    router.refresh()
    return true
  }

  // Скрыть/показать тему у ученика (092) — не удаляет и не отвязывает
  // задания, только гасит показ в "Программе" кабинета ученика. Скрытие
  // родителя прячет и всё поддерево (см. topicsInTreeOrder на стороне
  // ученика) — учителю здесь достаточно тоггла на самой теме, каскад
  // считается на чтении, отдельно помечать детей не нужно.
  async function toggleTopicVisible(topicId: string, nextVisible: boolean) {
    const res = await fetch(`/api/roadmaps/${roadmap.id}/topics/${topicId}`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ visible_to_students: nextVisible }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) { toast.error(json.error ?? 'Ошибка сохранения'); return }
    toast.success(nextVisible ? 'Тема снова видна ученикам' : 'Тема скрыта от учеников')
    router.refresh()
  }

  async function deleteTopic(topicId: string) {
    const res = await fetch(`/api/roadmaps/${roadmap.id}/topics/${topicId}`, { method: 'DELETE' })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) { toast.error(json.error ?? 'Ошибка'); return false }
    toast.success(
      json.deleted_topics > 1 ? `Удалено тем: ${json.deleted_topics} (тема и её подтемы)` : 'Тема удалена'
    )
    router.refresh()
    return true
  }

  // Перетаскивание узла (HTML5 DnD, только десктоп — см. TopicTreeItem):
  // newParentId — куда переносим (null — корень уровня), orderedIds — полный
  // порядок id внутри ЭТОГО уровня после переноса, включая сам movedId.
  // Один запрос проставляет и parent_id перемещённого узла, и sort_order
  // всем siblings уровня — см. app/api/roadmaps/[id]/topics/reorder/route.ts.
  async function moveTopic(movedId: string, newParentId: string | null, orderedIds: string[]) {
    const res = await fetch(`/api/roadmaps/${roadmap.id}/topics/reorder`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ moved_id: movedId, new_parent_id: newParentId, ordered_ids: orderedIds }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) { toast.error(json.error ?? 'Не удалось переместить тему'); router.refresh(); return }
    router.refresh()
  }

  // Тема и все её потомки — в собственное поддерево тему переносить нельзя
  // (сервер тоже проверяет это, 409, но заведомо неверный запрос не шлём).
  function subtreeIds(rootId: string): Set<string> {
    const ids = new Set<string>([rootId])
    let grew = true
    while (grew) {
      grew = false
      for (const t of topics) {
        if (t.parent_id && ids.has(t.parent_id) && !ids.has(t.id)) { ids.add(t.id); grew = true }
      }
    }
    return ids
  }

  const siblingIdsOf = (parentId: string | null) => topics
    .filter(t => (t.parent_id ?? null) === parentId)
    .sort((a, b) => a.sort_order - b.sort_order)
    .map(t => t.id)

  // Ставит тему в уровень newParentId на позицию at(соседи без самой темы) и
  // зовёт moveTopic. Если место не меняется — запрос не отправляется.
  function placeTopic(movedId: string, newParentId: string | null, at: (siblingIds: string[]) => number) {
    const moved = topics.find(t => t.id === movedId)
    if (!moved || (newParentId && subtreeIds(movedId).has(newParentId))) return
    const current = siblingIdsOf(newParentId)
    const siblingIds = current.filter(id => id !== movedId)
    const insertAt = Math.max(0, Math.min(at(siblingIds), siblingIds.length))
    const orderedIds = [...siblingIds.slice(0, insertAt), movedId, ...siblingIds.slice(insertAt)]
    if ((moved.parent_id ?? null) === newParentId && orderedIds.join() === current.join()) return
    moveTopic(movedId, newParentId, orderedIds)
  }

  // mode: 'before'/'after' — рядом с targetId в его родителе, 'inside' —
  // последней подтемой targetId, 'first' — первой (низ раскрытой главы).
  function handleTopicDrop(draggedId: string, targetId: string, mode: DropMode) {
    if (draggedId === targetId) return
    const target = topics.find(t => t.id === targetId)
    if (!target) return
    if (mode === 'inside') return placeTopic(draggedId, targetId, s => s.length)
    if (mode === 'first') return placeTopic(draggedId, targetId, () => 0)
    placeTopic(draggedId, target.parent_id ?? null, s => s.indexOf(targetId) + (mode === 'after' ? 1 : 0))
  }

  // Подсвеченная цель перетаскивания — одна на весь редактор, поэтому две
  // строки не могут подсветиться одновременно; сбрасывается вместе с drag.
  const [hover, setHover] = useState<DropHover>(null)
  const setDragState = (d: DragState) => { setDrag(d); setHover(null) }

  // «Переместить…» — то же без перетаскивания: точно и на телефоне
  const [movingId, setMovingId] = useState<string | null>(null)
  const moving = topics.find(t => t.id === movingId) ?? null
  const moveCtx = moving ? (() => {
    const parentId = moving.parent_id ?? null
    const siblings = siblingIdsOf(parentId)
    const idx = siblings.indexOf(moving.id)
    const blocked = subtreeIds(moving.id)
    return {
      prevId: siblings[idx - 1] ?? null,
      nextId: siblings[idx + 1] ?? null,
      parentId,
      targets: flattenTopicTree(topicTree).filter(({ node }) => !blocked.has(node.id)),
    }
  })() : null
  const titleOf = (id: string | null) => topics.find(t => t.id === id)?.title ?? ''

  function moveAndClose(fn: () => void) {
    fn()
    setMovingId(null)
  }

  // Перенос уже привязанного ДЗ/теста в другую тему (drag-and-drop карточки
  // задания на узел темы). Меняет только assignments.roadmap_topic_id —
  // попытки учеников привязаны к assignment_id, не к теме, поэтому результаты
  // не затрагиваются. См. app/api/roadmaps/[id]/assignments/[assignmentId]/topic.
  async function moveItemToTopic(assignmentId: string, topicId: string) {
    const res = await fetch(`/api/roadmaps/${roadmap.id}/assignments/${assignmentId}/topic`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ topic_id: topicId }),
    })
    const json = await res.json().catch(() => ({}))
    if (!res.ok) { toast.error(json.error ?? 'Не удалось перенести задание'); return }
    toast.success('Задание перенесено в другую тему')
    router.refresh()
  }

  // — Привязка задания к теме —
  const [itemTopic, setItemTopic] = useState<EditorTopic | null>(null)
  const [itemForm, setItemForm] = useState({
    test_id: '', kind: 'homework' as 'homework' | 'test', max_attempts: 1, starts_at: '', ends_at: '',
    mode: 'online' as 'online' | 'offline', conducted_on: '',
    // очно: new — работа по названию (117, тест регистрируется сам),
    // system — тест из системы
    source: 'new' as 'new' | 'system', title: '', scores: ['1'], rule_id: 'none',
  })
  // Правила оценивания для очной работы по названию — грузим при первом
  // открытии окна привязки
  const [scoringRules, setScoringRules] = useState<ScoringRuleOption[] | null>(null)

  // Сверка повторов при привязке теста к теме — тот же механизм и те же
  // пороги, что на экране «Назначить тест» (см. /api/assignments/duplicates).
  // Адресаты здесь — все ученики программы (memberIds), т.к. привязка теста
  // к теме назначает его сразу всем; is_group=true включает пороговый режим
  // (>50% учеников с пересечением >30% задач) — поштучный список по каждому
  // ученику здесь не показываем (в отличие от одиночного назначения): у
  // программы адресатов обычно много, а решение уже агрегировано сервером.
  const [itemGroupWarning, setItemGroupWarning] = useState<
    { affected_students: number; total_students: number; avg_overlap_percent: number } | null
  >(null)

  function openItem(topic: EditorTopic) {
    setItemTopic(topic)
    // открытие по умолчанию — сейчас (диалог открывается кликом, в браузере)
    setItemForm({
      test_id: '', kind: 'homework', max_attempts: 1, starts_at: toLocalInputValue(), ends_at: '',
      // дата проведения очной работы по умолчанию — сегодня
      mode: 'online', conducted_on: toLocalInputValue().slice(0, 10),
      source: 'new', title: '', scores: ['1'], rule_id: 'none',
    })
    setItemGroupWarning(null)
    if (scoringRules === null) {
      fetch('/api/scoring-rules')
        .then(r => (r.ok ? r.json() : []))
        .then((d: ScoringRuleOption[]) => setScoringRules(Array.isArray(d) ? d : []))
        .catch(() => setScoringRules([]))
    }
  }

  useEffect(() => {
    // Не запрашиваем и НЕ трогаем состояние сразу в теле эффекта здесь: форма
    // и так стартует с test_id: '' при каждом openItem(), поэтому предыдущее
    // предупреждение само не переживёт открытие диалога для другой темы —
    // достаточно просто не делать запрос, когда сравнивать ещё не с чем.
    if (!itemTopic || !itemForm.test_id || memberIds.length === 0) return
    let cancelled = false
    fetch('/api/assignments/duplicates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ test_id: itemForm.test_id, student_ids: memberIds, is_group: true }),
    })
      .then(r => r.ok ? r.json() : { group_warning: null })
      .then(d => { if (!cancelled) setItemGroupWarning(d.group_warning ?? null) })
      .catch(() => { if (!cancelled) setItemGroupWarning(null) })
    return () => { cancelled = true }
  }, [itemTopic, itemForm.test_id, memberIds])

  // Очная работа по названию: тест не выбирают — его создаст сервер
  const newWork = itemForm.mode === 'offline' && itemForm.source === 'new'
  const newWorkScores = itemForm.scores.map(v => Number(v.trim().replace(',', '.')))
  const newWorkTotal = newWorkScores.reduce((sum, n) => sum + (Number.isFinite(n) ? n : 0), 0)

  // Разбалловка из «Правил оценивания»: задания — номера правила с их
  // максимумами, как у онлайн-тестов этого экзамена
  function applyScoringRule(ruleId: string) {
    const rule = scoringRules?.find(r => r.id === ruleId)
    const items = [...(rule?.scoring_rule_items ?? [])].sort((a, b) => a.task_number - b.task_number)
    if (!rule || items.length === 0) { setItemForm(p => ({ ...p, rule_id: 'none' })); return }
    const byNumber = new Map(items.map(i => [i.task_number, i.max_score]))
    setItemForm(p => ({
      ...p,
      rule_id: ruleId,
      scores: Array.from({ length: items[items.length - 1].task_number }, (_, i) => String(byNumber.get(i + 1) ?? 1)),
    }))
  }

  function setTaskCount(n: number) {
    const count = Math.min(100, Math.max(1, n || 1))
    setItemForm(p => ({
      ...p,
      // новые задания — с баллом последнего, чтобы одинаковые не вбивать
      scores: Array.from({ length: count }, (_, i) => p.scores[i] ?? p.scores[p.scores.length - 1] ?? '1'),
    }))
  }

  async function addItem() {
    if (!itemTopic || (!newWork && !itemForm.test_id)) return
    const offline = itemForm.mode === 'offline'
    if (offline && !itemForm.conducted_on) { toast.error('Укажите дату проведения'); return }
    if (newWork) {
      if (!itemForm.title.trim()) { toast.error('Впишите название работы'); return }
      const bad = newWorkScores.findIndex(n => !Number.isFinite(n) || n <= 0 || n > 100)
      if (bad >= 0) { toast.error(`Задание ${bad + 1}: балл должен быть больше 0 и не больше 100`); return }
    }
    setBusy(true)
    try {
      const res = await fetch(`/api/roadmaps/${roadmap.id}/topics/${itemTopic.id}/items`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(offline
          ? {
              ...(newWork
                ? { new_work: {
                    title: itemForm.title.trim(),
                    tasks: newWorkScores.map(max_score => ({ max_score })),
                    scoring_rule_id: itemForm.rule_id !== 'none' ? itemForm.rule_id : null,
                  } }
                : { test_id: itemForm.test_id }),
              kind: itemForm.kind, mode: 'offline',
              conducted_on: itemForm.conducted_on,
              // срок, до которого отсутствовавшие могут дописать на сайте
              ends_at: newWork ? null : localInputToIso(itemForm.ends_at),
            }
          : {
              test_id: itemForm.test_id, kind: itemForm.kind,
              max_attempts: itemForm.max_attempts,
              // datetime-local без часового пояса — переводим в UTC в поясе учителя
              starts_at: localInputToIso(itemForm.starts_at), ends_at: localInputToIso(itemForm.ends_at),
            }),
      })
      const json = await res.json().catch(() => ({}))
      if (!res.ok) { toast.error(json.error ?? 'Ошибка'); return }
      toast.success(offline ? 'Очная работа добавлена — внесите результаты' : 'Задание привязано')
      setItemTopic(null)
      // очная работа: сразу к таблице результатов
      if (offline) setOfflineAssignmentId(json.id)
      router.refresh()
    } finally { setBusy(false) }
  }

  async function removeItem(topicId: string, assignmentId: string) {
    const res = await fetch(`/api/roadmaps/${roadmap.id}/topics/${topicId}/items?assignment_id=${assignmentId}`, { method: 'DELETE' })
    if (!res.ok) { const j = await res.json().catch(() => ({})); toast.error(j.error ?? 'Ошибка'); return }
    toast.success('Задание отвязано')
    router.refresh()
  }

  // — Удаление программы —
  async function deleteRoadmap() {
    const res = await fetch(`/api/roadmaps/${roadmap.id}`, { method: 'DELETE' })
    if (!res.ok) { const j = await res.json().catch(() => ({})); toast.error(j.error ?? 'Ошибка'); return }
    toast.success('Программа удалена')
    router.push('/teacher/roadmaps')
    router.refresh()
  }

  return (
    <div className="max-w-3xl space-y-6">
      {/* Кнопки — всегда отдельной строкой над названием. Рядом с заголовком
          они не помещаются: контейнер шапки 768px, вчетвером они съедают ~500px
          и оставляют названию ~270px, из-за чего длинные («Броско 9-ОГЭ-М»)
          ломались на две строки, а на телефоне уезжали за правый край. */}
      <div className="space-y-2">
        <div className="flex items-center justify-between gap-2 max-md:flex-wrap">
          <Button asChild variant="ghost" size="sm" className="h-7 -ml-2 shrink-0 px-2 text-muted-foreground max-md:h-9">
            <Link href="/teacher/roadmaps"><ArrowLeft className="h-3.5 w-3.5 mr-1" /> Все программы</Link>
          </Button>
          <div className="flex items-center gap-2 max-md:w-full max-md:flex-wrap max-md:[&>button]:h-9 max-md:[&>button]:flex-1">
        {/* Статистика программы за период — отдельная страница: таблицы шире
            диалога, и ссылкой можно поделиться или распечатать */}
        <Button asChild variant="outline" size="sm" className="max-md:h-9 max-md:flex-1">
          <Link href={`/teacher/roadmaps/${roadmap.id}/stats`}>
            <ChartColumn className="h-4 w-4 mr-1.5" />Статистика
          </Link>
        </Button>
        {roadmap.group_id && (
          <BroadcastDialog
            groupId={roadmap.group_id}
            groupLabel={`программе «${roadmap.title}»`}
            members={broadcastMembers}
          />
        )}
        <EditRoadmapDialog
          roadmapId={roadmap.id}
          title={roadmap.title}
          subject={roadmap.subject}
          description={roadmap.description}
          variant="button"
        />
        <AlertDialog>
          <AlertDialogTrigger asChild>
            <Button variant="ghost" size="sm" className="text-destructive hover:text-destructive hover:bg-destructive/10">
              <Trash2 className="h-4 w-4 mr-1.5" /> Удалить
            </Button>
          </AlertDialogTrigger>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogMedia className="bg-destructive/10 text-destructive">
                <AlertTriangle />
              </AlertDialogMedia>
              <AlertDialogTitle>Удалить программу «{roadmap.title}»?</AlertDialogTitle>
              <AlertDialogDescription>
                Программа, её темы и все привязанные к темам назначения (вместе с попытками
                учеников) будут удалены безвозвратно.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel>Отмена</AlertDialogCancel>
              <ConfirmDeleteAction onConfirm={deleteRoadmap} />
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
          </div>
        </div>

        {/* Название занимает всю ширину — длинные не ломаются на две строки */}
        <div className="space-y-1">
          <div className="flex items-center gap-2 max-md:flex-wrap">
            <h1 className="text-2xl font-semibold wrap-break-word max-md:text-xl">{roadmap.title}</h1>
            {roadmap.subject && <Badge variant="secondary" className="shrink-0">{roadmap.subject}</Badge>}
          </div>
          {roadmap.description && <p className="text-sm text-muted-foreground">{roadmap.description}</p>}
        </div>
      </div>

      {/* Ученики программы */}
      <div className="flex items-center justify-between gap-3 rounded-md border px-4 py-3 max-md:px-3">
        <div className="flex items-center gap-2 text-sm">
          <Users className="h-4 w-4 shrink-0 text-muted-foreground" />
          <span>Учеников в программе: <b>{memberCount}</b></span>
        </div>
        <Button variant="outline" size="sm" className="shrink-0 max-md:h-9" onClick={() => { setChecked(new Set(memberIds)); setStudentsOpen(true) }}>
          Изменить состав
        </Button>
      </div>

      {/* Темы — дерево (глава → подтема → деталь), любой узел можно
          переименовать, удалить (с поддеревом) или дополнить дочерней темой
          и заданиями. */}
      <div className="space-y-3">
        <h2 className="text-sm font-medium text-muted-foreground">Темы и задания</h2>

        {topics.length === 0 && (
          <p className="text-sm text-muted-foreground py-4">Добавьте первую тему ниже.</p>
        )}

        <div className="rounded-md border divide-y">
          {topicTree.map(node => (
            <TopicTreeItem
              key={node.id} node={node} depth={0} roadmapId={roadmap.id} busy={busy}
              onRename={renameTopic} onDelete={deleteTopic} onAddChild={addTopicUnder}
              onOpenItem={openItem} onRemoveItem={removeItem} onToggleVisible={toggleTopicVisible}
              onDropTopic={handleTopicDrop} onMoveItem={moveItemToTopic} drag={drag} setDrag={setDragState}
              hover={hover} setHover={setHover} onRequestMove={setMovingId}
              onPreviewTest={setPreviewTestId} onOpenStats={setStatsAssignmentId}
              onOpenOffline={setOfflineAssignmentId}
            />
          ))}
        </div>
        {/* Перетаскивание — HTML5 DnD, на сенсорных экранах не работает:
            на телефоне подсказка только про кнопку «Переместить» */}
        {topics.length > 1 && (
          <p className="text-xs text-muted-foreground">
            <span className="max-md:hidden">
              Перетащите тему за строку: на левую часть другой темы — встанет перед ней или после (синяя
              полоска), на правую часть с подписью «сделать подтемой» — станет её подтемой. Свёрнутая тема
              раскроется, если задержать над ней курсор. Задание перетаскивается на любую тему.{' '}
            </span>
            Точно переместить тему можно кнопкой <ArrowUpDown className="inline h-3 w-3 align-text-bottom" /> в её строке.
          </p>
        )}

        <Dialog open={moving != null} onOpenChange={(v) => { if (!v) setMovingId(null) }}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Переместить «{moving?.title}»</DialogTitle>
            </DialogHeader>
            {moving && moveCtx && (
              <div className="space-y-4">
                <div className="grid grid-cols-2 gap-2">
                  <Button variant="outline" className="h-auto py-2 whitespace-normal" disabled={!moveCtx.prevId}
                    onClick={() => moveAndClose(() => handleTopicDrop(moving.id, moveCtx.prevId!, 'before'))}>
                    <ArrowUp className="h-4 w-4 mr-1.5 shrink-0" /> Выше
                  </Button>
                  <Button variant="outline" className="h-auto py-2 whitespace-normal" disabled={!moveCtx.nextId}
                    onClick={() => moveAndClose(() => handleTopicDrop(moving.id, moveCtx.nextId!, 'after'))}>
                    <ArrowDown className="h-4 w-4 mr-1.5 shrink-0" /> Ниже
                  </Button>
                  <Button variant="outline" className="h-auto py-2 whitespace-normal" disabled={!moveCtx.prevId}
                    title={moveCtx.prevId ? `Станет подтемой «${titleOf(moveCtx.prevId)}»` : 'Выше нет темы того же уровня'}
                    onClick={() => moveAndClose(() => handleTopicDrop(moving.id, moveCtx.prevId!, 'inside'))}>
                    <ArrowRight className="h-4 w-4 mr-1.5 shrink-0" /> В подтемы темы выше
                  </Button>
                  <Button variant="outline" className="h-auto py-2 whitespace-normal" disabled={!moveCtx.parentId}
                    title={moveCtx.parentId ? `Встанет после «${titleOf(moveCtx.parentId)}»` : 'Тема уже верхнего уровня'}
                    onClick={() => moveAndClose(() => handleTopicDrop(moving.id, moveCtx.parentId!, 'after'))}>
                    <ArrowLeft className="h-4 w-4 mr-1.5 shrink-0" /> На уровень выше
                  </Button>
                </div>
                <div className="space-y-1.5">
                  <p className="text-sm text-muted-foreground">Или выберите, куда перенести — тема встанет последней:</p>
                  <div className="max-h-72 overflow-y-auto rounded-md border divide-y">
                    <button type="button" disabled={moveCtx.parentId == null}
                      onClick={() => moveAndClose(() => placeTopic(moving.id, null, s => s.length))}
                      className="w-full text-left px-3 py-2 text-sm font-medium hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent">
                      Верхний уровень программы{moveCtx.parentId == null && ' (сейчас здесь)'}
                    </button>
                    {moveCtx.targets.map(({ node, depth }) => (
                      <button key={node.id} type="button" disabled={node.id === moveCtx.parentId}
                        onClick={() => moveAndClose(() => placeTopic(moving.id, node.id, s => s.length))}
                        className={cn('w-full text-left pr-3 py-2 text-sm hover:bg-muted disabled:opacity-50 disabled:hover:bg-transparent', depth === 0 && 'font-medium')}
                        style={{ paddingLeft: `${12 + depth * 16}px` }}>
                        {node.title}{node.id === moveCtx.parentId && ' (сейчас здесь)'}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>

        {/* Добавить тему верхнего уровня */}
        <div className="flex items-center gap-2 pt-1">
          <Input value={newTopic} onChange={(e) => setNewTopic(e.target.value)}
            placeholder="Название новой темы верхнего уровня"
            onKeyDown={(e) => { if (e.key === 'Enter') { addTopicUnder(null, newTopic); setNewTopic('') } }} />
          <Button onClick={() => { addTopicUnder(null, newTopic); setNewTopic('') }} disabled={busy || newTopic.trim().length < 1}>
            {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <><Plus className="h-4 w-4 mr-1" />Тема</>}
          </Button>
        </div>
      </div>

      <TestPreviewModalById testId={previewTestId} onClose={() => setPreviewTestId(null)} />
      <AssignmentStatsModal assignmentId={statsAssignmentId} onClose={() => setStatsAssignmentId(null)} />
      <OfflineResultsDialog key={offlineAssignmentId ?? 'none'} assignmentId={offlineAssignmentId} onClose={() => setOfflineAssignmentId(null)} />
      <CreateAnswerSheetDialog
        open={sheetDialogOpen}
        onClose={() => setSheetDialogOpen(false)}
        defaultKind={itemForm.kind}
        defaultSubject={roadmap.subject}
        onCreated={(t) => {
          setCreatedTests(prev => [t, ...prev])
          setItemForm(p => ({ ...p, test_id: t.id }))
          setSheetDialogOpen(false)
          router.refresh()
        }}
      />

      {/* Диалог состава учеников */}
      <Dialog open={studentsOpen} onOpenChange={(v) => { if (!v) resetStudentsDialog() }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Ученики программы</DialogTitle></DialogHeader>

          {/* Добавление целой группы: отмечает всех её учеников в списке ниже
              и помечает группу «к привязке» — саму связь-источник создаёт
              только «Сохранить» (saveStudents), а не этот клик, поэтому
              «Отмена» полностью откатывает выбор без сетевых следов.
              Уже сохранённые связи показаны отдельно и их можно отвязать
              сразу, не дожидаясь общего «Сохранить». */}
          {groups.length > 0 && (
            <div className="space-y-1.5">
              <p className="text-xs text-muted-foreground">Добавить группу целиком</p>
              <div className="flex flex-wrap gap-1.5">
                {groups.map(g => {
                  const linked = linkedGroupIds.has(g.id)
                  const pending = pendingLinkGroupIds.has(g.id)
                  return linked ? (
                    <Badge key={g.id} variant="secondary" className="h-7 text-xs gap-1 pr-1">
                      <Users className="h-3 w-3" />
                      {g.name}
                      <span className="text-muted-foreground">({g.student_ids.length})</span>
                      <button
                        type="button"
                        title="Отвязать группу от программы"
                        onClick={() => unlinkGroup(g)}
                        disabled={busy}
                        className="ml-0.5 rounded-full p-0.5 hover:bg-muted-foreground/20"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </Badge>
                  ) : (
                    <Button
                      key={g.id}
                      type="button"
                      variant={pending ? 'secondary' : 'outline'}
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() => addGroup(g)}
                      disabled={busy || g.student_ids.length === 0}
                    >
                      <Users className="h-3 w-3 mr-1" />
                      {g.name}
                      <span className="ml-1 text-muted-foreground">({g.student_ids.length})</span>
                      {pending && <span className="ml-1 text-[10px]">· будет привязана</span>}
                    </Button>
                  )
                })}
              </div>
              {(linkedGroupIds.size > 0 || pendingLinkGroupIds.size > 0) && (
                <p className="text-[11px] text-muted-foreground">
                  Привязанные группы автоматически добавляют в программу новых учеников
                  {pendingLinkGroupIds.size > 0 ? ' (отмеченные «будет привязана» — после «Сохранить»)' : ''}.
                </p>
              )}
            </div>
          )}

          <div className="flex items-center justify-between text-xs text-muted-foreground">
            <span>Выбрано: <b className="text-foreground">{checked.size}</b></span>
            {checked.size > 0 && (
              <button type="button" onClick={() => setChecked(new Set())}
                className="underline underline-offset-2 hover:text-foreground">
                Снять все
              </button>
            )}
          </div>

          {students.length > 8 && (
            <div className="relative">
              <Search className="absolute left-2.5 top-1/2 -translate-y-1/2 h-3.5 w-3.5 text-muted-foreground" />
              <Input
                value={studentQuery}
                onChange={(e) => setStudentQuery(e.target.value)}
                placeholder="Поиск по имени или классу..."
                className="pl-8 h-8 text-sm"
              />
            </div>
          )}

          <div className="space-y-1 max-h-72 overflow-y-auto rounded-md border divide-y">
            {students.length === 0 && (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">За вами не закреплено учеников</p>
            )}
            {students.length > 0 && filteredStudents.length === 0 && (
              <p className="px-3 py-6 text-center text-sm text-muted-foreground">Ничего не найдено</p>
            )}
            {filteredStudents.map(s => (
              <label key={s.id} className="flex items-center gap-3 px-3 py-2 cursor-pointer hover:bg-muted/40">
                <input type="checkbox" className="h-4 w-4 shrink-0" checked={checked.has(s.id)}
                  onChange={() => setChecked(prev => {
                    const n = new Set(prev); if (n.has(s.id)) n.delete(s.id); else n.add(s.id); return n
                  })} />
                <span className="text-sm">{s.full_name}{s.grade ? ` (${s.grade})` : ''}</span>
              </label>
            ))}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setStudentsOpen(false)} disabled={busy}>Отмена</Button>
            <Button onClick={saveStudents} disabled={busy}>{busy ? 'Сохранение...' : 'Сохранить'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Диалог привязки задания */}
      <Dialog open={!!itemTopic} onOpenChange={(v) => { if (!v) setItemTopic(null) }}>
        <DialogContent className="max-w-md">
          <DialogHeader><DialogTitle>Задание к теме «{itemTopic?.title}»</DialogTitle></DialogHeader>
          <div className="space-y-3 py-2">
            <div className="space-y-1">
              <Label>Формат</Label>
              <Select value={itemForm.mode} onValueChange={(v) => setItemForm(p => ({
                ...p, mode: v as 'online' | 'offline',
                // очная работа обычно контрольная
                kind: v === 'offline' ? 'test' : p.kind,
              }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="online">Онлайн — ученики проходят на сайте</SelectItem>
                  <SelectItem value="offline">Очно — результаты внесу сам</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {newWork ? (
              <div className="space-y-3">
                <div className="space-y-1">
                  <Label htmlFor="it-title">Название работы</Label>
                  <Input id="it-title" value={itemForm.title} maxLength={200}
                    placeholder="Например: Контрольная по кинематике"
                    onChange={(e) => setItemForm(p => ({ ...p, title: e.target.value }))} />
                  <button type="button" className="text-xs text-primary hover:underline underline-offset-2"
                    onClick={() => setItemForm(p => ({ ...p, source: 'system' }))}>
                    или выбрать тест из системы
                  </button>
                </div>
                <div className="grid grid-cols-[6rem_minmax(0,1fr)] gap-3">
                  <div className="space-y-1">
                    <Label htmlFor="it-count">Заданий</Label>
                    <Input id="it-count" type="number" min={1} max={100} value={itemForm.scores.length}
                      onChange={(e) => setTaskCount(Number(e.target.value))} />
                  </div>
                  <div className="space-y-1">
                    <Label>Баллы по правилу</Label>
                    <Select value={itemForm.rule_id} onValueChange={applyScoringRule}>
                      <SelectTrigger><SelectValue /></SelectTrigger>
                      <SelectContent>
                        <SelectItem value="none">— задать вручную —</SelectItem>
                        {(scoringRules ?? []).map(r => <SelectItem key={r.id} value={r.id}>{r.name}</SelectItem>)}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
                <div className="space-y-1">
                  <Label>Максимальный балл за задание</Label>
                  <div className="flex flex-wrap gap-2">
                    {itemForm.scores.map((v, i) => (
                      <label key={i} className="flex items-center gap-1 text-xs text-muted-foreground">
                        №{i + 1}
                        <Input value={v} inputMode="decimal" className="h-8 w-14 text-center"
                          onChange={(e) => setItemForm(p => ({ ...p, scores: p.scores.map((x, j) => j === i ? e.target.value : x) }))} />
                      </label>
                    ))}
                  </div>
                  <p className="text-xs text-muted-foreground">
                    Всего {newWorkTotal} б. Нужен один балл за всю работу — оставьте одно задание.
                    Работа появится в «Тестах»; отсутствовавшим ставится «н».
                  </p>
                </div>
              </div>
            ) : (
            <div className="space-y-1">
              <Label>Тест</Label>
              <SearchableSelect
                options={[...createdTests.filter(c => !tests.some(t => t.id === c.id)), ...tests].map(t => ({ value: t.id, label: t.title }))}
                value={itemForm.test_id}
                onChange={(v) => setItemForm(p => ({ ...p, test_id: v }))}
                placeholder="Выберите свой опубликованный тест"
                recentLabel="Недавно созданные"
                emptyText="Нет опубликованных тестов"
              />
              <button type="button" className="text-xs text-primary hover:underline underline-offset-2"
                onClick={() => setSheetDialogOpen(true)}>
                + Новая работа по PDF — ученики впишут только ответы
              </button>
              {itemForm.mode === 'offline' && (
                <button type="button" className="block text-xs text-primary hover:underline underline-offset-2"
                  onClick={() => setItemForm(p => ({ ...p, source: 'new' }))}>
                  ← вписать название без теста
                </button>
              )}
            </div>
            )}
            <div className="space-y-1">
              <Label>Тип</Label>
              <Select value={itemForm.kind} onValueChange={(v) => setItemForm(p => ({ ...p, kind: v as 'homework' | 'test' }))}>
                <SelectTrigger><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="homework">Домашнее задание</SelectItem>
                  <SelectItem value="test">Тест / контрольная</SelectItem>
                </SelectContent>
              </Select>
            </div>
            {itemForm.mode === 'offline' ? (
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="it-cond">Дата проведения</Label>
                  <Input id="it-cond" type="date" value={itemForm.conducted_on}
                    onChange={(e) => setItemForm(p => ({ ...p, conducted_on: e.target.value }))} />
                </div>
                {/* работу по названию на сайте не написать — срок для «н» не нужен */}
                {!newWork && (<>
                <div className="space-y-1">
                  <Label htmlFor="it-makeup">Отсутствовавшим — до</Label>
                  <Input id="it-makeup" type="datetime-local" value={itemForm.ends_at}
                    onChange={(e) => setItemForm(p => ({ ...p, ends_at: e.target.value }))} />
                </div>
                <p className="col-span-2 text-xs text-muted-foreground">
                  После привязки откроется таблица для баллов. Отмеченным «не был» тест откроется на сайте
                  {itemForm.ends_at ? ' до указанного срока' : ' без срока'}.
                </p>
                </>)}
              </div>
            ) : (<>
            <div className="space-y-1">
              <Label htmlFor="it-att">Попыток</Label>
              <Input id="it-att" type="number" min={1} className="w-32" value={itemForm.max_attempts}
                onChange={(e) => setItemForm(p => ({ ...p, max_attempts: Math.max(1, Number(e.target.value) || 1) }))} />
            </div>
            <div className="space-y-1">
              <div className="grid grid-cols-2 gap-3">
                <div className="space-y-1">
                  <Label htmlFor="it-start">Открыть</Label>
                  <Input id="it-start" type="datetime-local" value={itemForm.starts_at}
                    onChange={(e) => setItemForm(p => ({ ...p, starts_at: e.target.value }))} />
                </div>
                <div className="space-y-1">
                  <Label htmlFor="it-end">Срок сдачи</Label>
                  <Input id="it-end" type="datetime-local" value={itemForm.ends_at}
                    onChange={(e) => setItemForm(p => ({ ...p, ends_at: e.target.value }))} />
                </div>
              </div>
              <OpeningHint deferred={opensLater(localInputToIso(itemForm.starts_at))} />
            </div>
            </>)}

            {/* Мягкое предупреждение, не блокирует привязку — повтор задачи
                для закрепления может быть осознанным решением учителя. */}
            {itemGroupWarning && !newWork && (
              <div className="flex items-start gap-2.5 rounded-md border border-amber-300 bg-amber-50 px-3 py-2.5 text-sm dark:border-amber-900 dark:bg-amber-950/40">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                <div className="min-w-0 text-amber-900 dark:text-amber-200">
                  <div className="font-medium">Похоже, это ДЗ во многом повторяет уже заданное</div>
                  <p className="mt-1 text-amber-800/90 dark:text-amber-200/80">
                    У {itemGroupWarning.affected_students} из {itemGroupWarning.total_students} учеников
                    программы в среднем {itemGroupWarning.avg_overlap_percent}% задач этого теста уже
                    встречались в других заданиях.
                  </p>
                </div>
              </div>
            )}
          </div>
          <DialogFooter>
            <Button variant="outline" onClick={() => setItemTopic(null)} disabled={busy}>Отмена</Button>
            <Button onClick={addItem} disabled={busy || (!newWork && !itemForm.test_id)}>{busy ? 'Сохранение...' : newWork ? 'Создать и внести результаты' : itemForm.mode === 'offline' ? 'Привязать и внести результаты' : 'Привязать'}</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}

// ─── Узел дерева тем ────────────────────────────────────────────────────────

interface DeletePreview {
  title: string
  topics_count: number
  assignments_count: number
  submitted_attempts_count: number
  blocked: boolean
}

// Один узел дерева тем — по образцу TocItem (components/teacher/BookReader.tsx):
// inline-переименование (Pencil→Input→Check/X), удаление с серверным превью
// (GET перед показом диалога) и жёсткой блокировкой, если у поддерева есть
// сданные попытки — см. app/api/roadmaps/[id]/topics/[topicId]/route.ts.
type DropMode = 'before' | 'after' | 'inside' | 'first'

type DragState = { id: string; kind: 'topic' | 'item' } | null

// Над какой темой сейчас курсор и что произойдёт при отпускании ('item' —
// задание переедет в эту тему)
type DropHover = { targetId: string; mode: DropMode | 'item' } | null

// Правая часть строки темы (от этой доли ширины) — «сделать подтемой»
const INSIDE_ZONE_FROM = 0.6

function TopicTreeItem({
  node, depth, roadmapId, busy, onRename, onDelete, onAddChild, onOpenItem, onRemoveItem, onToggleVisible,
  onDropTopic, onMoveItem, drag, setDrag, hover, setHover, onRequestMove, inDraggedSubtree = false,
  onPreviewTest, onOpenStats, onOpenOffline,
}: {
  node: TopicNode
  depth: number
  roadmapId: string
  busy: boolean
  onRename: (topicId: string, title: string) => Promise<boolean>
  onDelete: (topicId: string) => Promise<boolean>
  onAddChild: (parentId: string | null, title: string) => Promise<void>
  onOpenItem: (topic: EditorTopic) => void
  onRemoveItem: (topicId: string, assignmentId: string) => void
  onToggleVisible: (topicId: string, nextVisible: boolean) => Promise<void>
  onDropTopic: (draggedId: string, targetId: string, mode: DropMode) => void
  onMoveItem: (assignmentId: string, topicId: string) => void
  drag: DragState
  setDrag: (d: DragState) => void
  hover: DropHover
  setHover: (h: DropHover) => void
  onRequestMove: (topicId: string) => void
  /** Узел внутри перетаскиваемой темы — бросить в него нельзя */
  inDraggedSubtree?: boolean
  onPreviewTest: (testId: string) => void
  onOpenStats: (assignmentId: string) => void
  onOpenOffline: (assignmentId: string) => void
}) {
  const [open, setOpen] = useState(depth < 1)
  const hasChildren = node.children.length > 0

  // Перетаскивание (HTML5 DnD, только десктоп). Зоны считаются по СТРОКЕ
  // темы, без её подтем: раньше обработчик висел на блоке вместе с
  // раскрытыми детьми — «середина» главы оказывалась среди подтем, а событие
  // всплывало и подсвечивало две цели сразу. Теперь: левая часть строки —
  // верхняя половина «перед», нижняя «после» (у раскрытой главы — «первой
  // подтемой», полоска рисуется там же); правая часть — «сделать подтемой»,
  // широкая и подписанная, вместо узкой 20%-полоски посередине, куда
  // приходилось прицеливаться. Задание (drag.kind === 'item') зон не
  // различает — всегда переезжает в эту тему.
  const isDragSource = drag?.kind === 'topic' && drag.id === node.id
  const canDropHere = drag != null && !isDragSource && !inDraggedSubtree
  const zone = hover?.targetId === node.id ? hover.mode : null
  const showInsideZone = drag?.kind === 'topic' && canDropHere

  // Задержали курсор над «сделать подтемой» у свёрнутой темы — раскрываем,
  // чтобы было видно, куда встанет (и можно было целиться в подтемы)
  useEffect(() => {
    if (zone !== 'inside' || open || !hasChildren) return
    const t = setTimeout(() => setOpen(true), 700)
    return () => clearTimeout(t)
  }, [zone, open, hasChildren])

  const [renaming, setRenaming] = useState(false)
  const [titleDraft, setTitleDraft] = useState(node.title)
  const [savingTitle, setSavingTitle] = useState(false)

  const [addingChild, setAddingChild] = useState(false)
  const [childDraft, setChildDraft] = useState('')

  const [deleteOpen, setDeleteOpen] = useState(false)
  const [preview, setPreview] = useState<DeletePreview | null>(null)
  const [previewLoading, setPreviewLoading] = useState(false)
  const [deleting, setDeleting] = useState(false)

  const [togglingVisible, setTogglingVisible] = useState(false)
  async function handleToggleVisible() {
    setTogglingVisible(true)
    try { await onToggleVisible(node.id, !node.visible_to_students) }
    finally { setTogglingVisible(false) }
  }

  async function handleSaveTitle() {
    const title = titleDraft.trim()
    if (!title) { toast.error('Название не может быть пустым'); return }
    if (title === node.title) { setRenaming(false); return }
    setSavingTitle(true)
    try {
      const ok = await onRename(node.id, title)
      if (ok) setRenaming(false)
    } finally {
      setSavingTitle(false)
    }
  }

  async function handleAddChild() {
    if (childDraft.trim().length < 1) return
    await onAddChild(node.id, childDraft)
    setChildDraft('')
    setAddingChild(false)
    setOpen(true)
  }

  async function openDelete() {
    setDeleteOpen(true)
    setPreview(null)
    setPreviewLoading(true)
    try {
      const res = await fetch(`/api/roadmaps/${roadmapId}/topics/${node.id}`)
      if (res.ok) setPreview(await res.json())
    } finally {
      setPreviewLoading(false)
    }
  }

  async function handleDelete() {
    setDeleting(true)
    try {
      const ok = await onDelete(node.id)
      if (ok) setDeleteOpen(false)
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div>
      <div
        // Тянуть можно за всю строку, а не только за ручку; на время
        // переименования/добавления подтемы — нет, иначе не выделить текст
        draggable={!renaming && !addingChild}
        onDragStart={(e) => {
          e.dataTransfer.effectAllowed = 'move'
          e.dataTransfer.setData('text/plain', node.id)
          setDrag({ id: node.id, kind: 'topic' })
        }}
        onDragEnd={() => setDrag(null)}
        onDragOver={(e) => {
          if (!drag || !canDropHere) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'move'
          let mode: DropMode | 'item'
          if (drag.kind === 'item') {
            mode = 'item'
          } else {
            const rect = e.currentTarget.getBoundingClientRect()
            const upper = e.clientY - rect.top < rect.height / 2
            mode = e.clientX - rect.left > rect.width * INSIDE_ZONE_FROM ? 'inside'
              : upper ? 'before'
              : open && hasChildren ? 'first'
              : 'after'
          }
          if (zone !== mode) setHover({ targetId: node.id, mode })
        }}
        onDragLeave={(e) => {
          // переходы между элементами внутри той же строки — не уход с неё
          if (e.currentTarget.contains(e.relatedTarget as Node)) return
          if (hover?.targetId === node.id) setHover(null)
        }}
        onDrop={(e) => {
          e.preventDefault()
          if (drag?.kind === 'item') onMoveItem(drag.id, node.id)
          else if (drag && zone && zone !== 'item') onDropTopic(drag.id, node.id, zone)
          setDrag(null)
        }}
        className={cn(
          'group relative flex items-start gap-1.5 px-3 py-2 transition-colors',
          isDragSource && 'opacity-40',
          zone === 'item' && 'bg-primary/10 ring-2 ring-inset ring-primary',
        )}
        style={{ paddingLeft: `${12 + depth * 18}px` }}
      >
        {/* Полоса вставки — на отступе того уровня, куда встанет тема:
            «первой подтемой» — на уровень глубже */}
        {(zone === 'before' || zone === 'after' || zone === 'first') && (
          <div
            className={cn('absolute h-1 bg-primary rounded-full z-10 pointer-events-none', zone === 'before' ? 'top-0' : 'bottom-0')}
            style={{ left: `${12 + (zone === 'first' ? depth + 1 : depth) * 18}px`, right: `${(1 - INSIDE_ZONE_FROM) * 100}%` }}
          />
        )}
        {showInsideZone && (
          <div
            className={cn(
              'absolute inset-y-1 right-1 z-10 pointer-events-none rounded-md border-2 border-dashed flex items-center justify-center gap-1 text-xs font-medium transition-colors',
              zone === 'inside'
                ? 'border-primary bg-primary/15 text-primary'
                : 'border-muted-foreground/25 bg-background/80 text-muted-foreground',
            )}
            style={{ left: `${INSIDE_ZONE_FROM * 100}%` }}
          >
            <CornerDownRight className="h-3.5 w-3.5" /> сделать подтемой
          </div>
        )}
        <span
          className="mt-0.5 shrink-0 cursor-grab active:cursor-grabbing text-muted-foreground/40 group-hover:text-muted-foreground transition-colors max-md:hidden"
          title="Перетащите строку: левая часть другой темы — встанет рядом, правая — станет подтемой"
        >
          <GripVertical className="h-4 w-4" />
        </span>
        {hasChildren ? (
          <button type="button" onClick={() => setOpen(!open)} className="mt-0.5 shrink-0 text-muted-foreground hover:text-foreground max-md:-m-1.5 max-md:p-1.5">
            {open ? <ChevronDownIcon className="h-3.5 w-3.5 max-md:h-4 max-md:w-4" /> : <ChevronRight className="h-3.5 w-3.5 max-md:h-4 max-md:w-4" />}
          </button>
        ) : (
          <span className="w-3.5 shrink-0" />
        )}

        <div className="flex-1 min-w-0">
          {renaming ? (
            <div className="flex items-center gap-1">
              <Input
                value={titleDraft}
                onChange={(e) => setTitleDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleSaveTitle()
                  if (e.key === 'Escape') { setTitleDraft(node.title); setRenaming(false) }
                }}
                autoFocus
                disabled={savingTitle}
                className="h-7 text-sm"
              />
              <button type="button" onClick={handleSaveTitle} disabled={savingTitle} title="Сохранить" className="text-green-600 hover:text-green-700 shrink-0 max-md:p-2">
                <Check className="h-3.5 w-3.5 max-md:h-4 max-md:w-4" />
              </button>
              <button type="button" onClick={() => { setTitleDraft(node.title); setRenaming(false) }} disabled={savingTitle} title="Отмена" className="text-muted-foreground hover:text-foreground shrink-0 max-md:p-2">
                <X className="h-3.5 w-3.5 max-md:h-4 max-md:w-4" />
              </button>
            </div>
          ) : (
            // Телефон: название переносится целиком (не «…»), иконки действий —
            // отдельной строкой под ним и видны всегда: наведения на тач-экране
            // нет, а без него они были прозрачными и в 12px — мимо пальца
            <div className="flex items-center gap-2 max-md:flex-wrap max-md:gap-y-1">
              <span className={cn(
                'truncate max-md:whitespace-normal max-md:wrap-break-word', depth === 0 ? 'font-medium' : 'text-sm',
                node.effectivelyHidden && 'text-muted-foreground line-through decoration-1',
              )}>{node.title}</span>
              {node.effectivelyHidden && (
                <span className="flex items-center gap-0.5 text-[10px] text-muted-foreground bg-muted rounded px-1.5 py-0.5 shrink-0">
                  <EyeOff className="h-2.5 w-2.5" />
                  {node.visible_to_students ? 'Скрыта (родительская тема скрыта)' : 'Скрыта от учеников'}
                </span>
              )}
              {/* Явно проговаривает намерение drop вместо того, чтобы пользователь
                  угадывал по подсветке фона/толщине полоски — прямая причина
                  жалобы «не всегда понятно куда встанет тема». */}
              {zone === 'first' && (
                <span className="text-xs font-medium text-primary shrink-0">→ станет первой подтемой</span>
              )}
              {zone === 'item' && (
                <span className="text-xs font-medium text-primary shrink-0">→ задание переедет сюда</span>
              )}
              <span className="flex gap-1 shrink-0 opacity-0 group-hover:opacity-100 transition-opacity max-md:basis-full max-md:-ml-2 max-md:gap-0.5 max-md:opacity-100">
                <button
                  type="button"
                  onClick={handleToggleVisible}
                  disabled={togglingVisible}
                  title={node.visible_to_students ? 'Скрыть тему от учеников' : 'Показать тему ученикам'}
                  aria-label={node.visible_to_students ? 'Скрыть тему от учеников' : 'Показать тему ученикам'}
                  className="text-muted-foreground hover:text-foreground disabled:opacity-50 max-md:rounded-md max-md:p-2"
                >
                  {node.visible_to_students ? <Eye className="h-3 w-3 max-md:h-4 max-md:w-4" /> : <EyeOff className="h-3 w-3 max-md:h-4 max-md:w-4" />}
                </button>
                <button type="button" onClick={() => setRenaming(true)} title="Переименовать" aria-label="Переименовать" className="text-muted-foreground hover:text-foreground max-md:rounded-md max-md:p-2">
                  <Pencil className="h-3 w-3 max-md:h-4 max-md:w-4" />
                </button>
                <button type="button" onClick={() => setAddingChild(true)} title="Добавить подтему" aria-label="Добавить подтему" className="text-muted-foreground hover:text-foreground max-md:rounded-md max-md:p-2">
                  <Plus className="h-3 w-3 max-md:h-4 max-md:w-4" />
                </button>
                <button type="button" onClick={() => onRequestMove(node.id)} title="Переместить: выше/ниже, в подтемы, на уровень выше" aria-label="Переместить тему" className="text-muted-foreground hover:text-foreground max-md:rounded-md max-md:p-2">
                  <ArrowUpDown className="h-3 w-3 max-md:h-4 max-md:w-4" />
                </button>
                <button type="button" onClick={openDelete} title="Удалить тему (и подтемы)" aria-label="Удалить тему (и подтемы)" className="text-muted-foreground hover:text-destructive max-md:rounded-md max-md:p-2">
                  <Trash2 className="h-3 w-3 max-md:h-4 max-md:w-4" />
                </button>
              </span>
            </div>
          )}

          {addingChild && (
            <div className="flex items-center gap-1 mt-1.5 max-md:flex-wrap max-md:gap-1.5">
              <Input
                value={childDraft}
                onChange={(e) => setChildDraft(e.target.value)}
                placeholder="Название подтемы"
                onKeyDown={(e) => {
                  if (e.key === 'Enter') handleAddChild()
                  if (e.key === 'Escape') { setChildDraft(''); setAddingChild(false) }
                }}
                autoFocus
                className="h-7 text-sm max-md:h-9 max-md:basis-full"
              />
              <Button size="sm" className="h-7 max-md:h-9 max-md:flex-1" onClick={handleAddChild} disabled={busy || childDraft.trim().length < 1}>Добавить</Button>
              <Button size="sm" variant="ghost" className="h-7 max-md:h-9 max-md:flex-1" onClick={() => { setChildDraft(''); setAddingChild(false) }}>Отмена</Button>
            </div>
          )}

          {/* Задания привязаны к конкретному узлу — на любом уровне дерева,
              не только листовом (учитель может назначить тест сразу на
              главу целиком, минуя подтемы). Перетаскиваются на другую тему —
              меняет только roadmap_topic_id (см. onMoveItem), результаты
              учеников не затрагиваются. */}
          {node.items.length > 0 && (
            <div className="mt-1.5 space-y-1">
              {node.items.map(it => (
                <div
                  key={it.assignment_id}
                  draggable
                  onDragStart={(e) => {
                    e.stopPropagation()
                    e.dataTransfer.effectAllowed = 'move'
                    e.dataTransfer.setData('text/plain', it.assignment_id)
                    setDrag({ id: it.assignment_id, kind: 'item' })
                  }}
                  onDragEnd={() => setDrag(null)}
                  className={cn(
                    'flex items-center gap-2 text-sm cursor-grab active:cursor-grabbing rounded px-1 -mx-1',
                    drag?.kind === 'item' && drag.id === it.assignment_id && 'opacity-40',
                  )}
                >
                  <GripVertical className="h-3 w-3 shrink-0 text-muted-foreground/40 max-md:hidden" />
                  <Badge variant={it.kind === 'homework' ? 'outline' : 'secondary'} className="text-[11px] shrink-0">
                    {it.kind === 'homework' ? 'ДЗ' : 'Тест'}
                  </Badge>
                  {it.test_id ? (
                    <button
                      type="button"
                      className="flex-1 min-w-0 flex items-center gap-1.5 text-left hover:underline underline-offset-2"
                      title="Просмотреть состав"
                      onClick={() => onPreviewTest(it.test_id!)}
                    >
                      <span className="truncate max-md:line-clamp-2 max-md:whitespace-normal max-md:wrap-break-word">{it.test_title}</span>
                      <Eye className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                    </button>
                  ) : (
                    <span className="flex-1 truncate max-md:line-clamp-2 max-md:whitespace-normal max-md:wrap-break-word">{it.test_title}</span>
                  )}
                  {it.mode === 'offline' ? (
                    <>
                      <span className="text-xs text-muted-foreground shrink-0" title="Работа проведена очно, результаты вносит учитель">
                        очно{it.conducted_on ? ` · ${formatConductedOn(it.conducted_on)}` : ''}
                      </span>
                      <Button size="sm" variant="outline" className="h-6 px-2 text-xs shrink-0 max-md:h-8"
                        onClick={() => onOpenOffline(it.assignment_id)}>
                        Результаты
                      </Button>
                    </>
                  ) : opensLater(it.starts_at) && (
                    <span className="text-xs text-amber-700 dark:text-amber-400 shrink-0" title="До этого момента ученики задание не видят">
                      откроется {new Date(it.starts_at!).toLocaleString('ru-RU', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                    </span>
                  )}
                  {/* у очной работы одна попытка — для отсутствовавших; добавлять нечего */}
                  {it.mode !== 'offline' && (
                    <AddAttemptsDialog assignmentId={it.assignment_id} maxAttempts={it.max_attempts} title={it.test_title}>
                      <button type="button"
                        className="text-xs text-muted-foreground shrink-0 rounded px-1 -mx-1 hover:bg-muted hover:text-foreground underline-offset-2 hover:underline max-md:py-1.5"
                        title="Добавить попытки">
                        {it.max_attempts} поп.
                      </button>
                    </AddAttemptsDialog>
                  )}
                  <Button size="icon" variant="ghost" className="h-6 w-6 text-muted-foreground max-md:h-8 max-md:w-8"
                    title="Статистика назначения" aria-label="Статистика назначения" onClick={() => onOpenStats(it.assignment_id)}>
                    <Info className="h-3.5 w-3.5" />
                  </Button>
                  <Button size="icon" variant="ghost" className="h-6 w-6 text-muted-foreground hover:text-destructive max-md:h-8 max-md:w-8"
                    title="Отвязать задание" aria-label="Отвязать задание" onClick={() => onRemoveItem(node.id, it.assignment_id)}>
                    <X className="h-3.5 w-3.5" />
                  </Button>
                </div>
              ))}
            </div>
          )}
          {/* на телефоне кнопка видна всегда — наведения там нет */}
          <Button variant="ghost" size="sm" className="h-6 mt-1 text-xs opacity-0 group-hover:opacity-100 transition-opacity max-md:-ml-2 max-md:h-8 max-md:opacity-100"
            onClick={() => onOpenItem(node)}>
            <Plus className="h-3 w-3 mr-1" /> Добавить задание
          </Button>
        </div>
      </div>

      {open && hasChildren && (
        <div className="divide-y border-t">
          {node.children.map(child => (
            <TopicTreeItem
              key={child.id} node={child} depth={depth + 1} roadmapId={roadmapId} busy={busy}
              onRename={onRename} onDelete={onDelete} onAddChild={onAddChild}
              onOpenItem={onOpenItem} onRemoveItem={onRemoveItem} onToggleVisible={onToggleVisible}
              onDropTopic={onDropTopic} onMoveItem={onMoveItem} drag={drag} setDrag={setDrag}
              hover={hover} setHover={setHover} onRequestMove={onRequestMove}
              inDraggedSubtree={inDraggedSubtree || isDragSource}
              onPreviewTest={onPreviewTest} onOpenStats={onOpenStats}
              onOpenOffline={onOpenOffline}
            />
          ))}
        </div>
      )}

      <AlertDialog open={deleteOpen} onOpenChange={(v) => { if (!v) setDeleteOpen(false) }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogMedia className="bg-destructive/10 text-destructive">
              <AlertTriangle />
            </AlertDialogMedia>
            <AlertDialogTitle>Удалить «{node.title}»?</AlertDialogTitle>
            <AlertDialogDescription asChild>
              <span className="block">
                {previewLoading ? (
                  'Проверяю содержимое темы...'
                ) : preview ? (
                  preview.blocked ? (
                    <span className="block font-medium text-destructive">
                      Удаление запрещено: у темы или её подтем есть {preview.submitted_attempts_count} сданных
                      учениками работ. Результаты учеников не удаляются автоматически — отвяжите
                      завершённые задания вручную, если это осознанное решение.
                    </span>
                  ) : (
                    <>
                      Будет удалено {preview.topics_count} тем{preview.topics_count > 1 ? ' (включая подтемы)' : ''}
                      {preview.assignments_count > 0 ? ` и ${preview.assignments_count} привязанных заданий` : ''}, безвозвратно.
                    </>
                  )
                ) : (
                  'Не удалось получить информацию о теме.'
                )}
              </span>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Отмена</AlertDialogCancel>
            <Button
              variant="destructive"
              onClick={handleDelete}
              disabled={deleting || previewLoading || !preview || preview.blocked}
            >
              {deleting ? 'Удаление...' : 'Удалить'}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  )
}
