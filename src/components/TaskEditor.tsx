import {
  AlertCircle,
  AlertTriangle,
  Archive,
  CalendarRange,
  Clock,
  Copy,
  Filter,
  FolderInput,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Info,
  Layers,
  RefreshCw,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Trash2,
} from "lucide-react";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { api, errorText } from "../api";
import { useUnsaved } from "../lib/unsaved";
import {
  DRIVE_ACTION_LABEL,
  defaultFolderName,
  describeRetention,
  describeSchedule,
  exampleFolderName,
  fmtBytes,
  fmtNumber,
  fmtRemaining,
  joinPath,
  KEEP_MODE_LABEL,
  KIND_LABEL,
  kindFields,
  sanitizeFolderName,
  type TaskKind,
  taskDrives,
  taskKind,
} from "../lib/format";
import {
  type BackupMode,
  type DriveAction,
  type FilterRule,
  type KeepMode,
  keepsOneFull,
  settleRetention,
  type Source,
  type Task,
  type VerifyEstimate,
} from "../types";
import { AdminPermissionOffer, useAdminPermission } from "./adminPermission";
import FilterRulesEditor, { describeFilter } from "./FilterRulesEditor";
import { GENERAL_GROUP, GroupInput } from "./groups";
import ScheduleEditor from "./ScheduleEditor";
import { Section, type SectionInfo, SectionNav, useScrollSpy } from "./sections";
import { AutoGrowInput, Button, cx, EmptyState, Field, IconButton, Modal, NumberInput, SearchBox, Segmented, TextInput, Toggle } from "./ui";

type SectionId = "general" | "sources" | "destination" | "kind" | "retention" | "schedule" | "filters" | "advanced";

export function PathPicker({
  value,
  onChange,
  title,
  placeholder,
}: {
  value: string;
  onChange: (v: string) => void;
  title: string;
  placeholder: string;
}) {
  return (
    <div className="flex items-start gap-2">
      <AutoGrowInput dir="ltr" joiner="" className="text-left" value={value} placeholder={placeholder} onChange={onChange} />
      <Button
        icon={<FolderOpen size={16} />}
        onClick={async () => {
          const p = await api.pickFolder(title, value);
          if (p) onChange(p);
        }}
      >
        עיון
      </Button>
    </div>
  );
}

type Retention = Pick<Task, "keepMode" | "keepCount" | "keepDays">;

const KEEP_HINT: Record<KeepMode, string> = {
  count: "1 = כל גיבוי מלא חדש מוחק את הקודם, יחד עם הגיבויים האינקרמנטליים שאחריו.",
  days: "נשמר כל מה שצריך כדי לשחזר כל רגע בתקופה הזו. רצף (גיבוי מלא והאינקרמנטליים שאחריו) נמחק רק כשגם הגיבוי המלא שאחריו ישן מהתקופה.",
  all: "גיבויים קודמים לא נמחקים אף פעם - רק גיבויים שלא הושלמו ותיקיות אינקרמנטליות ריקות (אם האפשרות פעילה).",
};

/** How long old backups are kept: by count, by days, or forever. */
export type VerifyScope = "all" | "parts" | "time";

/** `api.verifyEstimate` for a saved task (undefined while loading, null when not known yet). */
function useVerifyEstimate(taskId: string) {
  const [estimate, setEstimate] = useState<VerifyEstimate | null | undefined>(undefined);
  useEffect(() => {
    if (!taskId) return setEstimate(null);
    let live = true;
    api
      .verifyEstimate(taskId)
      .then((e) => live && setEstimate(e))
      .catch(() => live && setEstimate(null));
    return () => {
      live = false;
    };
  }, [taskId]);
  return estimate;
}

/** How long the content check takes, from the task's earlier checks or its last copy. */
function VerifyTime({ task: t, scope, estimate }: { task: Task; scope: VerifyScope; estimate: VerifyEstimate | null | undefined }) {
  if (estimate === undefined) return null;
  const sources = t.sources.filter((s) => s.path.trim()).length;
  const text = (() => {
    if (!estimate || estimate.rate <= 0) {
      return t.id
        ? "הזמן שהבדיקה לוקחת יוערך אחרי הגיבוי המלא הבא של המשימה."
        : "הזמן שהבדיקה לוקחת יוערך אחרי הגיבוי המלא הראשון של המשימה.";
    }
    const whole = estimate.bytes / estimate.rate;
    const size = (
      <>
        <bdi dir="ltr">{fmtBytes(estimate.bytes)}</bdi>, {fmtNumber(estimate.files)} קבצים
      </>
    );
    const basis = estimate.measured
      ? "לפי מהירות הבדיקות הקודמות"
      : "הערכה גסה לפי מהירות ההעתקה האחרונה, תדויק אחרי הבדיקה הראשונה";
    if (scope === "all") {
      return (
        <>
          בדיקה של כל הגיבוי ({size}) לוקחת בערך {fmtRemaining(whole)} ({basis}).
        </>
      );
    }
    if (scope === "parts") {
      return (
        <>
          כל גיבוי יתארך בגלל הבדיקה בערך {fmtRemaining(whole / t.verifyParts)}. בדיקה של כל הגיבוי ({size}) לוקחת בערך{" "}
          {fmtRemaining(whole)} ({basis}).
        </>
      );
    }
    const runs = Math.max(1, Math.ceil(whole / (Math.max(1, t.verifyMinutes) * 60)));
    return (
      <>
        {runs === 1 ? "כל הגיבוי ייבדק בכל גיבוי" : `כל הגיבוי ייבדק במהלך בערך ${fmtNumber(runs)} גיבויים`}: בדיקה של כל
        הגיבוי ({size}) לוקחת בערך {fmtRemaining(whole)} ({basis}).
        {sources > 1 && ` הזמן מתחלק בין ${sources} תיקיות המקור.`}
      </>
    );
  })();
  return (
    <div className="flex items-start gap-2 ps-1 text-xs text-muted">
      <Clock size={14} className="mt-0.5 shrink-0" />
      <span>{text}</span>
    </div>
  );
}

/**
 * How much of the backup each content check covers: all of it, a part per quick full backup, or what fits in some
 * minutes. The task editor's row, also used by the quick-backup offer's dialog.
 */
export function VerifyScopeRow({
  scope,
  parts,
  minutes,
  onScope,
  onParts,
  onMinutes,
  partsNote,
}: {
  scope: VerifyScope;
  parts: number;
  minutes: number;
  onScope: (v: VerifyScope) => void;
  onParts: (n: number) => void;
  onMinutes: (n: number) => void;
  /** Shown after the parts line (the dialog explains there what the number stands for). */
  partsNote?: ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2 ps-1 text-[13px]">
      <Segmented<VerifyScope>
        value={scope}
        onChange={onScope}
        options={[
          { value: "all", label: "כל הגיבוי בכל פעם" },
          { value: "parts", label: "חלק מהקבצים בכל פעם" },
          { value: "time", label: "עד זמן מסוים בכל פעם" },
        ]}
      />
      {scope === "time" && (
        <span className="flex flex-wrap items-center gap-2">
          עד
          <NumberInput
            className="w-20"
            min={1}
            max={1440}
            value={minutes}
            onChange={onMinutes}
            aria-label="כמה דקות הבדיקה יכולה להימשך בכל גיבוי"
          />
          דקות בכל גיבוי, והגיבוי הבא ממשיך מאותה נקודה
        </span>
      )}
      {scope === "parts" && (
        <span className="flex flex-wrap items-center gap-2">
          כל הגיבוי נבדק במהלך
          <NumberInput
            className="w-20"
            min={2}
            max={100}
            value={parts}
            onChange={onParts}
            aria-label="במהלך כמה גיבויים מלאים מהירים נבדק כל הגיבוי"
          />
          גיבויים מלאים מהירים (בכל אחד בערך <bdi dir="ltr">{Math.round(100 / parts)}%</bdi> מהקבצים)
          {partsNote}
        </span>
      )}
    </div>
  );
}

/** The content check of a quick full backup: on/off, and on every quick full backup or every N-th. */
function VerifyEditor({
  task: t,
  quickFull,
  set,
}: {
  task: Task;
  quickFull: boolean;
  set: <K extends keyof Task>(k: K, v: Task[K]) => void;
}) {
  // The last number of parts / minutes typed, so switching to another way and back keeps it.
  const lastParts = useRef(t.verifyParts > 1 ? t.verifyParts : 4);
  if (t.verifyParts > 1) lastParts.current = t.verifyParts;
  const lastMinutes = useRef(t.verifyMinutes > 0 ? t.verifyMinutes : 30);
  if (t.verifyMinutes > 0) lastMinutes.current = t.verifyMinutes;
  const scope: VerifyScope = t.verifyMinutes > 0 ? "time" : t.verifyParts > 1 ? "parts" : "all";
  const setScope = (v: VerifyScope) => {
    set("verifyMinutes", v === "time" ? lastMinutes.current : 0);
    set("verifyParts", v === "parts" ? lastParts.current : 1);
  };
  const estimate = useVerifyEstimate(t.id);
  const on = quickFull && t.verifyContent;
  return (
    <div className="flex flex-col gap-2">
      <Toggle
        checked={on}
        onChange={(v) => set("verifyContent", v)}
        disabled={!quickFull}
        label={
          <span className="flex items-center gap-1.5">
            <ShieldCheck size={14} /> בדיקת תקינות הגיבוי
          </span>
        }
        description={
          !quickFull
            ? "זמינה רק עם גיבוי מלא מהיר. גיבוי מלא רגיל מעתיק כל קובץ מחדש בכל פעם."
            : "מוודאת שהקבצים בגיבוי באמת זהים למקור, ומעתיקה מחדש קובץ שנפגם. הסיכון בלעדיה נמוך מאוד, אבל קובץ פגום לא יתוקן לבד."
        }
        help={
          quickFull && (
            <div className="flex flex-col gap-2">
              <p className="font-medium text-fg">למה צריך את זה</p>
              <p>
                גיבוי מלא מהיר לא מעתיק שוב קובץ שהגודל ושעת השינוי שלו זהים למקור. אם העותק בגיבוי נפגם בלי שהגודל והשעה
                השתנו, בזמן ההעתקה או אחר כך כשהוא שמור על הדיסק, שום דבר לא יגרום להעתיק אותו שוב. הוא יישאר פגום, וזה יתגלה
                רק כשתנסו לשחזר אותו.
              </p>
              <p className="font-medium text-fg">מה הסיכון בלי הבדיקה: נמוך מאוד</p>
              <ul className="list-disc ps-5 flex flex-col gap-1">
                <li>
                  הדיסקים וחיבור ה-USB בודקים את הנתונים בעצמם. שגיאה שהם מזהים מופיעה בגיבוי כשגיאה ולא עוברת בשקט, והעתקה
                  שנקטעה באמצע מועתקת מחדש בגיבוי הבא מעצמה.
                </li>
                <li>
                  פגיעה שקטה קורה בעיקר כשחומרה מתחילה להתקלקל: כונן גיבוי ישן, כבל או מארז USB תקולים, או זיכרון פגום במחשב.
                  במקרה כזה בדרך כלל נפגע יותר מקובץ אחד.
                </li>
                <li>
                  קובץ פגום בגיבוי מזיק רק אם צריך לשחזר דווקא אותו. כל עוד הקובץ המקורי במחשב תקין, שום דבר לא אבד.
                </li>
                <li>
                  כדאי להפעיל כשהגיבוי הוא מה שיישאר אם המחשב יתקלקל, ויש בו דברים שאסור לאבד (תמונות, מסמכים), ובמיוחד כשכונן
                  הגיבוי חיצוני או ישן.
                </li>
              </ul>
              <p className="font-medium text-fg">איך היא עובדת</p>
              <ul className="list-disc ps-5 flex flex-col gap-1">
                <li>
                  לפני העדכון, כל קובץ שלא היה מועתק נקרא גם מהמקור וגם מהגיבוי, והתוכן מושווה בית אחרי בית. הגיבוי נקרא
                  ישירות מהדיסק ולא מהזיכרון של Windows.
                </li>
                <li>
                  קובץ שהתוכן שלו שונה, או שאי אפשר לקרוא אותו בגיבוי, מועתק מחדש באותה ריצה. הריצה מסתיימת באזהרה, ובפרטי
                  הריצה מופיעה רשימת הקבצים.
                </li>
                <li>
                  לא נבדקים קבצים שתוכנה אחרת מחזיקה פתוחים, קבצי ענן שנמצאים רק בענן (OneDrive), וקבצים שהשתנו בזמן
                  הבדיקה.
                </li>
                <li>
                  הקבצים נקראים מהמקור ומהגיבוי במקביל. בדיקה של כל הגיבוי לוקחת בערך כמו העתקה מלאה (ובדרך כלל פחות ממחיקה
                  והעתקה מחדש, כי קריאה מהירה מכתיבה ולא שוחקת את הכונן). כדי שאף גיבוי לא יתארך הרבה, אפשר לבדוק בכל פעם רק
                  חלק מהקבצים, כל פעם חלק אחר, כך שכל הגיבוי נבדק במהלך כמה גיבויים. או להגביל את הבדיקה לזמן מסוים בכל
                  גיבוי: כשהזמן נגמר היא נעצרת (הקובץ שבבדיקה נבדק עד הסוף), והגיבוי הבא ממשיך מאותה נקודה. עם כמה תיקיות
                  מקור, הזמן מתחלק ביניהן.
                </li>
                <li>
                  מתחת לבחירה מופיעה הערכה של הזמן: אחרי בדיקה אחת לפי המהירות שלה, ולפני כן לפי מהירות ההעתקה האחרונה של
                  המשימה.
                </li>
              </ul>
            </div>
          )
        }
      />
      {on && (
        <VerifyScopeRow
          scope={scope}
          parts={t.verifyParts}
          minutes={t.verifyMinutes}
          onScope={setScope}
          onParts={(n) => set("verifyParts", n)}
          onMinutes={(n) => set("verifyMinutes", n)}
        />
      )}
      {on && <VerifyTime task={t} scope={scope} estimate={estimate} />}
    </div>
  );
}

export function RetentionEditor({ value, onChange }: { value: Retention; onChange: (v: Retention) => void }) {
  const { keepMode, keepCount, keepDays } = value;
  const set = (patch: Partial<Retention>) => onChange({ keepMode, keepCount, keepDays, ...patch });
  return (
    <div className="flex flex-col gap-3">
      <Segmented<KeepMode>
        className="self-start"
        value={value.keepMode}
        onChange={(keepMode) => set({ keepMode })}
        options={(["count", "days", "all"] as const).map((k) => ({ value: k, label: KEEP_MODE_LABEL[k] }))}
      />
      {value.keepMode === "count" && (
        <Field label="מספר גיבויים מלאים לשמירה" hint={KEEP_HINT.count}>
          <NumberInput className="w-24" min={1} max={100} value={value.keepCount} onChange={(keepCount) => set({ keepCount })} />
        </Field>
      )}
      {value.keepMode === "days" && (
        <Field label="מספר ימים לשמירה" hint={KEEP_HINT.days}>
          <NumberInput className="w-24" min={1} max={3650} value={value.keepDays} onChange={(keepDays) => set({ keepDays })} />
        </Field>
      )}
      {value.keepMode === "all" && (
        <>
          <p className="text-xs text-muted">{KEEP_HINT.all}</p>
          <div className="flex items-start gap-2 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">
            <AlertTriangle size={16} className="mt-0.5 shrink-0" />
            כונן היעד יתמלא עם הזמן. כדי לפנות מקום, מחקו גיבויים ישנים ידנית (ברשימת הגיבויים של המשימה) או עברו לשמירה לפי
            מספר או לפי זמן.
          </div>
        </>
      )}
    </div>
  );
}

export function ModeCard({ kind, selected, onSelect }: { kind: TaskKind; selected: boolean; onSelect: () => void }) {
  const info =
    kind === "combined"
      ? {
          icon: <CalendarRange size={18} />,
          title: "משולב",
          text: "גיבוי מלא לפי תזמון משלו (למשל פעם בשבוע), ובשאר הזמן גיבויים אינקרמנטליים בלבד. כל גיבוי מלא פותח רצף חדש.",
        }
      : kind === "full"
        ? {
            icon: <Copy size={18} />,
            title: "מלא",
            text: "בכל ריצה נוצרת תיקייה חדשה עם התאריך, זהה לגמרי למקור (קבצים שנמחקו במקור לא יופיעו). גיבויים קודמים נמחקים לפי הגדרת השמירה.",
          }
        : {
            icon: <Layers size={18} />,
            title: "אינקרמנטלי",
            text: "בכל ריצה נוצרת תיקייה חדשה עם התאריך, ובה רק קבצים חדשים או ששונו מאז הגיבוי הקודם. אם לא היו שינויים, התיקייה ריקה ותימחק בגיבוי המלא הבא. הגיבוי הראשון תמיד מלא.",
          };
  return (
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      onClick={onSelect}
      className={cx(
        "flex flex-1 flex-col gap-1.5 rounded-xl border p-3 text-start transition-colors",
        selected ? "border-accent bg-accent-soft/60 ring-1 ring-accent" : "border-line hover:bg-hover",
      )}
    >
      <span className={cx("flex items-center gap-2 font-semibold", selected && "text-accent")}>
        {info.icon}
        {info.title}
      </span>
      <span className="text-xs leading-relaxed text-muted">{info.text}</span>
    </button>
  );
}

/** Adds " (2)", " (3)"... until the folder name is unique among the task's sources. */
function uniqueName(name: string, taken: string[]) {
  const lower = taken.map((t) => t.toLowerCase());
  if (!lower.includes(name.toLowerCase())) return name;
  let i = 2;
  while (lower.includes(`${name} (${i})`.toLowerCase())) i++;
  return `${name} (${i})`;
}

function SourcesEditor({
  sources,
  destination,
  mode,
  onChange,
}: {
  sources: Source[];
  destination: string;
  mode: BackupMode;
  onChange: (s: Source[]) => void;
}) {
  const update = (i: number, s: Source) => onChange(sources.map((x, j) => (j === i ? s : x)));
  const others = (i: number) => sources.filter((_, j) => j !== i).map((s) => s.folderName);
  const setPath = (i: number, path: string) => {
    const cur = sources[i];
    // Keep the folder name in sync with the path until the user names it themselves.
    const auto = !cur.folderName || cur.folderName === defaultFolderName(cur.path);
    update(i, { path, folderName: auto ? uniqueName(defaultFolderName(path), others(i)) : cur.folderName });
  };
  const add = async () => {
    const paths = await api.pickFolders("הוספת תיקיות מקור (אפשר לבחור כמה עם Ctrl)");
    const next = [...sources];
    for (const path of paths) {
      if (next.some((s) => s.path.toLowerCase() === path.toLowerCase())) continue;
      next.push({
        path,
        folderName: uniqueName(
          defaultFolderName(path),
          next.map((s) => s.folderName),
        ),
      });
    }
    if (next.length !== sources.length) onChange(next);
  };
  const example = sources.find((s) => s.folderName)?.folderName ?? "Documents";

  return (
    <div className="flex flex-col gap-2">
      {sources.length > 0 && (
        <div className="hidden gap-2 px-1 text-xs font-medium text-muted sm:flex">
          <span className="flex-1">תיקיית מקור</span>
          <span className="w-44">שם תיקיות הגיבוי</span>
          <span className="w-8" />
        </div>
      )}
      {sources.length === 0 && (
        <div className="rounded-lg border border-dashed border-line px-3 py-3 text-[13px] text-muted">
          עדיין לא נבחרו תיקיות. אפשר להוסיף כמה תיקיות מקור - כולן יגובו יחד לאותו יעד.
        </div>
      )}
      {sources.map((src, i) => (
        <div
          key={i}
          className="flex flex-col gap-2 rounded-lg border border-line bg-panel2 p-2 sm:flex-row sm:flex-wrap sm:items-center sm:border-0 sm:bg-transparent sm:p-0"
        >
          <div className="min-w-0 flex-1">
            <PathPicker
              value={src.path}
              onChange={(v) => setPath(i, v)}
              title="בחירת תיקיית מקור"
              placeholder="C:\Users\...\Documents"
            />
          </div>
          <div className="flex items-center gap-2">
            <TextInput
              aria-label="שם תיקיות הגיבוי"
              className="w-44"
              value={src.folderName}
              placeholder={defaultFolderName(src.path) || "שם"}
              onChange={(e) => update(i, { ...src, folderName: e.target.value })}
            />
            <IconButton label="הסרת תיקיית המקור" tone="danger" onClick={() => onChange(sources.filter((_, j) => j !== i))}>
              <Trash2 size={16} />
            </IconButton>
          </div>
          {!!src.previousNames?.length && (
            <p className="text-xs text-muted sm:basis-full">
              גיבויים קיימים בשם הקודם ({src.previousNames.map((n, k) => (
                <span key={n}>
                  {k > 0 && ", "}
                  <bdi>{n}</bdi>
                </span>
              ))}) יקבלו את השם החדש כשכונן היעד יחובר.
            </p>
          )}
        </div>
      ))}
      <div className="flex flex-wrap items-center gap-3">
        <Button size="sm" icon={<FolderPlus size={15} />} onClick={add}>
          הוספת תיקיית מקור
        </Button>
        {sources.length > 1 && <span className="text-xs text-muted">כל התיקיות מגובות יחד, באותו תזמון ועם אותו תאריך.</span>}
      </div>
      <p className="text-xs text-muted">
        לכל תיקיית מקור יש גיבויים משלה ביעד, לדוגמה:{" "}
        <bdi dir="ltr" className="selectable">
          {joinPath(destination || "D:\\Backups", "")}
          <bdi>{exampleFolderName(example, mode)}</bdi>
        </bdi>
      </p>
    </div>
  );
}

export function DriveConnectField({ task, onChange }: { task: Task; onChange: (v: DriveAction) => void }) {
  const drives = taskDrives(task);
  // Not a <Field>: that's a <label>, and clicking its text would press the first button.
  return (
    <div className="flex flex-col gap-1.5">
      <span className="text-[13px] font-medium">כשהכונן מתחבר למחשב</span>
      <Segmented<DriveAction>
        className="self-start"
        value={task.onDriveConnect}
        onChange={onChange}
        options={(["off", "run", "ask"] as const).map((v) => ({ value: v, label: DRIVE_ACTION_LABEL[v] }))}
      />
      <span className="text-xs text-muted">
        למשל כונן חיצוני או דיסק און קי, בנוסף לתזמון. הגיבוי מתחיל כשכל הכוננים של המשימה
        {drives.length > 0 && (
          <>
            {" "}
            (<bdi dir="ltr">{drives.join(" ")}</bdi>)
          </>
        )}{" "}
        זמינים, אחרי שאחד מהם לא היה מחובר.
        {drives.length === 0 && " זמין רק לנתיבים עם אות כונן."}
      </span>
    </div>
  );
}


/** What the editor's search looks at in a section: its text plus what is typed or picked in its fields (not their toggles). */
function searchText(section: HTMLElement | null | undefined) {
  if (!section) return "";
  const values = [...section.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select")]
    .map((el) =>
      el instanceof HTMLSelectElement
        ? (el.selectedOptions[0]?.text ?? "")
        : el instanceof HTMLInputElement && ["checkbox", "radio", "button", "submit"].includes(el.type)
          ? ""
          : el.value,
    )
    .join("\n");
  return `${section.textContent ?? ""}\n${values}`.toLowerCase();
}

export default function TaskEditor({
  task,
  globalFilters,
  groups,
  onClose,
  onSaved,
}: {
  task: Task;
  /** The global rules from Settings (the filter check runs them together with the task's). */
  globalFilters: FilterRule[];
  /** Existing group names, offered as suggestions. */
  groups: string[];
  onClose: () => void;
  onSaved: (t: Task, isNew: boolean) => void;
}) {
  const { status: admin, vssAll } = useAdminPermission();
  const isNew = !task.id;
  const [t, setT] = useState<Task>(task);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  const set = <K extends keyof Task>(k: K, v: Task[K]) => setT((x) => settleRetention({ ...x, [k]: v }));
  const kind = taskKind(t);
  const keepsOne = keepsOneFull(t);
  // A quick full backup copies only the differences into the previous full: nothing to delete first.
  const quickFull = keepsOne && t.reusePrevious;
  const dirty = JSON.stringify(t) !== JSON.stringify(task);
  useUnsaved(dirty ? (isNew ? "משימה חדשה" : `עריכת המשימה "${task.name}"`) : null);
  // Existing backups are found by destination + folder name. A new destination leaves them behind;
  // a new folder name renames them (now, or when the destination drive is connected).
  const destinationChanged = !isNew && t.destination.trim() !== task.destination;
  const namesChanged =
    !isNew &&
    !destinationChanged &&
    task.sources.some((old) => {
      const cur = t.sources.find((s) => s.path === old.path);
      return cur && sanitizeFolderName(cur.folderName || defaultFolderName(cur.path)) !== old.folderName;
    });

  const sourceCount = t.sources.filter((s) => s.path.trim()).length;
  const sections: SectionInfo<SectionId>[] = [
    {
      id: "general",
      title: "כללי",
      description: "שם המשימה, הקבוצה שלה והאם היא פעילה",
      icon: Settings2,
      summary: `${t.enabled ? "פעילה" : "מושבתת"} · ${t.group.trim() || GENERAL_GROUP}`,
      missing: !t.name.trim(),
    },
    {
      id: "sources",
      title: "תיקיות מקור",
      description: "מה מגבים - אפשר כמה תיקיות יחד",
      icon: FolderInput,
      summary: sourceCount === 0 ? "לא נבחרו" : sourceCount === 1 ? "תיקייה אחת" : `${sourceCount} תיקיות`,
      missing: sourceCount === 0 || t.sources.some((s) => !s.path.trim()),
    },
    {
      id: "destination",
      title: "יעד",
      description: "לאן נשמרים הגיבויים",
      icon: HardDrive,
      summary: t.destination.trim() ? t.destination : "לא נבחר",
      ltrSummary: !!t.destination.trim(),
      missing: !t.destination.trim(),
    },
    {
      id: "kind",
      title: "סוג גיבוי",
      description: "מה נכנס לכל גיבוי",
      icon: Layers,
      summary: KIND_LABEL[kind],
    },
    {
      id: "retention",
      title: "שמירה ומחיקה",
      description: "כמה גיבויים נשמרים ומתי ישנים נמחקים",
      icon: Archive,
      summary: describeRetention(t),
    },
    {
      id: "schedule",
      title: "תזמון והפעלה",
      description: "מתי הגיבוי רץ",
      icon: Clock,
      summary: describeSchedule(t.schedule),
    },
    {
      id: "filters",
      title: "סינון קבצים",
      description: "אילו קבצים ותיקיות נכללים בגיבוי",
      icon: Filter,
      summary: t.filters.length === 0 ? "ללא כללים" : t.filters.length === 1 ? "כלל אחד" : `${t.filters.length} כללים`,
    },
    {
      id: "advanced",
      title: "מתקדם",
      description: "אפשרויות נוספות",
      icon: SlidersHorizontal,
    },
  ];
  // Search: sections that don't contain the text are hidden (they stay mounted, so their text can be searched).
  const [query, setQuery] = useState("");
  const els = useRef<Partial<Record<SectionId, HTMLElement | null>>>({});
  const q = query.trim().toLowerCase();
  const visible = sections.filter((s) => !q || searchText(els.current[s.id]).includes(q));
  const spy = useScrollSpy(visible.map((s) => s.id));
  const active = visible.some((s) => s.id === spy.active) ? spy.active : visible[0]?.id;
  const sec = (id: SectionId) => ({
    info: sections.find((s) => s.id === id)!,
    hidden: !visible.some((s) => s.id === id),
    sectionRef: (el: HTMLElement | null) => {
      els.current[id] = el;
      spy.register(id)(el);
    },
  });
  useEffect(() => {
    if (spy.body.current) spy.body.current.scrollTop = 0;
  }, [q, spy.body]);

  const save = async () => {
    setSaving(true);
    setError(null);
    try {
      const [saved] = await api.saveTasks([t]);
      onSaved(saved, isNew);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal
      size="xl"
      dismissable={!dirty}
      bodyRef={spy.body}
      title={isNew ? "משימת גיבוי חדשה" : `עריכת משימה: ${task.name}`}
      onClose={onClose}
      toolbar={
        <SearchBox
          value={query}
          onChange={setQuery}
          placeholder="חיפוש בהגדרות המשימה..."
          aria-label="חיפוש בהגדרות המשימה"
          className="w-full"
          onKeyDown={(e) => {
            // Escape clears the search first; the dialog closes on the next one.
            if (e.key === "Escape" && query) {
              e.stopPropagation();
              setQuery("");
            }
          }}
        />
      }
      footer={
        <>
          {error && (
            <div className="me-auto flex items-center gap-1.5 text-[13px] text-bad">
              <AlertCircle size={16} className="shrink-0" />
              {error}
            </div>
          )}
          <Button onClick={onClose}>ביטול</Button>
          <Button variant="primary" onClick={save} disabled={saving}>
            {isNew ? "יצירת משימה" : "שמירת השינויים"}
          </Button>
        </>
      }
    >
      <div className="md:flex md:items-start md:gap-6">
        <SectionNav label="מקטעי המשימה" sections={visible} active={active ?? "general"} onSelect={spy.jump} />
        <div className="flex min-w-0 flex-1 flex-col gap-5">
          {visible.length === 0 && (
            <EmptyState icon={<Search size={26} />} title="לא נמצא דבר">
              נסו מילה אחרת, או נקו את החיפוש כדי לראות את כל ההגדרות.
            </EmptyState>
          )}
          <Section {...sec("general")}>
            <div className="flex flex-wrap items-end gap-4">
              <Field label="שם המשימה" className="min-w-52 flex-1">
                <TextInput autoFocus value={t.name} placeholder="למשל: מסמכים" onChange={(e) => set("name", e.target.value)} />
              </Field>
              <Field label="קבוצה" className="min-w-44 flex-1">
                <GroupInput value={t.group} groups={groups} onChange={(v) => set("group", v)} />
              </Field>
              <div className="pb-2">
                <Toggle checked={t.enabled} onChange={(v) => set("enabled", v)} label="משימה פעילה" />
              </div>
            </div>
          </Section>

          <Section {...sec("sources")}>
            <SourcesEditor sources={t.sources} destination={t.destination} mode={t.mode} onChange={(v) => set("sources", v)} />
          </Section>

          <Section {...sec("destination")}>
            <Field label="תיקיית יעד" hint="בתוכה נוצרות תיקיות הגיבוי עם התאריך, בנפרד לכל תיקיית מקור">
              <PathPicker
                value={t.destination}
                onChange={(v) => set("destination", v)}
                title="בחירת תיקיית יעד"
                placeholder="D:\Backups"
              />
            </Field>
            {destinationChanged && (
              <div className="flex items-start gap-2 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">
                <AlertCircle size={16} className="mt-0.5 shrink-0" />
                שיניתם את היעד. גיבויים שכבר קיימים ביעד הקודם לא ינוהלו יותר על ידי המשימה (ולא יימחקו אוטומטית).
              </div>
            )}
            {namesChanged && (
              <div className="flex items-start gap-2 rounded-lg bg-accent-soft px-3 py-2 text-[13px] text-accent">
                <Info size={16} className="mt-0.5 shrink-0" />
                שיניתם שם של תיקיות גיבוי. גם הגיבויים שכבר קיימים יקבלו את השם החדש - מיד בשמירה אם כונן היעד מחובר, ואחרת
                כשהוא יתחבר (או לפני הגיבוי הבא). הרצף שלהם נשמר, והגיבוי הבא ימשיך מהם.
              </div>
            )}
          </Section>

          <Section {...sec("kind")}>
            <div className="flex flex-col gap-3 lg:flex-row" role="radiogroup">
              {(["incremental", "combined", "full"] as const).map((k) => (
                <ModeCard
                  key={k}
                  kind={k}
                  selected={kind === k}
                  onSelect={() => setT((x) => ({ ...x, ...kindFields(k, x.fullSchedule ?? task.fullSchedule) }))}
                />
              ))}
            </div>
          </Section>

          <Section {...sec("retention")}>
            <RetentionEditor value={t} onChange={(v) => setT((x) => settleRetention({ ...x, ...v }))} />
            <Toggle
              checked={quickFull}
              onChange={(v) => set("reusePrevious", v)}
              disabled={!keepsOne}
              label={
                <span className="flex items-center gap-1.5">
                  <RefreshCw size={14} /> גיבוי מלא מהיר
                </span>
              }
              description={
                !keepsOne
                  ? "זמין רק כששומרים גיבוי מלא אחד. כששומרים יותר, כל גיבוי מלא מעתיק הכול מחדש."
                  : "הגיבוי הקודם מתעדכן במקום להעתיק הכול מחדש. חוסך זמן ומקום."
              }
              help={
                keepsOne && (
                  <div className="flex flex-col gap-2">
                    <p>
                      הגיבוי המלא הקודם הופך לגיבוי החדש: התיקייה מקבלת את התאריך החדש, ומועתקים אליה רק קבצים חדשים או
                      ששונו.
                    </p>
                    <ul className="list-disc ps-5 flex flex-col gap-1">
                      <li>
                        קובץ נחשב משונה אם הגודל שלו שונה, או אם שעת השינוי שלו שונה (בלי לפתוח את הקבצים ובלי להשוות תוכן).
                      </li>
                      <li>
                        הבדיקה היא לפי תאריך ושעה, לא לפי יום: הפרש של יותר משתי שניות מספיק כדי להעתיק מחדש. ההפרש מוזנח עד שתי
                        שניות בלבד (כך בדיסקים בפורמט FAT / exFAT לא מועתקים קבצים בלי סיבה).
                      </li>
                      <li>
                        כל הבדל נחשב, גם אם הקובץ במקור ישן יותר מזה שבגיבוי (למשל אחרי שחזור גרסה קודמת): הגיבוי מתעדכן להיות
                        זהה למקור.
                      </li>
                      <li>
                        אם גודל ושעת השינוי זהים בדיוק, הקובץ לא יועתק גם אם התוכן שונה. זה קורה רק כשתוכנה משחזרת במכוון את
                        שעת השינוי המקורית, או כשהעותק בגיבוי נפגם (נדיר מאוד). בדיקת התקינות שלמטה תופסת את המקרים האלה.
                      </li>
                      <li>קבצים שנמחקו מהמקור נמחקים גם מהתיקייה.</li>
                      <li>
                        החיסרון: הגיבוי הקודם לא נשמר לצד החדש. בזמן הריצה אין עותק שלם נוסף, ואם הריצה נקטעת התיקייה
                        נשארת באמצע העדכון (אפשר להמשיך אותה).
                      </li>
                    </ul>
                  </div>
                )
              }
            />
            {keepsOne && <VerifyEditor task={t} quickFull={quickFull} set={set} />}
            {t.keepMode !== "all" && (
              <Toggle
                checked={t.deleteBefore && !quickFull}
                onChange={(v) => set("deleteBefore", v)}
                disabled={quickFull}
                label="מחיקת הגיבויים הקודמים לפני תחילת גיבוי מלא"
                description={
                  quickFull
                    ? "לא נדרש בגיבוי מלא מהיר: הגיבוי הקודם מתעדכן במקום, ולא נוצר עותק שני שצריך לפנות לו מקום."
                    : "מפנה מקום בדיסק לפני ההעתקה, כשאין מספיק מקום לשני עותקים. כברירת מחדל הגיבויים הקודמים נמחקים רק אחרי שהגיבוי החדש הצליח."
                }
              />
            )}
            {t.deleteBefore && !quickFull && t.keepMode !== "all" && (
              <div className="flex items-start gap-2 rounded-lg bg-warn-soft px-3 py-2 text-[13px] text-warn">
                <AlertTriangle size={16} className="mt-0.5 shrink-0" />
                שימו לב: אם הגיבוי המלא ייכשל או ייעצר באמצע, לא יישאר גיבוי שלם קודם (אפשר להמשיך אותו מאותה נקודה).
              </div>
            )}
            {kind !== "full" && (
              <Toggle
                checked={t.deleteEmptyIncrementals}
                onChange={(v) => set("deleteEmptyIncrementals", v)}
                label="מחיקת תיקיות אינקרמנטליות ריקות בגיבוי מלא"
                description="תיקייה אינקרמנטלית ריקה נוצרת כשלא היו שינויים. כשכבויה - התיקיות הריקות נשארות כתיעוד לריצות, עד שהרצף שלהן נמחק (לפי הגדרת השמירה)."
              />
            )}
          </Section>

          <Section {...sec("schedule")}>
            {kind === "combined" ? (
              <>
                <div className="flex flex-col gap-2 rounded-xl border border-line p-3">
                  <h4 className="text-sm font-semibold">גיבויים אינקרמנטליים</h4>
                  <ScheduleEditor value={t.schedule} onChange={(s) => set("schedule", s)} />
                </div>
                <div className="flex flex-col gap-2 rounded-xl border border-accent/30 p-3">
                  <h4 className="text-sm font-semibold text-accent">גיבוי מלא</h4>
                  <ScheduleEditor value={t.fullSchedule!} onChange={(s) => set("fullSchedule", s)} allowManual={false} />
                </div>
                <p className="text-xs text-muted">אם שני התזמונים חלים באותו זמן, רץ רק הגיבוי המלא.</p>
              </>
            ) : (
              <ScheduleEditor value={t.schedule} onChange={(s) => set("schedule", s)} />
            )}
            <div className="h-px bg-line" />
            <Toggle
              checked={t.catchUp}
              onChange={(v) => set("catchUp", v)}
              label="השלמת גיבוי שהוחמץ"
              description="אם המחשב היה כבוי או במצב שינה בזמן המתוזמן, הגיבוי ירוץ מיד כשהתוכנה עולה."
            />
            <DriveConnectField task={t} onChange={(v) => set("onDriveConnect", v)} />
          </Section>

          <Section {...sec("filters")}>
            <FilterRulesEditor
              rules={t.filters}
              onChange={(f) => set("filters", f)}
              sources={t.sources.map((s) => s.path)}
              globalRules={t.useGlobalFilters ? globalFilters : []}
            />
            <div className="mt-2 border-t border-line pt-3">
              <Toggle
                checked={t.useGlobalFilters}
                onChange={(v) => set("useGlobalFilters", v)}
                label="גם הכללים הכלליים מההגדרות"
                description={
                  globalFilters.length === 0
                    ? "עדיין לא הוגדרו כללים כלליים (אפשר להגדיר אותם בהגדרות)."
                    : `כללים שמוגדרים פעם אחת בהגדרות ומשותפים לכל המשימות: ${globalFilters.map(describeFilter).join("; ")}`
                }
              />
            </div>
          </Section>

          <Section {...sec("advanced")}>
            <Toggle
              checked={t.copyEmptyDirs}
              onChange={(v) => set("copyEmptyDirs", v)}
              label="העתקת תיקיות ריקות"
              description="כברירת מחדל תיקיות ריקות לא מועתקות לגיבוי."
            />
            <Toggle
              checked={t.vssOpenFiles || vssAll}
              disabled={vssAll}
              onChange={(v) => set("vssOpenFiles", v)}
              label="גיבוי קבצים שפתוחים בתוכנה אחרת (VSS)"
              description={
                vssAll
                  ? "מופעל בכל המשימות לפי ההגדרות (הרשאת מנהל - \"גיבוי קבצים פתוחים דרך VSS בכל המשימות\"). קובץ שתוכנה אחרת מחזיקה פתוח (כמו קובץ הדואר של Outlook) מועתק מתצלום מצב של הכונן (Volume Shadow Copy)."
                  : admin === "on"
                  ? "קובץ שתוכנה אחרת מחזיקה פתוח (כמו קובץ הדואר של Outlook או מסד נתונים) לא נכשל בגיבוי: הוא מועתק מתצלום מצב של הכונן (Volume Shadow Copy). זה דורש הרשאת מנהל, וההרשאה הקבועה שניתנה מאפשרת את זה בלי לשאול."
                  : "קובץ שתוכנה אחרת מחזיקה פתוח (כמו קובץ הדואר של Outlook או מסד נתונים) לא נכשל בגיבוי: הוא מועתק מתצלום מצב של הכונן (Volume Shadow Copy). Windows מבקשת אישור מנהל בכל פעם (אלא אם נותנים הרשאה קבועה). בהרצה מתוזמנת שאף אחד לא מאשר, הקובץ מדולג אחרי 3 דקות והגיבוי ממשיך."
              }
            />
            {(t.vssOpenFiles || vssAll) && (
              <AdminPermissionOffer>
                הרשאה קבועה: Windows מאשרת פעם אחת, ומאז הגיבוי של קבצים פתוחים לא מחכה לאישור - גם בגיבוי מתוזמן כשאף אחד לא ליד המחשב.
              </AdminPermissionOffer>
            )}
          </Section>
        </div>
      </div>
    </Modal>
  );
}
