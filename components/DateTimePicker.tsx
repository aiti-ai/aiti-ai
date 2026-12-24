"use client";

import { useMemo, useState } from "react";
import { useI18n } from "@/hooks/useI18n";
import {
  buildMonthMatrix,
  clampCountdownPart,
  formatLocalDateTime,
  formatLocalInputParts,
  localDate,
  normalizeYearMonth,
  parseLocalInput,
  parseLocalInputParts,
  type CalendarCell,
  type LocalDateTimeParts,
} from "@/lib/delayed-send";
import styles from "./DateTimePicker.module.css";

interface Props {
  /** datetime-local value (`YYYY-MM-DDTHH:mm:ss`) or "" when unset. */
  value: string;
  onChange: (value: string) => void;
  ariaLabel?: string;
}

const HOURS = Array.from({ length: 24 }, (_, i) => i);
const MINUTES = Array.from({ length: 60 }, (_, i) => i);
const pad2 = (n: number) => String(n).padStart(2, "0");

function nowParts(): LocalDateTimeParts {
  const d = new Date();
  return {
    ymd: { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate() },
    hour: d.getHours(),
    minute: d.getMinutes(),
    second: d.getSeconds(),
  };
}

function keyOf(ymd: { year: number; month: number; day: number }): string {
  return `${ymd.year}-${ymd.month}-${ymd.day}`;
}

/**
 * In-house date-time picker: the browser's native datetime control has no confirm
 * button, so the exact-time field gets its own calendar + hour/minute/second selects
 * with explicit Clear / Today / OK actions.
 */
export function DateTimePicker({ value, onChange, ariaLabel }: Props) {
  const { t, locale } = useI18n();
  const [open, setOpen] = useState(false);
  /** Uncommitted selection; only OK writes it back through onChange. */
  const [draft, setDraft] = useState("");
  const [view, setView] = useState(() => {
    const p = parseLocalInputParts(value);
    if (p) return { year: p.ymd.year, month: p.ymd.month };
    const n = nowParts();
    return { year: n.ymd.year, month: n.ymd.month };
  });

  const weekdayLabels = useMemo(() => {
    const fmt = new Intl.DateTimeFormat(locale, { weekday: "short" });
    // 2024-01-01 is a Monday: index 0..6 maps to Monday..Sunday in the viewer's locale.
    return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(2024, 0, 1 + i)));
  }, [locale]);
  const monthTitle = useMemo(
    () => new Intl.DateTimeFormat(locale, { year: "numeric", month: "long" })
      .format(localDate({ year: view.year, month: view.month, day: 1 })),
    [locale, view],
  );
  const dayFormatter = useMemo(
    () => new Intl.DateTimeFormat(locale, { dateStyle: "full" }),
    [locale],
  );
  const weeks = useMemo(() => buildMonthMatrix(view.year, view.month), [view]);

  const draftParts = parseLocalInputParts(draft);
  const selectedKey = draftParts ? keyOf(draftParts.ymd) : null;
  const todayKey = keyOf(nowParts().ymd);
  const committed = parseLocalInput(value);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const parts = parseLocalInputParts(value);
    const fallback = nowParts();
    // An unparsable value never becomes the draft: it would be committed back verbatim.
    setDraft(parts ? value : formatLocalInputParts(fallback));
    setView(parts
      ? { year: parts.ymd.year, month: parts.ymd.month }
      : { year: fallback.ymd.year, month: fallback.ymd.month });
    setOpen(true);
  };

  const shiftMonth = (delta: number) => {
    setView((v) => normalizeYearMonth(v.year, v.month + delta));
  };

  const pickDay = (cell: CalendarCell) => {
    const time = draftParts ?? nowParts();
    setDraft(formatLocalInputParts({
      ymd: { year: cell.year, month: cell.month, day: cell.day },
      hour: time.hour,
      minute: time.minute,
      second: time.second,
    }));
    // A padding day belongs to the adjacent month: follow it so the grid stays truthful.
    if (!cell.inMonth) setView({ year: cell.year, month: cell.month });
  };

  const setTime = (part: "hour" | "minute" | "second", raw: number) => {
    const next = { ...(draftParts ?? nowParts()) };
    next[part] = clampCountdownPart(raw, part === "hour" ? 23 : 59);
    setDraft(formatLocalInputParts(next));
  };

  const pickToday = () => {
    const n = nowParts();
    setDraft(formatLocalInputParts(n));
    setView({ year: n.ymd.year, month: n.ymd.month });
  };

  const clear = () => {
    setDraft("");
    onChange("");
    setOpen(false);
  };

  const confirm = () => {
    if (!parseLocalInputParts(draft)) return;
    onChange(draft);
    setOpen(false);
  };

  return (
    <div className={styles.root}>
      <button
        type="button"
        className={styles.field}
        onClick={toggle}
        aria-expanded={open}
        aria-label={ariaLabel ?? t("chat.delayedSendExact")}
      >
        <span className={committed === null ? styles.placeholder : styles.value}>
          {committed === null ? t("chat.delayedSendPickTime") : formatLocalDateTime(committed)}
        </span>
        <svg
          className={styles.icon}
          width={14}
          height={14}
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth={2}
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <rect x="3" y="4" width="18" height="18" rx="2" />
          <path d="M16 2v4M8 2v4M3 10h18" />
        </svg>
      </button>
      {open && (
        <div className={styles.picker}>
          <div className={styles.header}>
            <button
              type="button"
              className={styles.nav}
              onClick={() => shiftMonth(-1)}
              aria-label={t("chat.delayedSendPrevMonth")}
            >
              ‹
            </button>
            <span className={styles.title}>{monthTitle}</span>
            <button
              type="button"
              className={styles.nav}
              onClick={() => shiftMonth(1)}
              aria-label={t("chat.delayedSendNextMonth")}
            >
              ›
            </button>
          </div>
          <div className={styles.weekdays} aria-hidden="true">
            {weekdayLabels.map((label) => <span key={label}>{label}</span>)}
          </div>
          <div className={styles.grid}>
            {weeks.flat().map((cell) => {
              const key = keyOf(cell);
              const selected = key === selectedKey;
              const isToday = cell.inMonth && key === todayKey;
              return (
                <button
                  key={key}
                  type="button"
                  className={[
                    styles.day,
                    cell.inMonth ? "" : styles.outside,
                    selected ? styles.selected : "",
                    isToday ? styles.today : "",
                  ].join(" ")}
                  aria-label={dayFormatter.format(localDate(cell))}
                  aria-pressed={selected}
                  onClick={() => pickDay(cell)}
                >
                  {cell.day}
                </button>
              );
            })}
          </div>
          <div className={styles.timeRow}>
            <label className={styles.timeField}>
              <select
                value={draftParts?.hour ?? 0}
                onChange={(e) => setTime("hour", Number(e.target.value))}
                aria-label={t("chat.delayedSendHours")}
              >
                {HOURS.map((h) => <option key={h} value={h}>{pad2(h)}</option>)}
              </select>
              <span>{t("chat.delayedSendHours")}</span>
            </label>
            <label className={styles.timeField}>
              <select
                value={draftParts?.minute ?? 0}
                onChange={(e) => setTime("minute", Number(e.target.value))}
                aria-label={t("chat.delayedSendMinutes")}
              >
                {MINUTES.map((m) => <option key={m} value={m}>{pad2(m)}</option>)}
              </select>
              <span>{t("chat.delayedSendMinutes")}</span>
            </label>
            <label className={styles.timeField}>
              <select
                value={draftParts?.second ?? 0}
                onChange={(e) => setTime("second", Number(e.target.value))}
                aria-label={t("chat.delayedSendSeconds")}
              >
                {MINUTES.map((s) => <option key={s} value={s}>{pad2(s)}</option>)}
              </select>
              <span>{t("chat.delayedSendSeconds")}</span>
            </label>
          </div>
          <div className={styles.footer}>
            <button type="button" className={styles.link} onClick={clear}>
              {t("chat.delayedSendClear")}
            </button>
            <button type="button" className={styles.link} onClick={pickToday}>
              {t("chat.delayedSendToday")}
            </button>
            <span className={styles.spacer} />
            <button type="button" className={styles.confirm} disabled={!draft} onClick={confirm}>
              {t("chat.delayedSendDateTimeOk")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
