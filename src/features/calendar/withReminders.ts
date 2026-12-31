import type { CalendarData, CalendarEvent } from "../../platform/services";
import { colorVar } from "../todos/colors.ts";
import type { Task } from "../todos/model";

export type AgendaEvent = CalendarEvent & { task?: Task };

/** View data only. The calendar notification scheduler sees external events;
 * the task scheduler remains the only owner of reminders, including snoozes. */
export function withReminders(data: CalendarData | null, tasks: Task[]) {
  const events: AgendaEvent[] = [];
  const colors = new Map(data?.calendars.map((c) => [c.id, c.color]));
  for (const task of tasks) {
    const at = task.due;
    if (at === null || !Number.isFinite(new Date(at).getTime())) continue;
    // Group dots by colour, leaving space for external calendars on busy days.
    const calendar = task.done ? "todo:done" : "todo:" + (task.color ?? "default");
    colors.set(calendar, task.done ? "var(--color-label-3)" : colorVar(task.color) ?? "var(--color-green)");
    events.push({
      id: "todo:" + task.id, calendar, task, title: task.text, start: at, end: at, allDay: false,
      location: "", url: "", description: "",
    });
  }
  const hasReminders = events.length > 0;
  return { events: events.concat(data?.events ?? []), colors, hasReminders };
}
