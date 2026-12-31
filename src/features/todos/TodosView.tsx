import { createContext, useContext, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { AnimatePresence, motion } from "motion/react";
import { AlarmIcon, Broom, CalendarBlank, CaretDown, Check, CheckCircle, Clock, ClockClockwise, NotePencil, Plus, Star, X } from "../../ui/iconset";
import { content, springs } from "../../design/motion";
import { HeaderActions, HeaderButton } from "../../notch/header";
import { useMinuteTick } from "../../notch/row/parts/Clock";
import { requestExtra } from "../../notch/size";
import { MonthCalendar } from "../../ui/MonthCalendar";
import { formatTime } from "../../lib/format";
import { isNotchWindow } from "../../lib/windowKind";
import { locale, t } from "../../i18n";
import { addDays, startOfDay } from "../calendar/model";
import { DEFAULT_PROJECT, TASK_COLORS, nextTask, sortTasks, type Project, type Task, type TaskColor } from "./model";
import { defaultDay, dueAt, parseTime } from "./schedule";
import { TaskGhost, dragTask, useDragScroll } from "./TaskDrag";
import { pressDragged } from "../taskbar/window/press";
import { dueTasks, taskDrag, todoActions, todos } from "./store";
import { colorVar } from "./colors";
import { DateChip, useDraftDate } from "./DraftDate";

/*
 *  ┌ Projects ───────┐ ┌ + New task ─────────────── 3 open ┐
 *  │ ● Personal   3  │ │ ○ Reply to Dina          14:30 ☆ │
 *  │   Reply to Dina │ │ ○ Post weekly update   Tomorrow  │
 *  │   Work       1  │ │ ✓ Revise the report              │
 *  │ + New project   │ └──────────────────────────────────┘
 *  └─────────────────┘
 * Each project shows its next task under its name, so switching is rarely needed to know what comes next.
 */
// The same editor can run in a read-only desktop WebView. Its provider
// forwards edits to the notch, which owns persistence and the alarm clock.
type Commands = Omit<typeof todoActions, "add" | "done" | "doneNext" | "toggleDone" | "setDue"> & {
  add: (text: string, due: number | null, project: string, color: TaskColor | null, starred: boolean) => void | Promise<boolean>;
  setDue: (id: string, due: number | null) => void | Promise<boolean>;
  toggleDone: (id: string, done: boolean) => void;
};
export const TodoCommands = createContext<Commands>(todoActions);

export function TodosView({ desktopTitle, sample, paused = false, onOpen }: {
  desktopTitle?: string; sample?: Task[]; paused?: boolean; onOpen?: () => void;
} = {}) {
  const desktop = desktopTitle !== undefined;
  const actions = useContext(TodoCommands);
  const { projects, active, tasks } = todos.use();
  const root = useRef<HTMLDivElement>(null);
  const dragged = taskDrag.use((drag) => drag?.id ?? null);
  const over = taskDrag.use((drag) => drag?.over ?? null);
  const due = dueTasks.use();
  const [showProjects, setShowProjects] = useState(false);
  const [creating, setCreating] = useState(false);
  const [draft, setDraft] = useState("");
  const [editing, setEditing] = useState<string | null>(null);
  const [details, setDetails] = useState(false);
  const [color, setColor] = useState<TaskColor | null>(null);
  const [starred, setStarred] = useState(false);
  const [pending, setPending] = useState(false);
  const saveDraft = useRef<HTMLButtonElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const mine = sample ?? sortTasks(tasks.filter((x) => x.projectId === active));
  const project = sample ? DEFAULT_PROJECT : projects.find((p) => p.id === active) ?? DEFAULT_PROJECT;
  const open = mine.filter((x) => !x.done).length;
  const ringing = new Set(due.map((x) => x.id));
  const now = useMinuteTick(!paused && !sample);
  const date = useDraftDate(draft, now);
  // Opened for a reminder: show the project it belongs to.
  useEffect(() => {
    if (desktop) return;
    const first = dueTasks.get()[0];
    if (first && !dueTasks.get().some((x) => x.projectId === todos.get().active)) actions.setActive(first.projectId);
  }, [actions, desktop]);

  const resetDraft = () => {
    setDraft("");
    setColor(null);
    setStarred(false);
    setDetails(false);
    setCreating(false);
  };
  const add = async (due?: number | null) => {
    const text = draft.trim();
    if (!text || pending) return;
    const task = date.apply(text);
    const result = actions.add(task.text, due ?? task.due, active, color, starred);
    if (result) {
      setPending(true);
      const saved = await result;
      setPending(false);
      if (!saved) return;
    }
    resetDraft();
  };

  const clear = open < mine.length && (
    <HeaderButton label={t("Erledigte entfernen")} onClick={() => actions.clearDone(active)}>
      <Broom size={14} weight="bold" />
    </HeaderButton>
  );
  const projectList = <Projects projects={projects} active={active} tasks={tasks} ringing={new Set(due.map((x) => x.projectId))}
    dragging={dragged !== null} over={over}
    onSelect={desktop ? () => setShowProjects(false) : undefined} />;
  const form = (
    <>
      <form
        className="flex h-9 shrink-0 items-center gap-2 rounded-[12px] bg-fill-1 px-3"
        onSubmit={(e) => {
          e.preventDefault();
          if (details) saveDraft.current?.click();
          else void add();
        }}
      >
        <button type="submit" disabled={!draft.trim() || pending} aria-label={t("Hinzufügen")} className="pressable text-label disabled:text-label-3">
          <Plus size={14} weight="bold" />
        </button>
        <input
          autoFocus={desktop}
          disabled={pending}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
          placeholder={t("Neue Aufgabe")}
          className="min-w-0 flex-1 bg-transparent text-body text-label outline-none placeholder:text-label-4"
        />
        {details && <button type="button" aria-label={t("Markieren")} aria-pressed={starred} onClick={() => setStarred(!starred)}
          className={`pressable ${starred ? "text-yellow" : "text-label-3"}`}>
          <Star size={14} weight={starred ? "fill" : "bold"} />
        </button>}
        <button type="button" aria-label={t("Zeit und Farbe")} aria-expanded={details} onClick={() => {
          setDetails(!details);
          setEditing(null);
        }} className={`pressable ${details ? "text-label" : "text-label-3"}`}><Clock size={15} weight="bold" /></button>
        {!desktop && <span className="tabular text-caption text-label-3">{t("{n} offen", { n: open })}</span>}
      </form>
      <DateChip date={date} now={now} />
    </>
  );
  const editor = details && <TaskDetails id="draft" due={null} color={color} onColor={setColor} onSave={add}
    draftButton={saveDraft} disabled={pending || !draft.trim()} compact={desktop} />;
  const rows = (
    <motion.div layoutScroll ref={list} key={active} className="-mx-1 mt-1.5 min-h-0 flex-1 overflow-y-auto px-1 [scrollbar-width:none]">
      {desktop ? (
        <AnimatePresence initial={false}>
          {creating && <motion.div key="create" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }}
            exit={{ height: 0, opacity: 0, transition: { ...springs.close, opacity: content.exit } }}
            transition={{ ...springs.morph, opacity: content.enter }}>
            {form}
            <AnimatePresence initial={false}>
              {editor && <motion.div key="schedule" initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }}
                exit={{ height: 0, opacity: 0, transition: { ...springs.close, opacity: content.exit } }}
                transition={{ ...springs.morph, opacity: content.enter }}>{editor}</motion.div>}
            </AnimatePresence>
          </motion.div>}
        </AnimatePresence>
      ) : editor}
      {mine.length === 0 && !details && !creating && <div className="flex h-full items-center justify-center text-body text-label-3">{t("Nichts offen")}</div>}
      <AnimatePresence initial={false}>
        {mine.map((task) => (
          <TaskRow
            key={task.id}
            task={task}
            now={now}
            compact={desktop}
            projects={projects}
            movable={!desktop && projects.length > 1}
            dragged={dragged === task.id}
            ringing={!sample && ringing.has(task.id)}
            editing={editing === task.id}
            onEdit={(open) => {
              if (open) setDetails(false);
              setEditing((current) => open ? task.id : current === task.id ? null : current);
            }}
          />
        ))}
      </AnimatePresence>
    </motion.div>
  );

  if (!desktop) return (
    <div ref={root} className="relative flex h-full gap-3 px-4 pt-1 pb-1">
      {clear && <HeaderActions>{clear}</HeaderActions>}
      {projectList}
      <div className="flex min-w-0 flex-1 flex-col">{form}{rows}</div>
      <TaskGhost root={root} tasks={tasks} />
    </div>
  );

  const toggleForm = () => {
    if (creating) return resetDraft();
    setEditing(null);
    setCreating(true);
    if (list.current) list.current.scrollTop = 0;
  };
  return (
    <div className="desktop-reminders" onKeyDown={(e) => {
      if (e.key !== "Escape" || e.nativeEvent.isComposing || pending) return;
      if (showProjects) setShowProjects(false);
      else if (editing) setEditing(null);
      else if (creating) resetDraft();
    }}>
      <header className="desktop-card__heading">
        <button type="button" className="pressable desktop-card__button" aria-label={t("To-Dos")} onClick={onOpen}>
          <CheckCircle size={17} weight="bold" />
        </button>
        <button type="button" className="pressable flex min-w-0 items-center gap-1" aria-expanded={showProjects}
          title={projectName(project)} onClick={() => setShowProjects(!showProjects)} disabled={creating}>
          <span className="truncate" dir="auto">{desktopTitle || t("Erinnerungen")}</span>
          <span className="truncate text-caption font-medium text-label-3" dir="auto">{projectName(project)}</span>
          <motion.span className="shrink-0" animate={{ rotate: showProjects ? 180 : 0 }} transition={springs.snappy}>
            <CaretDown size={11} weight="bold" />
          </motion.span>
        </button>
        <strong className="desktop-reminders__count" title={t("{n} offen", { n: open })}>{open}</strong>
        {!showProjects && <>
          {clear}
          <button type="button" className="pressable desktop-card__button" aria-label={creating ? t("Abbrechen") : t("Neue Aufgabe")}
            disabled={pending} onClick={toggleForm}>
            <motion.span animate={{ rotate: creating ? 45 : 0 }} transition={springs.snappy}><Plus size={16} weight="bold" /></motion.span>
          </button>
        </>}
      </header>
      <AnimatePresence initial={false}>
        <motion.div className="desktop-reminders__body" key={showProjects ? "projects" : "tasks"}
          initial={{ opacity: 0, y: 3 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, transition: content.exit }}
          transition={{ ...springs.glide, opacity: content.enter }}>
          {showProjects ? projectList : rows}
        </motion.div>
      </AnimatePresence>
    </div>
  );
}

function Projects({ projects, active, tasks, ringing, dragging, over, onSelect }: {
  dragging: boolean; over: string | null;
  projects: Project[]; active: string; tasks: Task[]; ringing: Set<string>; onSelect?: () => void;
}) {
  const actions = useContext(TodoCommands);
  const [adding, setAdding] = useState(false);
  const list = useRef<HTMLDivElement>(null);
  useDragScroll(list, dragging);
  return (
    <nav className="-ms-1 flex w-[150px] shrink-0 flex-col">
      <div ref={list} className="flex-1 overflow-y-auto [scrollbar-width:none]">
        {projects.map((p) => (
          <ProjectRow
            key={p.id}
            project={p}
            target={p.id === over}
            active={p.id === active}
            ringing={ringing.has(p.id)}
            open={tasks.filter((x) => x.projectId === p.id && !x.done).length}
            next={nextTask(tasks, p.id)}
            deletable={projects.length > 1}
            onSelect={onSelect}
          />
        ))}
        {adding && (
          <div className="px-2 py-1.5">
            <NameInput
              initial=""
              placeholder={t("Projektname")}
              onDone={(name) => {
                setAdding(false);
                if (name) actions.addProject(name);
              }}
            />
          </div>
        )}
      </div>
      <button onClick={() => setAdding(true)} className="pressable flex h-7 shrink-0 items-center gap-1.5 rounded-[8px] px-2 text-footnote text-label-3 hover:text-label-2">
        <Plus size={12} weight="bold" /> {t("Neues Projekt")}
      </button>
    </nav>
  );
}

/** The built-in first project is stored in English; show it in the interface language until it is renamed. */
const projectName = (p: Project) => (p.id === DEFAULT_PROJECT.id && p.name === DEFAULT_PROJECT.name ? t("Persönlich") : p.name);

function ProjectRow(props: { target: boolean; project: Project; active: boolean; ringing: boolean; open: number; next: Task | null; deletable: boolean; onSelect?: () => void }) {
  const actions = useContext(TodoCommands);
  const { project, active, ringing, open, next, deletable, target } = props;
  const [renaming, setRenaming] = useState(false);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    if (!confirm) return;
    const id = window.setTimeout(() => setConfirm(false), 3000);
    return () => window.clearTimeout(id);
  }, [confirm]);

  return (
    <div data-project={project.id} className={`group relative rounded-[8px] transition-colors duration-150 ${target ? "bg-fill-3 ring-1 ring-inset ring-label-3" : ""}`}>
      <button
        onClick={() => { actions.setActive(project.id); props.onSelect?.(); }}
        onDoubleClick={() => setRenaming(true)}
        aria-current={active ? "true" : undefined}
        title={props.onSelect ? projectName(project) : t("Doppelklick zum Umbenennen")}
        className={`pressable relative flex w-full flex-col rounded-[8px] px-2 py-1 text-start ${active ? "text-label" : "text-label-3 hover:text-label-2"}`}
      >
        {active && <motion.span layoutId="todo-project" className="absolute inset-0 rounded-[8px] bg-fill-2" transition={springs.snappy} />}
        <span className="relative flex w-full items-center gap-1.5">
          {renaming ? (
            <NameInput
              initial={projectName(project)}
              onDone={(name) => {
                setRenaming(false);
                if (name) actions.renameProject(project.id, name);
              }}
            />
          ) : (
            <span className="min-w-0 flex-1 truncate text-body font-medium">{projectName(project)}</span>
          )}
          {ringing && <AlarmIcon size={11} weight="fill" className="shrink-0 text-orange" aria-label={t("Zeit ist um")} />}
          {!renaming && <span className={`tabular text-caption text-label-3 ${deletable ? "group-hover:opacity-0" : ""}`}>{open || ""}</span>}
        </span>
        <span className="relative w-full truncate text-caption text-label-3">{next ? next.text : t("Nichts offen")}</span>
      </button>
      {props.onSelect && !renaming && !confirm && (
        <button type="button" aria-label={t("Umbenennen")} onClick={() => setRenaming(true)}
          className="pressable absolute top-1 end-7 grid size-[18px] place-items-center rounded-full text-label-3 opacity-0 group-hover:opacity-100 focus-visible:opacity-100">
          <NotePencil size={13} weight="bold" />
        </button>
      )}
      {deletable && !renaming && (
        <button
          aria-label={confirm ? t("Projekt mit Aufgaben löschen") : t("Projekt löschen")}
          title={confirm ? t("Projekt mit Aufgaben löschen") : t("Projekt löschen")}
          onClick={() => (confirm ? actions.removeProject(project.id) : setConfirm(true))}
          className={`pressable absolute top-1 end-1 flex h-[18px] items-center justify-center rounded-full px-1 text-caption ${
            confirm ? "bg-red text-black opacity-100" : "text-label-4 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-label-2"
          }`}
        >
          {confirm ? t("Löschen?") : <X size={11} weight="bold" />}
        </button>
      )}
    </div>
  );
}

/** A text field that saves on Enter or blur and cancels on Escape. */
function NameInput({ initial, placeholder, onDone }: { initial: string; placeholder?: string; onDone: (value: string | null) => void }) {
  const [value, setValue] = useState(initial);
  // Enter unmounts the field, which can still fire a blur: report once.
  const finished = useRef(false);
  const finish = (v: string | null) => {
    if (finished.current) return;
    finished.current = true;
    onDone(v === null ? null : v.trim() || null);
  };
  return (
    <input
      autoFocus
      value={value}
      placeholder={placeholder}
      onChange={(e) => setValue(e.target.value)}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) finish(value);
        if (e.key === "Escape") { e.stopPropagation(); finish(null); }
      }}
      onBlur={() => finish(value)}
      className="min-w-0 flex-1 rounded-[6px] bg-fill-2 px-1.5 text-body text-label outline-none placeholder:text-label-4"
    />
  );
}

function reminderDate(day: number, now: number): string {
  const sameYear = new Date(day).getFullYear() === new Date(now).getFullYear();
  return new Intl.DateTimeFormat(locale(), { month: "short", day: "numeric", ...(sameYear ? {} : { year: "numeric" }) }).format(day);
}

export function dueLabel(due: number, now: number): string {
  return `${reminderDate(due, now)} ${formatTime(due)}`;
}

export function TaskRow({ task, now, ringing, editing, onEdit, compact, agenda, projects, movable, dragged }: {
  projects?: Project[]; movable?: boolean; dragged?: boolean;
  task: Task; now: number; ringing: boolean; editing: boolean; onEdit: (open: boolean) => void;
  compact?: boolean; agenda?: boolean;
}) {
  const actions = useContext(TodoCommands);
  const [renaming, setRenaming] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const color = colorVar(task.color);
  const overdue = !task.done && task.due !== null && task.due <= now;
  return (
    <motion.div
      ref={row}
      layout="position"
      transition={compact ? { ...springs.glide, height: editing ? springs.morph : springs.close } : springs.snappy}
      initial={{ opacity: 0, height: 0 }}
      animate={{ opacity: 1, height: editing ? "auto" : 32 }}
      onAnimationComplete={() => {
        if (editing) row.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
      }}
      exit={{ opacity: 0, height: 0, transition: { duration: 0.15 } }}
      data-task-row={compact || undefined}
      style={dragged ? { filter: "opacity(40%)" } : undefined}
      data-renaming={renaming || undefined}
      className={`group overflow-hidden rounded-[10px] px-2 ${editing ? "bg-fill-1" : "hover:bg-fill-1"}`}
    >
      <div className={`flex h-8 items-center ${agenda || compact ? "gap-1.5" : "gap-2.5"}`}>
        <button
          aria-label={task.done ? t("Als offen markieren") : t("Erledigt")}
          onClick={() => actions.toggleDone(task.id, !task.done)}
          className={`pressable flex size-[18px] shrink-0 items-center justify-center rounded-full border-[1.5px] ${task.done ? "border-green bg-green text-black" : color ? "" : "border-label-3"}`}
          style={!task.done && color ? { borderColor: color } : undefined}
        >
          <AnimatePresence initial={false}>
            {task.done && (
              <motion.span
                className="flex"
                initial={{ opacity: 0, transform: "scale(0.5)" }}
                animate={{ opacity: 1, transform: "scale(1)" }}
                exit={{ opacity: 0, transform: "scale(0.5)" }}
                transition={springs.snappy}
              >
                <Check size={11} weight="bold" />
              </motion.span>
            )}
          </AnimatePresence>
        </button>
        {renaming ? (
          <NameInput
            initial={task.text}
            onDone={(text) => {
              setRenaming(false);
              if (text && text !== task.text) actions.patch(task.id, { text });
            }}
          />
        ) : (
          <button type="button"
            dir="auto"
            onPointerDown={movable ? (e) => dragTask(task.id, e) : undefined}
            onClick={(e) => {
              if (movable && e.detail > 0 && pressDragged()) return;
              if (!editing && !compact) onEdit(true);
              setRenaming(true);
            }}
            title={task.text}
            className={`min-w-0 flex-1 touch-pan-y truncate text-start text-body transition-colors duration-200 ${task.done ? "text-label-3 line-through" : "text-label"}`}
          >
            {task.text}
          </button>
        )}
        {ringing ? (
          <>
            <span className="flex shrink-0 items-center gap-1 text-caption font-medium text-orange">
              <AlarmIcon size={12} weight="fill" /> {t("Zeit ist um")}
            </span>
            <button aria-label={t("10 Min. später")} title={t("10 Min. später")} onClick={() => actions.snooze(task.id)} className="pressable flex size-6 items-center justify-center text-label-2 hover:text-label">
              <ClockClockwise size={14} weight="bold" />
            </button>
          </>
        ) : (
          task.due !== null && (agenda || !task.done) && <span data-task-due={compact || undefined} className={`tabular shrink-0 text-caption ${overdue ? "text-orange" : "text-label-3"}`}>{agenda ? formatTime(task.due) : dueLabel(task.due, now)}</span>
        )}
        <button
          aria-label={t("Zeit und Farbe")}
          title={t("Zeit und Farbe")}
          aria-expanded={editing}
          onClick={() => onEdit(!editing)}
          className={`pressable flex size-6 items-center justify-center ${editing ? "text-label" : "text-label-4 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-label-2"}`}
        >
          <Clock size={14} weight="bold" />
        </button>
        <button
          aria-label={t("Markieren")}
          onClick={() => actions.patch(task.id, { starred: !task.starred })}
          className={`pressable flex size-6 items-center justify-center ${task.starred ? "text-yellow" : "text-label-4 opacity-0 group-hover:opacity-100 focus-visible:opacity-100"}`}
        >
          <Star size={14} weight={task.starred ? "fill" : "bold"} />
        </button>
        <button
          aria-label={t("Löschen")}
          onClick={() => actions.remove(task.id)}
          className="pressable flex size-6 items-center justify-center text-label-4 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:text-label-2"
        >
          <X size={13} weight="bold" />
        </button>
      </div>
      {editing && <TaskDetails key={task.due} id={task.id} due={task.due} color={task.color} agenda={agenda} compact={compact}
        onColor={(color) => actions.patch(task.id, { color })} onSave={async (due) => {
          const result = actions.setDue(task.id, due);
          if (result && !(await result)) return;
          onEdit(false);
        }} />}
      {editing && projects && projects.length > 1 && (
        <div role="group" aria-label={t("In Projekt verschieben")} className="flex w-full flex-wrap pb-2 items-center gap-1">
          <span aria-hidden className="me-1 text-caption text-label-3">
            {t("In Projekt verschieben")}
          </span>
          {projects.filter((p) => p.id !== task.projectId).map((p) => (
            <button
              key={p.id}
              dir="auto"
              title={projectName(p)}
              onClick={() => {
                actions.move(task.id, p.id);
                onEdit(false);
              }}
              className="pressable h-6 max-w-[140px] truncate rounded-full bg-fill-2 px-2.5 text-caption text-label-2 hover:text-label"
            >
              {projectName(p)}
            </button>
          ))}
        </div>
      )}
    </motion.div>
  );
}

/** Fixed-width 24-hour input, regardless of the display clock setting. */
const clock24 = (at: number) => {
  const date = new Date(at);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
};

function TaskDetails({ id, due, color, onColor, onSave, draftButton, disabled, agenda, compact }: {
  id: string; due: number | null; color: TaskColor | null; onColor: (color: TaskColor | null) => void;
  onSave: (due: number | null) => void; draftButton?: React.RefObject<HTMLButtonElement | null>; disabled?: boolean; agenda?: boolean; compact?: boolean;
}) {
  const now = Date.now();
  const today = startOfDay(now);
  const tomorrow = addDays(today, 1);
  const [time, setTime] = useState(due !== null ? clock24(due) : "");
  const [day, setDay] = useState(() => due === null ? null : startOfDay(due));
  const [calendarOpen, setCalendarOpen] = useState(false);
  const dateButton = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLDivElement>(null);
  // A medium widget uses its own card for the picker. No native resize or
  // second window is needed, so clicking outside cannot flash the glass.
  const container = compact && calendarOpen ? dateButton.current?.closest('.desktop-card[data-size="m"] .desktop-reminders') : null;
  useEffect(() => {
    if (!calendarOpen) return;
    if (container) picker.current?.focus({ preventScroll: true });
    else if (compact) picker.current?.scrollIntoView({ block: "nearest" });
  }, [compact, calendarOpen, container]);
  const calendarId = `due-calendar-${id}`;
  const parsed = parseTime(time);
  // Until the user picks a date, keep the existing today/tomorrow shortcut for a newly set reminder.
  const picked = day ?? (parsed && defaultDay(now, parsed.h, parsed.m) === 1 ? tomorrow : today);
  const invalidTime = time.length > 0 && parsed === null;
  const unscheduled = draftButton && !time && day === null;

  useEffect(() => {
    if (!calendarOpen || !isNotchWindow) return;
    const tab = agenda ? "calendar" : "todos";
    requestExtra(tab, 176);
    return () => requestExtra(tab, 0);
  }, [calendarOpen, agenda]);

  const closeCalendar = () => {
    setCalendarOpen(false);
    if (container) requestAnimationFrame(() => dateButton.current?.focus({ preventScroll: true }));
    else dateButton.current?.focus({ preventScroll: true });
  };
  const pickDay = (next: number) => {
    setDay(next);
    if (calendarOpen) closeCalendar();
  };
  const save = () => {
    if (disabled) return;
    if (unscheduled) return onSave(null);
    if (!parsed || picked < startOfDay(Date.now())) return;
    onSave(dueAt(picked, 0, parsed.h, parsed.m));
  };
  const month = calendarOpen && (
    <motion.div ref={picker} id={calendarId} role="group" tabIndex={-1} aria-label={t("Datum")}
      initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={content.enter}
      className={container ? "desktop-reminders__picker" : "w-fit max-w-full overflow-x-auto rounded-[10px] bg-fill-1 px-2 py-1.5"}>
      <MonthCalendar now={now} picked={picked} openAt={picked} onPick={pickDay} minDay={today} minMonthOffset={0} />
      {container && <button type="button" className="pressable desktop-card__button" aria-label={t("Schließen")} onClick={closeCalendar}>
        <X size={14} weight="bold" />
      </button>}
    </motion.div>
  );
  return (
    <div
      data-task-details={compact || undefined}
      className={`space-y-1 pb-2 ${draftButton ? "px-2 pt-1" : agenda || compact ? "" : "ps-7"}`}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !calendarOpen) return;
        e.stopPropagation();
        closeCalendar();
      }}
    >
      <div className="flex flex-wrap items-center gap-2">
        <input
          value={time}
          onChange={(e) => setTime(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && !e.nativeEvent.isComposing && save()}
          placeholder={t("z. B. 14:30")}
          aria-label={t("Zeit")}
          aria-invalid={invalidTime}
          className={`tabular h-6 w-[72px] rounded-[6px] bg-fill-2 px-1.5 text-footnote text-label outline-none placeholder:text-label-4 ${invalidTime ? "ring-1 ring-red" : ""}`}
        />
        <div className="flex shrink-0 rounded-full bg-fill-1 p-0.5" role="group" aria-label={t("Tag")}>
          {[{ value: today, label: t("Heute") }, { value: tomorrow, label: t("Morgen") }].map(({ value, label }) => (
            <button
              key={value}
              type="button"
              aria-pressed={picked === value}
              onClick={() => pickDay(value)}
              className={`pressable h-5 rounded-full px-2 text-caption font-medium ${picked === value ? "bg-secondary-container text-on-secondary-container" : "text-label-3 hover:text-label-2"}`}
            >
              {label}
            </button>
          ))}
        </div>
        <button
          type="button"
          ref={dateButton}
          aria-expanded={calendarOpen}
          aria-controls={calendarOpen ? calendarId : undefined}
          aria-label={`${t("Datum")}: ${reminderDate(picked, now)}`}
          onClick={() => setCalendarOpen((open) => !open)}
          className={`pressable flex h-6 items-center gap-1 rounded-full bg-fill-1 px-2 text-caption hover:bg-fill-2 ${picked < today ? "text-orange" : "text-label"}`}
        >
          <CalendarBlank size={13} weight="bold" />
          {reminderDate(picked, now)}
        </button>
      </div>
      {container ? createPortal(month, container) : month}
      <div className="flex flex-wrap items-center gap-2">
        <div className="flex items-center gap-1" role="radiogroup" aria-label={t("Farbe")}>
          {[null, ...TASK_COLORS].map((c) => (
            <button
              type="button"
              key={c ?? "none"}
              role="radio"
              aria-checked={color === c}
              aria-label={c ? t(COLOR_NAMES[c]) : t("Keine Farbe")}
              title={c ? t(COLOR_NAMES[c]) : t("Keine Farbe")}
              onClick={() => onColor(c)}
              className={`pressable size-3.5 rounded-full ${color === c ? "ring-2 ring-label ring-offset-1 ring-offset-black" : ""} ${c ? "" : "border border-label-3"}`}
              style={c ? { background: colorVar(c)! } : undefined}
            />
          ))}
        </div>
        <span className="mx-1 h-4 w-px bg-separator" />
        <button type="button" ref={draftButton} onClick={save} disabled={disabled || (!parsed && !unscheduled) || picked < today} className="pressable m3-morph h-6 rounded-full bg-primary px-2.5 text-caption font-medium text-on-primary disabled:opacity-35">
          {draftButton ? t("Hinzufügen") : t("Erinnern")}
        </button>
        {due !== null && (
          <button
            type="button"
            onClick={() => onSave(null)}
            className="pressable h-6 rounded-full px-2 text-caption text-label-3 hover:text-label-2"
          >
            {t("Ohne Zeit")}
          </button>
        )}
      </div>
    </div>
  );
}

const COLOR_NAMES: Record<TaskColor, string> = { red: "Rot", orange: "Orange", yellow: "Gelb", green: "Grün", blue: "Blau" };
