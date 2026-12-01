import { ArrowLeft, ArrowRight, Eye } from "lucide-react";
import { type ReactNode, useMemo, useState } from "react";
import {
  DRIVE_ACTION_LABEL,
  describeRetention,
  describeSchedule,
  KIND_LABEL,
  kindFields,
  type TaskKind,
  taskKind,
} from "../lib/format";
import { useUnsaved } from "../lib/unsaved";
import { type DriveAction, type FilterRule, type Schedule, settleRetention, type Task } from "../types";
import FilterRulesEditor, { describeFilter } from "./FilterRulesEditor";
import { GENERAL_GROUP, GroupInput } from "./groups";
import ScheduleEditor from "./ScheduleEditor";
import { PathPicker, RetentionEditor } from "./TaskEditor";
import { Button, Checkbox, cx, Modal, NumberInput, PathText, Segmented, Toggle } from "./ui";

type Key =
  | "group"
  | "enabled"
  | "mode"
  | "destination"
  | "schedule"
  | "catchUp"
  | "onDriveConnect"
  | "keepMode"
  | "deleteBefore"
  | "deleteEmptyIncrementals"
  | "reusePrevious"
  | "verifyContent"
  | "copyEmptyDirs"
  | "filters"
  | "useGlobalFilters";
type Values = Pick<Task, Key | "fullSchedule" | "keepCount" | "keepDays" | "verifyParts" | "verifyMinutes">;
type Retention = Pick<Task, "keepMode" | "keepCount" | "keepDays">;

/** "mode" covers mode + fullSchedule (full / incremental / combined); "keepMode" covers all retention fields;
 * "verifyContent" covers verifyParts and verifyMinutes too. */
const valueOf = (k: Key, t: Values) =>
  k === "mode"
    ? { mode: t.mode, fullSchedule: t.fullSchedule }
    : k === "keepMode"
      ? { keepMode: t.keepMode, keepCount: t.keepCount, keepDays: t.keepDays }
      : k === "verifyContent"
        ? { verifyContent: t.verifyContent, verifyParts: t.verifyParts, verifyMinutes: t.verifyMinutes }
        : t[k];

function showVerify({ verifyContent, verifyParts, verifyMinutes }: Pick<Task, "verifyContent" | "verifyParts" | "verifyMinutes">) {
  if (!verifyContent) return "לא";
  if (verifyMinutes > 0) return `עד ${verifyMinutes} דקות בכל פעם, ממשיכה מאותה נקודה`;
  return verifyParts > 1 ? `חלק מהקבצים בכל פעם, כל הגיבוי במהלך ${verifyParts} גיבויים` : "כל הגיבוי בכל פעם";
}

function showKind(v: Pick<Task, "mode" | "fullSchedule">) {
  const kind = taskKind(v);
  return kind === "combined" ? `${KIND_LABEL.combined} (מלא: ${describeSchedule(v.fullSchedule!)})` : KIND_LABEL[kind];
}

const yesNo = (v: boolean) => (v ? "כן" : "לא");

const FIELDS: { key: Key; label: string; show: (v: ReturnType<typeof valueOf>) => ReactNode }[] = [
  { key: "group", label: "קבוצה", show: (v) => (v as string).trim() || GENERAL_GROUP },
  { key: "enabled", label: "פעילה", show: (v) => yesNo(v as boolean) },
  { key: "mode", label: "סוג גיבוי", show: (v) => showKind(v as Pick<Task, "mode" | "fullSchedule">) },
  { key: "destination", label: "תיקיית יעד", show: (v) => <PathText path={v as string} /> },
  { key: "schedule", label: "תזמון", show: (v) => describeSchedule(v as Schedule) },
  { key: "catchUp", label: "השלמת גיבוי שהוחמץ", show: (v) => yesNo(v as boolean) },
  { key: "onDriveConnect", label: "בחיבור הכונן", show: (v) => DRIVE_ACTION_LABEL[v as DriveAction] },
  { key: "keepMode", label: "שמירת גיבויים", show: (v) => describeRetention(v as Retention) },
  { key: "deleteBefore", label: "מחיקת גיבויים לפני גיבוי מלא", show: (v) => yesNo(v as boolean) },
  { key: "deleteEmptyIncrementals", label: "מחיקת תיקיות אינקרמנטליות ריקות", show: (v) => yesNo(v as boolean) },
  { key: "reusePrevious", label: "גיבוי מלא מהיר", show: (v) => yesNo(v as boolean) },
  {
    key: "verifyContent",
    label: "בדיקת תקינות הגיבוי",
    show: (v) => showVerify(v as Pick<Task, "verifyContent" | "verifyParts" | "verifyMinutes">),
  },
  { key: "copyEmptyDirs", label: "העתקת תיקיות ריקות", show: (v) => yesNo(v as boolean) },
  {
    key: "filters",
    label: "כללי סינון",
    show: (v) => ((v as FilterRule[]).length === 0 ? "ללא" : (v as FilterRule[]).map(describeFilter).join("; ")),
  },
  { key: "useGlobalFilters", label: "החלת כללי סינון כלליים", show: (v) => yesNo(v as boolean) },
];

const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

export default function BulkEditDialog({
  tasks,
  groups,
  onClose,
  onApply,
}: {
  tasks: Task[];
  /** Existing group names, offered as suggestions. */
  groups: string[];
  onClose: () => void;
  onApply: (next: Task[]) => void;
}) {
  const first = tasks[0];
  const [values, setValues] = useState<Values>({
    group: first.group,
    enabled: first.enabled,
    mode: first.mode,
    fullSchedule: first.fullSchedule,
    destination: first.destination,
    schedule: first.schedule,
    catchUp: first.catchUp,
    onDriveConnect: first.onDriveConnect,
    keepMode: first.keepMode,
    keepCount: first.keepCount,
    keepDays: first.keepDays,
    deleteBefore: first.deleteBefore,
    deleteEmptyIncrementals: first.deleteEmptyIncrementals,
    reusePrevious: first.reusePrevious,
    verifyContent: first.verifyContent,
    verifyParts: first.verifyParts,
    verifyMinutes: first.verifyMinutes,
    copyEmptyDirs: first.copyEmptyDirs,
    filters: [],
    useGlobalFilters: first.useGlobalFilters,
  });
  const [filterMode, setFilterMode] = useState<"add" | "replace">("add");
  const [active, setActive] = useState<Set<Key>>(new Set());
  const [step, setStep] = useState<"edit" | "preview">("edit");
  useUnsaved(active.size > 0 ? `עריכה של ${tasks.length} משימות` : null);

  const set = <K extends Key>(k: K, v: Values[K]) => {
    setValues((x) => ({ ...x, [k]: v }));
    setActive((a) => new Set(a).add(k));
  };
  const toggleActive = (k: Key, on: boolean) =>
    setActive((a) => {
      const n = new Set(a);
      if (on) n.add(k);
      else n.delete(k);
      return n;
    });

  const next = useMemo(
    () =>
      tasks.map((t) => {
        const n = { ...t };
        active.forEach((k) =>
          Object.assign(n, k === "mode" || k === "keepMode" || k === "verifyContent" ? valueOf(k, values) : { [k]: values[k] }),
        );
        if (active.has("filters") && filterMode === "add") {
          const extra = values.filters.filter((f) => !t.filters.some((x) => same(x, f)));
          n.filters = [...t.filters, ...extra];
        }
        // As the save does: no quick full backup with more than one full kept, no delete-before with it.
        return settleRetention(n);
      }),
    [tasks, active, values, filterMode],
  );
  const activeFields = FIELDS.filter((f) => active.has(f.key));
  const changedCount = next.filter((n, i) => !same(n, tasks[i])).length;

  const control = (k: Key): ReactNode => {
    switch (k) {
      case "enabled":
      case "catchUp":
      case "reusePrevious":
      case "copyEmptyDirs":
      case "useGlobalFilters":
      case "deleteBefore":
      case "deleteEmptyIncrementals":
        return <Toggle checked={values[k]} onChange={(v) => set(k, v)} />;
      case "mode":
        return (
          <div className="flex flex-col gap-3">
            <Segmented<TaskKind>
              value={taskKind(values)}
              onChange={(kind) => {
                setValues((x) => ({ ...x, ...kindFields(kind, x.fullSchedule) }));
                setActive((a) => new Set(a).add("mode"));
              }}
              options={(["incremental", "combined", "full"] as const).map((k) => ({ value: k, label: KIND_LABEL[k] }))}
            />
            {values.fullSchedule && values.mode === "incremental" && (
              <div className="flex flex-col gap-2">
                <span className="text-[13px] font-medium">תזמון הגיבוי המלא</span>
                <ScheduleEditor
                  value={values.fullSchedule}
                  onChange={(v) => {
                    setValues((x) => ({ ...x, fullSchedule: v }));
                    setActive((a) => new Set(a).add("mode"));
                  }}
                  allowManual={false}
                />
              </div>
            )}
          </div>
        );
      case "group":
        return <GroupInput className="max-w-80" value={values.group} groups={groups} onChange={(v) => set("group", v)} />;
      case "destination":
        return (
          <PathPicker
            value={values.destination}
            onChange={(v) => set("destination", v)}
            title="תיקיית יעד"
            placeholder="D:\Backups"
          />
        );
      case "schedule":
        return <ScheduleEditor value={values.schedule} onChange={(v) => set("schedule", v)} />;
      case "onDriveConnect":
        return (
          <Segmented<DriveAction>
            value={values.onDriveConnect}
            onChange={(v) => set("onDriveConnect", v)}
            options={(["off", "run", "ask"] as const).map((v) => ({ value: v, label: DRIVE_ACTION_LABEL[v] }))}
          />
        );
      case "verifyContent": {
        const choice = !values.verifyContent
          ? "off"
          : values.verifyMinutes > 0
            ? "time"
            : values.verifyParts > 1
              ? "some"
              : "each";
        return (
          <div className="flex flex-col gap-2">
            <Segmented<"off" | "each" | "some" | "time">
              value={choice}
              onChange={(c) => {
                setValues((x) => ({
                  ...x,
                  verifyContent: c !== "off",
                  verifyParts: c === "each" || c === "time" ? 1 : c === "some" ? Math.max(2, x.verifyParts) : x.verifyParts,
                  verifyMinutes: c === "time" ? x.verifyMinutes || 30 : c === "off" ? x.verifyMinutes : 0,
                }));
                setActive((a) => new Set(a).add("verifyContent"));
              }}
              options={[
                { value: "off", label: "כבויה" },
                { value: "each", label: "כל הגיבוי בכל פעם" },
                { value: "some", label: "חלק מהקבצים בכל פעם" },
                { value: "time", label: "עד זמן מסוים בכל פעם" },
              ]}
            />
            {choice === "some" && (
              <span className="flex items-center gap-2 text-[13px]">
                כל הגיבוי נבדק במהלך
                <NumberInput
                  className="w-20"
                  min={2}
                  max={100}
                  value={values.verifyParts}
                  onChange={(n) => {
                    setValues((x) => ({ ...x, verifyParts: n }));
                    setActive((a) => new Set(a).add("verifyContent"));
                  }}
                  aria-label="במהלך כמה גיבויים מלאים מהירים נבדק כל הגיבוי"
                />
                גיבויים מלאים מהירים
              </span>
            )}
            {choice === "time" && (
              <span className="flex items-center gap-2 text-[13px]">
                עד
                <NumberInput
                  className="w-20"
                  min={1}
                  max={1440}
                  value={values.verifyMinutes}
                  onChange={(n) => {
                    setValues((x) => ({ ...x, verifyMinutes: n }));
                    setActive((a) => new Set(a).add("verifyContent"));
                  }}
                  aria-label="כמה דקות הבדיקה יכולה להימשך בכל גיבוי"
                />
                דקות בכל גיבוי
              </span>
            )}
            <p className="text-xs text-muted">חלה רק על משימות עם גיבוי מלא מהיר.</p>
          </div>
        );
      }
      case "keepMode":
        return (
          <RetentionEditor
            value={values}
            onChange={(v) => {
              setValues((x) => ({ ...x, ...v }));
              setActive((a) => new Set(a).add("keepMode"));
            }}
          />
        );
      case "filters":
        return (
          <div className="flex flex-col gap-3">
            <Segmented
              value={filterMode}
              onChange={(m) => {
                setFilterMode(m);
                setActive((a) => new Set(a).add("filters"));
              }}
              options={[
                { value: "add", label: "הוספה לכללים הקיימים" },
                { value: "replace", label: "החלפת כל הכללים" },
              ]}
            />
            <FilterRulesEditor
              rules={values.filters}
              onChange={(v) => set("filters", v)}
              emptyText={
                filterMode === "replace" ? "ללא כללים - הכללים הקיימים יימחקו." : "הוסיפו כללים שיתווספו לכל המשימות שנבחרו."
              }
            />
          </div>
        );
    }
  };

  return (
    <Modal
      size={step === "preview" ? "xl" : "lg"}
      dismissable={active.size === 0}
      title={`עריכה מרובה - ${tasks.length} משימות`}
      subtitle={
        step === "edit"
          ? "סמנו את השדות שברצונכם לשנות. שדות שלא סומנו יישארו כפי שהם בכל משימה."
          : "בדקו את השינויים לפני ההחלה."
      }
      onClose={onClose}
      footer={
        step === "edit" ? (
          <>
            <Button onClick={onClose}>ביטול</Button>
            <Button variant="primary" icon={<Eye size={16} />} disabled={active.size === 0} onClick={() => setStep("preview")}>
              תצוגה מקדימה
            </Button>
          </>
        ) : (
          <>
            <Button icon={<ArrowRight size={16} />} onClick={() => setStep("edit")} className="me-auto">
              חזרה לעריכה
            </Button>
            <Button onClick={onClose}>ביטול</Button>
            <Button variant="primary" disabled={changedCount === 0} onClick={() => onApply(next)}>
              החלה על {changedCount} משימות
            </Button>
          </>
        )
      }
    >
      {step === "edit" ? (
        <div className="flex flex-col divide-y divide-line">
          {FIELDS.map((f) => {
            const on = active.has(f.key);
            const differing = new Set(tasks.map((t) => JSON.stringify(valueOf(f.key, t)))).size > 1;
            return (
              <div key={f.key} className="flex flex-col gap-3 py-3 sm:flex-row sm:items-start">
                <label className="flex w-52 shrink-0 cursor-pointer items-start gap-2 pt-1.5">
                  <span className="pt-0.5">
                    <Checkbox checked={on} onChange={(v) => toggleActive(f.key, v)} label={`לשנות ${f.label}`} />
                  </span>
                  <span className="flex flex-col">
                    <span className={cx("text-sm font-medium", !on && "text-muted")}>{f.label}</span>
                    {differing && !on && <span className="text-xs text-muted">ערכים שונים במשימות</span>}
                  </span>
                </label>
                <div className={cx("min-w-0 flex-1 transition-opacity", !on && "opacity-45")}>{control(f.key)}</div>
              </div>
            );
          })}
        </div>
      ) : (
        <div className="overflow-x-auto rounded-lg border border-line">
          <table className="w-full text-[13px]">
            <thead>
              <tr className="border-b border-line bg-panel2 text-xs text-muted">
                <th className="px-3 py-2 text-start font-medium">משימה</th>
                {activeFields.map((f) => (
                  <th key={f.key} className="px-3 py-2 text-start font-medium">
                    {f.label}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {tasks.map((t, i) => (
                <tr key={t.id} className="border-b border-line last:border-b-0">
                  <td className="px-3 py-2 font-medium">{t.name}</td>
                  {activeFields.map((f) => {
                    const before = valueOf(f.key, t);
                    const after = valueOf(f.key, next[i]);
                    return (
                      <td key={f.key} className="px-3 py-2">
                        {same(before, after) ? (
                          <span className="text-muted">{f.show(before)} (ללא שינוי)</span>
                        ) : (
                          <span className="flex flex-wrap items-center gap-1.5">
                            <span className="text-muted line-through">{f.show(before)}</span>
                            <ArrowLeft size={13} className="text-muted" />
                            <span className="font-medium text-accent">{f.show(after)}</span>
                          </span>
                        )}
                      </td>
                    );
                  })}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Modal>
  );
}
