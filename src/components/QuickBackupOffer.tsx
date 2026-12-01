import { RefreshCw } from "lucide-react";
import { useState } from "react";
import { api, errorText } from "../api";
import { taskKind } from "../lib/format";
import { keepsOneFull, type Snapshot, settleRetention, type Task } from "../types";
import { useFeedback } from "./feedback";
import { Checkbox } from "./ui";

// The side menu's offer of a quick full backup (reusePrevious) with a content check from time to time
// (verifyContent, a part of the files each run): shown while some task that makes full backups updates
// nothing in place. Applying it to several tasks at once is one dialog, with an undo.

/** What the offer switches on: a quarter of the files checked in each quick full backup. */
const QUICK_FIELDS = { reusePrevious: true, verifyContent: true, verifyParts: 4, verifyMinutes: 0 } satisfies Partial<Task>;

const DISMISSED_KEY = "backuper.quickOfferDismissed";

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

/** The dialog's body: which tasks get it (all, unless unticked). `onChange` hands the chosen ids to the caller. */
function Choice({ tasks, onChange }: { tasks: Task[]; onChange: (ids: string[]) => void }) {
  const [picked, setPicked] = useState(() => new Set(tasks.map((t) => t.id)));
  const toggle = (id: string, on: boolean) => {
    const next = new Set(picked);
    if (on) next.add(id);
    else next.delete(id);
    setPicked(next);
    onChange([...next]);
  };
  return (
    <div className="flex flex-col gap-3">
      <p>
        גיבוי מלא מהיר מעדכן את הגיבוי המלא הקודם במקום להעתיק הכול מחדש: מועתקים רק קבצים חדשים או ששונו, וזה חוסך זמן ומקום.
      </p>
      <p>
        כדי שקובץ שנפגם בגיבוי לא יישאר פגום בשקט, מופעלת גם בדיקת תקינות מדי פעם: בכל גיבוי מלא נבדק בערך רבע מהקבצים (השוואת
        תוכן מול המקור), וכל הגיבוי נבדק במהלך 4 גיבויים. קובץ שנמצא שונה מועתק מחדש.
      </p>
      <div className="flex flex-col gap-1.5 rounded-lg border border-line p-2.5">
        {tasks.map((t) => (
          <label key={t.id} className="flex cursor-pointer items-center gap-2.5">
            <Checkbox label={t.name} checked={picked.has(t.id)} onChange={(v) => toggle(t.id, v)} />
            <bdi>{t.name}</bdi>
          </label>
        ))}
      </div>
      <p className="text-xs leading-relaxed text-muted">
        החיסרון: הגיבוי הקודם לא נשמר לצד החדש, ובזמן הריצה אין עותק שלם נוסף. משימות ששומרות יותר מגיבוי מלא אחד לא מוצגות
        כאן (גיבוי מהיר דורש לשמור אחד). אפשר לשנות את הבדיקה או לכבות הכול בעריכת כל משימה.
      </p>
    </div>
  );
}

/** Hook: asks, then switches the chosen tasks to a quick full backup with periodic checks. True when something was saved. */
function useQuickFullChoice() {
  const { toast, choose } = useFeedback();
  return async (tasks: Task[]) => {
    let ids = tasks.map((t) => t.id);
    const answer = await choose<"apply" | "never">({
      title: "מעבר לגיבוי מלא מהיר עם בדיקות",
      message: <Choice tasks={tasks} onChange={(v) => (ids = v)} />,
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
    if (ids.length === 0) return false;
    try {
      // Fresh copies: the list may have changed while the dialog was open.
      const now = await api.snapshot();
      const before = quickFullCandidates(now.tasks).filter((t) => ids.includes(t.id));
      if (before.length === 0) return false;
      await api.saveTasks(before.map((t) => settleRetention({ ...t, ...QUICK_FIELDS })));
      toast({
        tone: "ok",
        title: before.length === 1 ? "הגיבוי המלא המהיר הופעל" : `הגיבוי המלא המהיר הופעל ב-${before.length} משימות`,
        message: "הבדיקה בודקת בערך רבע מהקבצים בכל גיבוי מלא.",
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
