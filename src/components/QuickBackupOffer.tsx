import { ChevronLeft, RefreshCw } from "lucide-react";
import { useState } from "react";
import { api, errorText } from "../api";
import { taskKind } from "../lib/format";
import { keepsOneFull, type Schedule, type Snapshot, settleRetention, type Task } from "../types";
import { useFeedback } from "./feedback";
import { VerifyScopeRow, type VerifyScope } from "./TaskEditor";
import { Checkbox, cx } from "./ui";

// The side menu's offer of a quick full backup (reusePrevious) with a content check from time to time
// (verifyContent, a part of the files each run): shown while some task that makes full backups updates
// nothing in place. Applying it to several tasks at once is one dialog, with an undo.

const DISMISSED_KEY = "backuper.quickOfferDismissed";

/**
 * How the content check runs, as in the task editor. `parts` null = the default: the whole backup checked once in
 * two months, which is a different number of quick full backups for each task (its full schedule decides).
 */
interface How {
  scope: VerifyScope;
  parts: number | null;
  minutes: number;
}

const DEFAULT_HOW: How = { scope: "parts", parts: null, minutes: 30 };
/** The default period, in days. */
const DEFAULT_DAYS = 60;

/** The schedule whose runs are full backups: the task's own for a full task, the full schedule of a combined one. */
const fullSchedule = (t: Task): Schedule | null => (t.mode === "full" ? t.schedule : t.fullSchedule);

/** Full backups a day (null = no regular schedule, so no way to tell). */
function fullsPerDay(s: Schedule | null): number | null {
  switch (s?.kind) {
    case "daily":
      return 1;
    case "weekly":
      return s.days.length / 7;
    case "monthly":
      return 1 / 30.4;
    case "interval":
      return s.minutes > 0 ? 1440 / s.minutes : null;
    default:
      return null;
  }
}

/** Without a regular schedule (a manual task): a part per run, the way the editor starts. */
const MANUAL_PARTS = 4;

/** Over how many full backups the whole backup gets checked, for a period given in days. */
function partsFor(t: Task, days: number) {
  const perDay = fullsPerDay(fullSchedule(t));
  return perDay === null ? MANUAL_PARTS : Math.min(100, Math.max(1, Math.round(days * perDay)));
}

/** Over how many quick full backups the whole backup is checked in `how`, for this task (1 = in every one). */
const partsOf = (t: Task, how: How) => (how.scope === "parts" ? (how.parts ?? partsFor(t, DEFAULT_DAYS)) : 1);

/** What the offer switches on (`verifyMinutes` and `verifyParts` are alternatives). */
function quickFields(t: Task, how: How): Pick<Task, "reusePrevious" | "verifyContent" | "verifyParts" | "verifyMinutes"> {
  return {
    reusePrevious: true,
    verifyContent: true,
    verifyParts: partsOf(t, how),
    verifyMinutes: how.scope === "time" ? how.minutes : 0,
  };
}

/**
 * Tasks the offer fits: they make full backups and already keep exactly one (a quick full backup needs that,
 * so a task keeping several is never changed behind the user's back, its older backups would go).
 */
export const quickFullCandidates = (tasks: Task[]) =>
  tasks.filter((t) => t.enabled && !t.cobianPending && !t.reusePrevious && taskKind(t) !== "incremental" && keepsOneFull(t));

function readDismissed(): string[] {
  try {
    const v = JSON.parse(localStorage.getItem(DISMISSED_KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function writeDismissed(ids: string[]) {
  try {
    localStorage.setItem(DISMISSED_KEY, JSON.stringify(ids));
  } catch {
    /* only a convenience */
  }
}

/** One line per task: how the chosen way comes out for it. */
function hintFor(t: Task, how: How) {
  if (how.scope === "time") return `עד ${how.minutes} דקות בכל גיבוי מלא`;
  const parts = partsOf(t, how);
  if (parts <= 1) return "כל הגיבוי בכל גיבוי מלא";
  if (how.parts === null && fullsPerDay(fullSchedule(t)) === null) return `כל הגיבוי במהלך ${parts} גיבויים (לפי הגיבוי הידני)`;
  return `כל הגיבוי במהלך ${parts} גיבויים מלאים`;
}

/** The dialog's body: which tasks get it (all, unless unticked) and how the check runs. `onChange` hands the choice to the caller. */
function Choice({ tasks, onChange }: { tasks: Task[]; onChange: (c: { ids: string[]; how: How }) => void }) {
  const [picked, setPicked] = useState(() => new Set(tasks.map((t) => t.id)));
  const [how, setHow] = useState<How>(DEFAULT_HOW);
  const [more, setMore] = useState(false);
  const update = (ids: Set<string>, h: How) => {
    setPicked(ids);
    setHow(h);
    onChange({ ids: [...ids], how: h });
  };
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    update(next, how);
  };
  // The number shown while it is the default: what the chosen tasks get (the first one's when they differ).
  const chosen = tasks.filter((t) => picked.has(t.id));
  const autoParts = Math.max(2, partsFor(chosen[0] ?? tasks[0], DEFAULT_DAYS));
  const differ = chosen.some((t) => partsFor(t, DEFAULT_DAYS) !== partsFor(chosen[0], DEFAULT_DAYS));
  return (
    <div className="flex flex-col gap-3">
      <p>
        גיבוי מלא מהיר מעדכן את הגיבוי המלא הקודם במקום להעתיק הכול מחדש: מועתקים רק קבצים חדשים או ששונו, וזה חוסך זמן ומקום.
      </p>
      <p>
        כדי שקובץ שנפגם בגיבוי לא יישאר פגום בשקט, מופעלת גם בדיקת תקינות: בכל גיבוי מלא נבדק חלק מהקבצים (השוואת תוכן מול
        המקור), כך שכל הגיבוי נבדק מדי פעם (ברירת המחדל: פעם בחודשיים). קובץ שנמצא שונה מועתק מחדש.
      </p>
      <div className="flex flex-col gap-1.5 rounded-lg border border-line p-2.5">
        {tasks.map((t) => (
          <label key={t.id} className="flex cursor-pointer items-center gap-2.5">
            <Checkbox label={t.name} checked={picked.has(t.id)} onChange={(v) => toggle(t.id, v)} />
            <span className="flex min-w-0 flex-col leading-tight">
              <bdi className="truncate">{t.name}</bdi>
              <span className="text-xs text-muted">{hintFor(t, how)}</span>
            </span>
          </label>
        ))}
      </div>
      <div className="flex flex-col gap-2">
        <button
          type="button"
          aria-expanded={more}
          onClick={() => setMore((v) => !v)}
          className="flex items-center gap-1.5 self-start rounded-md py-0.5 text-[13px] font-medium text-accent hover:underline"
        >
          <ChevronLeft size={14} className={cx("transition-transform", more && "-rotate-90")} />
          הגדרות בדיקה
        </button>
        {more && (
          <div className="flex flex-col gap-2 ps-5">
            <VerifyScopeRow
              scope={how.scope}
              parts={how.parts ?? autoParts}
              minutes={how.minutes}
              onScope={(scope) => update(picked, { ...how, scope })}
              onParts={(parts) => update(picked, { ...how, parts })}
              onMinutes={(minutes) => update(picked, { ...how, minutes })}
            />
            {how.scope === "parts" && (
              <span className="text-xs leading-relaxed text-muted">
                {how.parts === null ? (
                  <>
                    ברירת המחדל: כל הגיבוי נבדק פעם בחודשיים.{" "}
                    {differ
                      ? "מספר הגיבויים נקבע לכל משימה לפי תדירות הגיבוי המלא שלה (מופיע ליד כל משימה), והמספר כאן הוא של המשימה הראשונה. הקלדת מספר מחילה אותו על כל המשימות."
                      : "מספר הגיבויים נקבע לפי תדירות הגיבוי המלא של המשימות."}
                  </>
                ) : (
                  <>
                    המספר הזה יחול על כל המשימות שנבחרו.{" "}
                    <button type="button" className="text-accent hover:underline" onClick={() => update(picked, { ...how, parts: null })}>
                      חזרה לברירת המחדל (פעם בחודשיים)
                    </button>
                  </>
                )}
              </span>
            )}
            <span className="text-xs leading-relaxed text-muted">
              בדיקה בכל גיבוי מלא היא הכי יסודית, אבל מאריכה כל גיבוי בערך כמו העתקה מלאה. את ההגדרות אפשר לשנות אחר כך בעריכת
              המשימה.
            </span>
          </div>
        )}
      </div>
      <p className="text-xs leading-relaxed text-muted">
        החיסרון: הגיבוי הקודם לא נשמר לצד החדש, ובזמן הריצה אין עותק שלם נוסף. משימות ששומרות יותר מגיבוי מלא אחד לא מוצגות
        כאן (גיבוי מהיר דורש לשמור אחד).
      </p>
    </div>
  );
}

/** Hook: asks, then switches the chosen tasks to a quick full backup with periodic checks. True when something was saved. */
function useQuickFullChoice() {
  const { toast, choose } = useFeedback();
  return async (tasks: Task[]) => {
    let choice = { ids: tasks.map((t) => t.id), how: DEFAULT_HOW };
    const answer = await choose<"apply" | "never">({
      title: "מעבר לגיבוי מלא מהיר עם בדיקות",
      message: <Choice tasks={tasks} onChange={(c) => (choice = c)} />,
      options: [
        { value: "never", label: "לא להציע שוב" },
        { value: "apply", label: "הפעלה במשימות שנבחרו" },
      ],
    });
    if (answer === "never") {
      writeDismissed([...new Set([...readDismissed(), ...tasks.map((t) => t.id)])]);
      return true;
    }
    if (answer !== "apply") return false;
    if (choice.ids.length === 0) return false;
    try {
      // Fresh copies: the list may have changed while the dialog was open.
      const now = await api.snapshot();
      const before = quickFullCandidates(now.tasks).filter((t) => choice.ids.includes(t.id));
      if (before.length === 0) return false;
      await api.saveTasks(before.map((t) => settleRetention({ ...t, ...quickFields(t, choice.how) })));
      toast({
        tone: "ok",
        title: before.length === 1 ? "הגיבוי המלא המהיר הופעל" : `הגיבוי המלא המהיר הופעל ב-${before.length} משימות`,
        message: "בדיקת התקינות הופעלה. אפשר לשנות אותה בעריכת המשימה.",
        action: { label: "ביטול", onClick: () => api.saveTasks(before).then(() => undefined, () => undefined) },
      });
      return true;
    } catch (e) {
      toast({ tone: "bad", title: "לא ניתן לשמור את השינוי", message: errorText(e) });
      return false;
    }
  };
}

/**
 * The side menu's offer: some enabled task makes full backups, keeps one of them and doesn't update it in place.
 * "לא להציע שוב" hides it for those tasks on this machine; a task that appears later brings it back.
 */
export function QuickBackupSideOffer({ snap, onDone }: { snap: Snapshot; onDone?: () => void }) {
  const ask = useQuickFullChoice();
  // Re-read after the dialog, so a dismissal hides it at once.
  const [dismissed, setDismissed] = useState(readDismissed);
  const tasks = quickFullCandidates(snap.tasks).filter((t) => !dismissed.includes(t.id));
  if (tasks.length === 0) return null;
  return (
    <button
      type="button"
      onClick={() =>
        ask(tasks).then((done) => {
          if (!done) return;
          setDismissed(readDismissed());
          onDone?.();
        })
      }
      title="מעבר לגיבוי מלא מהיר עם בדיקת תקינות מדי פעם - חוסך זמן ומקום"
      className="flex w-full items-center gap-2 rounded-lg border border-accent/40 bg-accent-soft px-2.5 py-2 text-start text-[13px] text-accent transition-colors hover:bg-hover"
    >
      <RefreshCw size={16} className="shrink-0" />
      <span className="hidden flex-col leading-tight md:flex">
        <span className="font-medium text-fg">גיבוי מלא מהיר</span>
        <span className="text-xs">{tasks.length === 1 ? "במשימה אחת" : `ב-${tasks.length} משימות`} - לחצו למעבר, עם בדיקות</span>
      </span>
    </button>
  );
}
