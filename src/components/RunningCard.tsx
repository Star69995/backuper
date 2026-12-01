import { Pause, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api";
import { useEta } from "../lib/eta";
import { fmtBytes, fmtDuration, fmtFinishAt, fmtNumber, fmtRemaining, fmtSmart, MODE_LABEL } from "../lib/format";
import type { Job, Progress, Task } from "../types";
import { AdminPermissionOffer, useAdminPermission } from "./adminPermission";
import { useStopTask } from "./stopTask";
import { Button, PathText, ProgressBar, SkipIcon, Spinner } from "./ui";

export default function RunningCard({
  progress: p,
  queue,
  tasks,
  waitingForDelete = false,
  deleteWaitUntil = null,
}: {
  progress: Progress;
  queue: Job[];
  tasks: Task[];
  /** A delete-before failed and the run waits for the user's answer (DeleteProblemDialog). */
  waitingForDelete?: boolean;
  /** A scheduled run goes on without the delete at this time. */
  deleteWaitUntil?: string | null;
}) {
  const stopTask = useStopTask();
  const admin = useAdminPermission().status;
  // Re-render every second for the elapsed timer.
  const [, tick] = useState(0);
  useEffect(() => {
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);

  // The content check of a quick full backup: its own counters (files compared), exact from the start.
  const verifying = p.phase === "verifying";
  const scanning = p.phase !== "copying" && !verifying;
  const phaseText = {
    scanning: "סורק את הקבצים...",
    deleting: waitingForDelete ? "ממתין להחלטה: גיבוי ישן לא נמחק" : "מוחק גיבויים קודמים לפני ההעתקה...",
    pruning: "מנקה מהגיבוי קבצים שכללי הסינון מדלגים עליהם...",
    verifying: "בודק את תקינות הגיבוי: משווה את התוכן למקור",
    vss: admin === "on" ? "מגבה קבצים פתוחים דרך VSS (בהרשאה הקבועה)..." : "מגבה קבצים פתוחים דרך VSS (ייתכן ש-Windows מבקשת אישור)...",
    copying: "מעתיק קבצים",
  }[waitingForDelete ? "deleting" : p.phase];
  // No totals while copying = the pre-scan was skipped and nothing could estimate the work: counters only.
  // An estimate from the previous backup can fall short (the source grew): "X of Y" and a percentage would read wrong.
  const overshot = p.bytesDone > p.bytesTotal || p.filesDone > p.filesTotal;
  const unknownTotal = !scanning && ((p.filesTotal === 0 && p.bytesTotal === 0) || overshot);
  // Totals may be an estimate from the previous backup, so never show a finished bar mid-copy.
  const pct =
    unknownTotal || scanning
      ? null
      : p.bytesTotal > 0
        ? Math.min(99, (p.bytesDone / p.bytesTotal) * 100)
        : p.filesTotal > 0
          ? Math.min(99, (p.filesDone / p.filesTotal) * 100)
          : null;
  // Without exact totals (a scan still running, or an estimate from the last backup) the time is approximate.
  const approx = p.totals === "estimate";
  const etaRaw = useEta(p);
  const eta = unknownTotal || verifying ? null : etaRaw.source;
  // The content check: its own time left, up to its time limit when it has one (it then stops and carries on next time).
  const untilSecs = p.verifyUntil ? Math.max(0, (new Date(p.verifyUntil).getTime() - Date.now()) / 1000) : null;
  const verifyLeft = !verifying || etaRaw.source === null ? untilSecs : untilSecs === null ? etaRaw.source : Math.min(etaRaw.source, untilSecs);
  const verifyStops = untilSecs !== null && (etaRaw.source === null || untilSecs < etaRaw.source);
  const multi = p.sourceCount > 1;
  const after = p.sourceCount - p.sourceIndex;
  // Several sources: the bar and the main numbers are for the whole task when the later folders have
  // earlier runs to go by (their size comes from those), else the bar has one part per folder.
  const later = after === 0 ? 0 : p.laterBytes;
  const whole =
    multi && !verifying && pct !== null && later !== null && p.bytesTotal > 0
      ? {
          pct: Math.min(99, ((p.earlierBytes + p.bytesDone) / (p.earlierBytes + p.bytesTotal + later)) * 100),
          eta: eta === null ? null : etaRaw.total,
        }
      : null;
  const counts = scanning ? (
    <span>
      {waitingForDelete
        ? deleteWaitUntil
          ? `הגיבוי ימשיך אחרי שתבחרו בחלון שנפתח, או לבד בלי המחיקה ב-${fmtSmart(deleteWaitUntil).replace("היום ", "")}`
          : "הגיבוי ימשיך אחרי שתבחרו בחלון שנפתח"
        : p.phase === "deleting"
          ? "מפנה מקום ביעד"
          : p.phase === "pruning"
            ? "הכללים שונו מאז ההעתקה הקודמת בתיקייה"
            : p.phase === "vss"
              ? "הקבצים נקראים מתצלום מצב של הכונן"
              : "מחשב את כמות השינויים"}
    </span>
  ) : verifying ? (
    <span>
      נבדקו {fmtNumber(p.filesDone)} מתוך {fmtNumber(p.filesTotal)} קבצים, <bdi dir="ltr">{fmtBytes(p.bytesDone)}</bdi> מתוך{" "}
      <bdi dir="ltr">{fmtBytes(p.bytesTotal)}</bdi>.{" "}
      {verifyLeft !== null &&
        (verifyStops
          ? `הבדיקה תיעצר בעוד ${fmtRemaining(verifyLeft)} (מגבלת הזמן) ותמשיך מאותה נקודה בגיבוי הבא. `
          : `נותרו לבדיקה כ-${fmtRemaining(verifyLeft)}. `)}
      ההעתקה מתחילה אחרי הבדיקה
    </span>
  ) : unknownTotal ? (
    <span>
      הועתקו {fmtNumber(p.filesDone)} קבצים, <bdi dir="ltr">{fmtBytes(p.bytesDone)}</bdi>
    </span>
  ) : (
    <span>
      {fmtNumber(p.filesDone)} מתוך {fmtNumber(p.filesTotal)} קבצים, <bdi dir="ltr">{fmtBytes(p.bytesDone)}</bdi> מתוך{" "}
      <bdi dir="ltr">{fmtBytes(p.bytesTotal)}</bdi>
    </span>
  );
  const queuedNames = queue.map((j) => tasks.find((t) => t.id === j.taskId)?.name).filter(Boolean);

  return (
    <section className="rounded-xl border border-accent/30 bg-panel p-4 shadow-sm">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-3">
          <span className="flex size-9 items-center justify-center rounded-lg bg-accent-soft text-accent">
            <Spinner />
          </span>
          <div>
            <div className="font-semibold">
              מגבה: {p.taskName} <span className="text-[13px] font-normal text-muted">({MODE_LABEL[p.mode]})</span>
            </div>
            <div className="text-[13px] text-muted">
              {phaseText} - {fmtDuration(p.startedAt)}
            </div>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Button size="sm" variant="secondary" icon={<Pause size={14} />} onClick={() => api.cancelTask(p.taskId)}>
            השהיה
          </Button>
          <Button
            size="sm"
            variant="secondary"
            className="text-bad"
            icon={<Square size={14} />}
            onClick={() => stopTask(p.taskId, p.taskName)}
          >
            עצירה
          </Button>
        </div>
      </div>
      <div className="mt-4 flex flex-col gap-2">
        {multi ? (
          <>
            <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1 text-[13px]">
              <span className="font-medium">
                כל המשימה ({p.sourceCount} תיקיות):{" "}
                {whole ? <bdi dir="ltr">~{Math.floor(whole.pct)}%</bdi> : `עכשיו תיקייה ${p.sourceIndex} מתוך ${p.sourceCount}`}
              </span>
              <span className="text-muted">
                {whole?.eta != null ? (
                  <>
                    נותרו בערך {fmtRemaining(whole.eta)} לכל המשימה (<bdi dir="ltr">{fmtFinishAt(whole.eta)}</bdi>)
                  </>
                ) : after > 0 ? (
                  "הזמן לכל המשימה עוד לא ידוע"
                ) : null}
              </span>
            </div>
            {whole ? <ProgressBar value={whole.pct} /> : <SourcesBar index={p.sourceIndex} count={p.sourceCount} pct={pct} />}
            <div className="mt-1 flex flex-col gap-1 rounded-lg bg-hover/50 px-3 py-2 text-xs text-muted">
              <div className="flex flex-wrap justify-between gap-x-4 gap-y-1">
                <span className="truncate">
                  <span className="font-medium text-fg">
                    תיקייה {p.sourceIndex} מתוך {p.sourceCount}
                    {pct !== null && (
                      <>
                        {": "}
                        <bdi dir="ltr">
                          {approx && "~"}
                          {Math.floor(pct)}%
                        </bdi>
                      </>
                    )}
                  </span>{" "}
                  - <PathText path={p.sourcePath} />
                </span>
                {eta !== null && !whole?.eta && (
                  <span>
                    {approx ? "נותרו בערך " : "נותרו כ-"}
                    {fmtRemaining(eta)} לתיקייה הזו
                    {after > 0 && (after === 1 ? ", ואחריה עוד תיקייה אחת" : `, ואחריה עוד ${after} תיקיות`)}
                  </span>
                )}
              </div>
              {counts}
            </div>
          </>
        ) : (
          <>
            <ProgressBar value={pct} />
            <div className="flex flex-wrap justify-between gap-x-4 gap-y-1 text-xs text-muted">
              {counts}
              <span className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span>
                  {eta !== null && (
                    <>
                      {approx ? "נותרו בערך " : "נותרו כ-"}
                      {fmtRemaining(eta)} (<bdi dir="ltr">{fmtFinishAt(eta)}</bdi>)
                    </>
                  )}
                  {pct !== null && (
                    <>
                      {eta !== null && " - "}
                      <bdi dir="ltr">
                        {approx && "~"}
                        {Math.floor(pct)}%
                      </bdi>
                    </>
                  )}
                </span>
              </span>
            </div>
          </>
        )}
        {p.totalsScan && (
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted">
            {p.totals === "unknown" && <span>סורק את המקור בצד כדי לחשב כמה נשאר</span>}
            <Button
              size="sm"
              variant="ghost"
              icon={<SkipIcon size={13} />}
              title="ההעתקה ממשיכה כרגיל, בלי אחוזים וזמן סיום משוער"
              onClick={() => api.skipTotalsScan()}
            >
              דילוג על החישוב
            </Button>
          </div>
        )}
        {p.currentFile && (
          <div dir="ltr" className="truncate text-xs text-muted">
            <PathText path={p.currentFile} />
          </div>
        )}
        {!scanning && !verifying && !p.currentFile && (
          <div className="text-xs text-muted">
            מחכה לקובץ הראשון להעתקה. אם התיקייה כבר מכילה קבצים מהעתקה קודמת, הם נבדקים קודם והבדיקה יכולה לקחת כמה דקות
          </div>
        )}
        {p.phase === "vss" && (
          <AdminPermissionOffer>
            Windows מבקשת עכשיו אישור מנהל. עם הרשאה קבועה הגיבויים הבאים לא יחכו לאישור - גם כשאף אחד לא ליד המחשב.
          </AdminPermissionOffer>
        )}
        {queuedNames.length > 0 && <div className="text-xs text-muted">ממתינים בתור: {queuedNames.join(", ")}</div>}
      </div>
    </section>
  );
}

/** One part per folder: the finished ones full, the current one as far as it got (a moving stripe when unknown). */
function SourcesBar({ index, count, pct }: { index: number; count: number; pct: number | null }) {
  return (
    <div className="flex gap-1" dir="rtl">
      {Array.from({ length: count }, (_, i) => (
        <div key={i} className="flex-1">
          <ProgressBar value={i + 1 < index ? 100 : i + 1 > index ? 0 : pct} />
        </div>
      ))}
    </div>
  );
}
