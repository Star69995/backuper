import { Check, ChevronDown, ChevronLeft, RefreshCw } from "lucide-react";
import { useState } from "react";
import { api, errorText } from "../api";
import { taskKind } from "../lib/format";
import { keepsOneFull, type Schedule, type Snapshot, settleRetention, type Task } from "../types";
import { useFeedback } from "./feedback";
import { Checkbox, cx, inputCls, Menu } from "./ui";

// The side menu's offer of a quick full backup (reusePrevious) with a content check from time to time
// (verifyContent, a part of the files each run): shown while some task that makes full backups updates
// nothing in place. Applying it to several tasks at once is one dialog, with an undo.

const DISMISSED_KEY = "backuper.quickOfferDismissed";

/** How often the whole backup is checked. A period is turned into a part per full backup, task by task. */
type How = "d60" | "d30" | "d7" | "all" | "time";

const HOW: { value: How; label: string }[] = [
  { value: "d60", label: "כל הגיבוי נבדק פעם בחודשיים (מומלץ)" },
  { value: "d30", label: "כל הגיבוי נבדק פעם בחודש" },
  { value: "d7", label: "כל הגיבוי נבדק פעם בשבוע" },
  { value: "all", label: "כל הגיבוי בכל גיבוי מלא" },
  { value: "time", label: "עד 30 דקות בכל גיבוי מלא" },
];
const DEFAULT_HOW: How = "d60";
const PERIOD_DAYS: Partial<Record<How, number>> = { d60: 60, d30: 30, d7: 7 };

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

/** What the offer switches on (`verifyMinutes` and `verifyParts` are alternatives). */
function quickFields(t: Task, how: How): Pick<Task, "reusePrevious" | "verifyContent" | "verifyParts" | "verifyMinutes"> {
  const days = PERIOD_DAYS[how];
  return {
    reusePrevious: true,
    verifyContent: true,
    verifyParts: days ? partsFor(t, days) : 1,
    verifyMinutes: how === "time" ? 30 : 0,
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
  if (how === "all") return "כל הגיבוי בכל גיבוי מלא";
  if (how === "time") return "עד 30 דקות בכל גיבוי מלא";
  const parts = partsFor(t, PERIOD_DAYS[how]!);
  if (fullsPerDay(fullSchedule(t)) === null) return `כל הגיבוי במהלך ${MANUAL_PARTS} גיבויים (לפי הגיבוי הידני)`;
  return parts === 1 ? "כל הגיבוי בכל גיבוי מלא" : `כל הגיבוי במהלך ${parts} גיבויים מלאים`;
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
  return (
    <div className="flex flex-col gap-3">
      <p>
        גיבוי מלא מהיר מעדכן את הגיבוי המלא הקודם במקום להעתיק הכול מחדש: מועתקים רק קבצים חדשים או ששונו, וזה חוסך זמן ומקום.
      </p>
      <p>
        כדי שקובץ שנפגם בגיבוי לא יישאר פגום בשקט, מופעלת גם בדיקת תקינות: בכל גיבוי מלא נבדק חלק מהקבצים (השוואת תוכן מול
        המקור), כך שכל הגיבוי נבדק מדי פעם (ברירת המחדל: פעם בחודשיים, אפשר לשנות בהגדרות בדיקה). קובץ שנמצא שונה מועתק מחדש.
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
          <div className="flex flex-col gap-1.5 ps-5">
            <span className="text-[13px] text-muted">באיזו תדירות לבדוק את תוכן הגיבוי</span>
            <Menu
              fill
              items={HOW.map((h) => ({
                label: h.label,
                icon: how === h.value ? <Check size={14} /> : undefined,
                onClick: () => update(picked, h.value),
              }))}
              trigger={(open) => (
                <button
                  type="button"
                  aria-haspopup="menu"
                  onClick={open}
                  className={cx(inputCls, "flex w-full cursor-pointer items-center justify-between gap-2 text-start")}
                >
                  <span className="truncate">{HOW.find((h) => h.value === how)!.label}</span>
                  <ChevronDown size={14} className="shrink-0 text-muted" />
                </button>
              )}
            />
            <span className="text-xs leading-relaxed text-muted">
              תקופה (חודשיים, חודש, שבוע) מחולקת לכל משימה לפי תדירות הגיבוי המלא שלה: כל גיבוי בודק חלק אחר מהקבצים, וכל הגיבוי
              נבדק בתוך התקופה. בדיקה בכל גיבוי מלא הכי יסודית אבל מאריכה כל גיבוי בערך כמו העתקה מלאה. הגבלת זמן עוצרת את הבדיקה
              אחרי 30 דקות וממשיכה מאותה נקודה בגיבוי הבא. את המספרים אפשר לשנות אחר כך בעריכת המשימה.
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
        message: `בדיקת התקינות: ${HOW.find((h) => h.value === choice.how)!.label}.`,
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
