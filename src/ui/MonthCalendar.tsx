import { useEffect, useId, useState } from "react";
import { motion } from "motion/react";
import { content, springs } from "../design/motion";
import { firstWeekday, monthGrid, startOfDay, type CalendarEventLike } from "../features/calendar/model";
import { locale, t } from "../i18n";
import { CaretLeft, CaretRight } from "./iconset";

interface MonthCalendarProps {
  now: number;
  picked: number;
  onPick: (day: number) => void;
  /** Omit events for a compact date picker, with no event markers. */
  events?: (CalendarEventLike & { calendar: string; color?: string })[];
  colors?: ReadonlyMap<string, string>;
  desktopTitle?: string;
  minMonthOffset?: number;
  maxMonthOffset?: number;
  minDay?: number;
  /** Initial visible month; defaults to the month containing today. */
  openAt?: number;
  onMonth?: (first: number) => void;
}

function monthOffset(from: Date, to: Date) {
  return (to.getFullYear() - from.getFullYear()) * 12 + to.getMonth() - from.getMonth();
}

export function MonthCalendar({
  now,
  picked,
  onPick,
  events,
  colors,
  desktopTitle,
  minMonthOffset = -Infinity,
  maxMonthOffset = Infinity,
  minDay = -Infinity,
  openAt = now,
  onMonth,
}: MonthCalendarProps) {
  const today = startOfDay(now);
  const clamp = (shift: number) => Math.min(maxMonthOffset, Math.max(minMonthOffset, shift));
  const [month, setMonth] = useState(() => monthOffset(new Date(now), new Date(openAt)));
  const desktop = desktopTitle !== undefined;
  const selection = useId();
  const shift = desktop ? monthOffset(new Date(now), new Date(picked)) : clamp(month);
  const anchor = new Date(today);
  anchor.setDate(1);
  anchor.setMonth(anchor.getMonth() + shift);
  const first = anchor.getTime();
  const initialOffset = monthOffset(new Date(now), new Date(openAt));
  useEffect(() => setMonth(initialOffset), [initialOffset, picked]);
  useEffect(() => onMonth?.(first), [onMonth, first]);
  const language = locale();
  const title = anchor.toLocaleDateString(language, { month: "long", year: "numeric" });
  // Group markers by actual colour, including custom colours on local events.
  const markers = events?.map((e) => ({ ...e, calendar: e.color || colors?.get(e.calendar) || "var(--color-link)" }));
  const days = monthGrid(markers ?? [], first, firstWeekday(language));
  const cells = desktop && !days.slice(35).some((c) => c.inMonth) ? days.slice(0, 35) : days;
  const fullDate = new Intl.DateTimeFormat(language, { dateStyle: "full" });
  const weekdays = new Intl.DateTimeFormat(language, { weekday: "narrow" });
  const step = (by: number) => {
    if (!desktop) return setMonth((current) => clamp(clamp(current) + by));
    const end = new Date(anchor.getFullYear(), anchor.getMonth() + by + 1, 0);
    end.setDate(Math.min(new Date(picked).getDate(), end.getDate()));
    onPick(end.getTime());
  };
  const arrow = "pressable rounded-full p-1 text-label-3 hover:text-label-2 disabled:opacity-30";
  return (
    <div className={desktop ? "desktop-month" : "flex w-[212px] shrink-0 flex-col"}>
      <div className="month-heading flex items-center justify-between pb-1">
        <button type="button" className={arrow} aria-label={t("Zurück")} disabled={shift <= minMonthOffset} onClick={() => step(-1)}>
          <CaretLeft size={12} weight="bold" className="rtl:-scale-x-100" />
        </button>
        <button
          type="button"
          className="month-title pressable text-footnote font-semibold text-label"
          title={t("Heute")}
          disabled={today < minDay || minMonthOffset > 0 || maxMonthOffset < 0}
          onClick={() => {
            setMonth(0);
            onPick(today);
          }}
        >
          {desktop ? <>
            <span dir="auto">{desktopTitle || title}</span>
            <small>{desktopTitle ? title : new Date(picked).toLocaleDateString(language, { weekday: "long" })}</small>
          </> : title.charAt(0).toLocaleUpperCase(language) + title.slice(1)}
        </button>
        <button type="button" className={arrow} aria-label={t("Weiter")} disabled={shift >= maxMonthOffset} onClick={() => step(1)}>
          <CaretRight size={12} weight="bold" className="rtl:-scale-x-100" />
        </button>
      </div>
      <div className="grid grid-cols-7 text-center text-caption text-label-4">
        {cells.slice(0, 7).map((c) => (
          <span key={c.day} className="pb-0.5">
            {weekdays.format(c.day)}
          </span>
        ))}
      </div>
      <motion.div key={anchor.getTime()} className="month-days grid grid-cols-7"
        initial={desktop ? { opacity: .35 } : false} animate={{ opacity: 1 }} transition={content.enter}>
        {cells.map((c) => {
          const isToday = c.day === today;
          const isPicked = c.day === picked;
          return (
            <button
              key={c.day}
              type="button"
              disabled={c.day < minDay}
              onClick={() => onPick(c.day)}
              aria-label={fullDate.format(c.day)}
              aria-current={isToday ? "date" : undefined}
              aria-pressed={isPicked}
              data-outside={!c.inMonth || undefined}
              className={desktop ? "desktop-calendar__cell pressable" :
                `pressable relative flex flex-col items-center justify-center rounded-[8px] disabled:opacity-35 ${events ? "h-[26px]" : "h-[22px]"} ${isPicked ? "bg-secondary-container" : "enabled:hover:bg-fill-1"}`}
            >
              {desktop && isPicked && !isToday && <motion.span layoutId={selection} className="desktop-calendar__selection" transition={springs.glide} />}
              <span className={desktop ? "desktop-calendar__number" :
                `tabular flex size-[17px] items-center justify-center rounded-full text-caption leading-none ${
                  isToday ? "bg-primary font-semibold text-on-primary" : c.inMonth ? "text-label" : "text-label-4"
                }`}>
                {new Date(c.day).getDate()}
              </span>
              {events && (
                <span aria-hidden="true" className="month-marks flex h-[4px] items-center gap-[2px]" style={{ opacity: c.inMonth ? 1 : .4 }}>
                  {c.calendars.slice(0, 3).map((background) => (
                    <span key={background} className="size-[4px] rounded-full" style={{ background }} />
                  ))}
                </span>
              )}
            </button>
          );
        })}
      </motion.div>
    </div>
  );
}
