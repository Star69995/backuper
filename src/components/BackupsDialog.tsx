import { AlertTriangle, Folder, FolderOpen, FolderX, Info, RefreshCw, Trash2 } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useMemo, useState } from "react";
import { api, errorText } from "../api";
import { fmtBytes, fmtDateTime, fmtRelative, fmtSeconds, MODE_LABEL, modernFolderPath } from "../lib/format";
import type { BackupFolder, RunRecord, SourceBackups, Task } from "../types";
import { useFeedback } from "./feedback";
import { RunDetails } from "./HistoryView";
import { Badge, Button, EmptyState, IconButton, Modal, PathLink, PathText, Spinner } from "./ui";

export default function BackupsDialog({ task, onClose }: { task: Task; onClose: () => void }) {
  const { toast, confirm } = useFeedback();
  const [list, setList] = useState<SourceBackups[] | null>(null);
  const [sizes, setSizes] = useState<Record<string, number | "loading">>({});
  // The task's runs (newest first), to tell which run wrote each folder.
  const [runs, setRuns] = useState<RunRecord[]>([]);
  const [details, setDetails] = useState<{ run: RunRecord } | { folder: BackupFolder } | null>(null);

  useEffect(() => {
    api
      .history()
      .then((h) => setRuns(h.filter((r) => r.taskId === task.id)))
      .catch(() => {});
  }, [task.id]);

  // The newest run that wrote each folder (a path of an older version's naming counts too).
  const runOf = useMemo(() => {
    const byPath = new Map<string, RunRecord>();
    for (const r of runs) {
      for (const s of r.sources) {
        if (!s.targetFolder) continue;
        const key = modernFolderPath(s.targetFolder).toLowerCase();
        if (!byPath.has(key)) byPath.set(key, r);
      }
    }
    return (b: BackupFolder) => byPath.get(modernFolderPath(b.path).toLowerCase());
  }, [runs]);

  const load = useCallback(() => {
    setList(null);
    api
      .listBackups(task.id)
      .then(setList)
      .catch((e) => {
        setList([]);
        toast({ tone: "bad", title: "טעינת הגיבויים נכשלה", message: errorText(e) });
      });
  }, [task.id, toast]);

  useEffect(load, [load]);

  const calcSize = async (b: BackupFolder) => {
    setSizes((s) => ({ ...s, [b.path]: "loading" }));
    const n = await api.folderSize(b.path);
    setSizes((s) => ({ ...s, [b.path]: n }));
  };

  const remove = async (src: SourceBackups, b: BackupFolder) => {
    const ok = await confirm({
      title: "למחוק את הגיבוי?",
      message: (
        <>
          התיקייה <bdi className="font-semibold">{b.name}</bdi> וכל הקבצים שבה יימחקו לצמיתות מהדיסק.
          {b.kind === "full" && " גיבויים אינקרמנטליים שנוצרו אחריה יישארו, אבל בלי הגיבוי המלא שלהם."}
        </>
      ),
      confirmLabel: "מחיקה לצמיתות",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.deleteBackup(task.id, src.folderName, b.name);
      toast({ tone: "ok", title: "הגיבוי נמחק" });
      load();
    } catch (e) {
      toast({ tone: "bad", title: "המחיקה נכשלה", message: errorText(e) });
    }
  };

  const openPath = (p: string) =>
    api.openPath(p).catch((e) => toast({ tone: "bad", title: "לא ניתן לפתוח את התיקייה", message: errorText(e) }));

  const total = list?.reduce((n, s) => n + s.backups.length, 0) ?? 0;

  return (
    <Modal
      size="lg"
      title={`גיבויים של "${task.name}"`}
      subtitle={<PathText path={task.destination} />}
      onClose={onClose}
      footer={
        <>
          <Button icon={<RefreshCw size={15} />} onClick={load} className="me-auto">
            רענון
          </Button>
          <Button icon={<FolderOpen size={15} />} onClick={() => openPath(task.destination)}>
            פתיחת היעד
          </Button>
          <Button variant="primary" onClick={onClose}>
            סגירה
          </Button>
        </>
      }
    >
      {list === null ? (
        <div className="flex justify-center py-10 text-muted">
          <Spinner />
        </div>
      ) : total === 0 ? (
        <EmptyState icon={<FolderX size={26} />} title="אין עדיין גיבויים">
          הגיבוי הראשון ייווצר בריצה הבאה של המשימה.
        </EmptyState>
      ) : (
        <div className="flex flex-col gap-5">
          {list.map((src) => {
            const latestFull = src.backups.find((b) => b.kind === "full" && !b.partial);
            const known = src.backups.map((b) => {
              const s = sizes[b.path] ?? b.bytes;
              return typeof s === "number" ? s : null;
            });
            const sum = src.backups.length > 0 && known.every((s) => s !== null) ? known.reduce<number>((n, s) => n + (s ?? 0), 0) : null;
            return (
              <section key={src.folderName} className="flex flex-col gap-2">
                <h3 className="flex min-w-0 items-center gap-2 text-sm font-semibold">
                  <Folder size={16} className="shrink-0 text-accent" />
                  <bdi>{src.folderName}</bdi>
                  <span className="min-w-0 truncate text-xs font-normal text-muted">
                    <PathText path={src.source} />
                  </span>
                  {sum !== null && (
                    <span className="ms-auto shrink-0 text-xs font-normal text-muted" title="סך הגיבויים של תיקייה זו בדיסק">
                      סה"כ <bdi dir="ltr">{fmtBytes(sum)}</bdi>
                    </span>
                  )}
                </h3>
                {!!task.sources.find((s) => s.folderName === src.folderName)?.previousNames?.length && (
                  <p className="text-xs text-muted">
                    שם תיקיות הגיבוי שונה. גיבויים בשם הקודם (
                    <bdi>{task.sources.find((s) => s.folderName === src.folderName)?.previousNames?.join(", ")}</bdi>) יקבלו את השם
                    החדש כשכונן היעד יהיה מחובר, ועד אז לא מוצגים כאן.
                  </p>
                )}
                {src.backups.length === 0 ? (
                  <p className="rounded-lg border border-dashed border-line px-3 py-2 text-[13px] text-muted">
                    אין עדיין גיבויים לתיקייה זו
                  </p>
                ) : (
                  <ul className="flex flex-col gap-1.5">
                    {src.backups.map((b) => {
                      const size = sizes[b.path] ?? b.bytes ?? undefined;
                      const run = runOf(b);
                      return (
                        <li key={b.path} className="flex flex-wrap items-center gap-3 rounded-lg border border-line px-3 py-2">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2 text-[13px] font-medium">
                              <bdi className="selectable">{b.name}</bdi>
                              <Badge tone={b.kind === "full" ? "accent" : "neutral"}>{MODE_LABEL[b.kind]}</Badge>
                              {b === latestFull && <Badge tone="ok">מלא אחרון</Badge>}
                              {b.partial && (
                                <Badge tone="warn" icon={<AlertTriangle size={12} />}>
                                  לא הושלם
                                </Badge>
                              )}
                            </div>
                            <div className="mt-0.5 text-xs text-muted">
                              נוצר {fmtDateTime(b.createdAt)} ({fmtRelative(b.createdAt)})
                              {run && (
                                <>
                                  {" "}
                                  - נמשך <bdi>{fmtSeconds((new Date(run.finishedAt).getTime() - new Date(run.startedAt).getTime()) / 1000)}</bdi>
                                </>
                              )}
                            </div>
                            <div className="mt-0.5 flex min-w-0 text-xs text-muted">
                              <PathLink path={b.path} onOpen={openPath} />
                            </div>
                          </div>
                          <div className="text-[13px] text-muted">
                            {size === "loading" ? (
                              <Spinner className="size-3.5" />
                            ) : size !== undefined ? (
                              <bdi dir="ltr">{size === 0 ? "ריק" : fmtBytes(size)}</bdi>
                            ) : (
                              <button type="button" className="text-accent hover:underline" onClick={() => calcSize(b)}>
                                חישוב גודל
                              </button>
                            )}
                          </div>
                          <Button
                            size="sm"
                            icon={<Info size={14} />}
                            title={run ? "פרטי הריצה שיצרה את הגיבוי הזה" : "פרטי הגיבוי (אין רשומת ריצה)"}
                            onClick={() => setDetails(run ? { run } : { folder: b })}
                          >
                            פרטים
                          </Button>
                          <IconButton label="פתיחה בסייר הקבצים" onClick={() => openPath(b.path)}>
                            <FolderOpen size={16} />
                          </IconButton>
                          <IconButton label="מחיקת הגיבוי" tone="danger" onClick={() => remove(src, b)}>
                            <Trash2 size={16} />
                          </IconButton>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            );
          })}
        </div>
      )}
      {details && "run" in details && <RunDetails run={details.run} onClose={() => setDetails(null)} />}
      {details && "folder" in details && (
        <FolderDetails
          folder={details.folder}
          size={sizes[details.folder.path] ?? details.folder.bytes ?? undefined}
          onOpen={openPath}
          onClose={() => setDetails(null)}
        />
      )}
    </Modal>
  );
}

/** A backup no run record is left for (history cleared or trimmed, made by Cobian or an older version): what the folder itself says. */
function FolderDetails({
  folder: b,
  size,
  onOpen,
  onClose,
}: {
  folder: BackupFolder;
  size: number | "loading" | undefined;
  onOpen: (path: string) => void;
  onClose: () => void;
}) {
  const rows: [string, ReactNode][] = [
    ["שם התיקייה", <bdi key="n" className="selectable">{b.name}</bdi>],
    ["סוג", MODE_LABEL[b.kind]],
    ["נוצר", `${fmtDateTime(b.createdAt)} (${fmtRelative(b.createdAt)})`],
    ["גודל", typeof size === "number" ? <bdi dir="ltr">{size === 0 ? "ריק" : fmtBytes(size)}</bdi> : "לא חושב"],
    ["מצב", b.partial ? "לא הושלם (גיבוי שנעצר או נכשל באמצע)" : "הושלם"],
    ["מיקום", <PathLink key="p" path={b.path} onOpen={onOpen} />],
  ];
  return (
    <Modal
      size="md"
      title="פרטי הגיבוי"
      onClose={onClose}
      footer={
        <>
          <Button icon={<FolderOpen size={15} />} onClick={() => onOpen(b.path)} className="me-auto">
            פתיחה בסייר הקבצים
          </Button>
          <Button variant="primary" onClick={onClose}>
            סגירה
          </Button>
        </>
      }
    >
      <dl className="flex flex-col gap-2 text-[13px]">
        {rows.map(([k, v]) => (
          <div key={k} className="flex gap-3">
            <dt className="w-24 shrink-0 text-muted">{k}</dt>
            <dd className="min-w-0 flex-1">{v}</dd>
          </div>
        ))}
      </dl>
      <p className="mt-4 rounded-lg border border-dashed border-line px-3 py-2 text-[13px] text-muted">
        אין עוד רשומת ריצה לגיבוי הזה, ולכן אין לו שגיאות או יומן להציג. זה קורה כשהיומן נוקה או נחתך (נשמרות 2,000 הריצות האחרונות), או כשהגיבוי נוצר
        בגרסה אחרת או בתוכנה אחרת.
      </p>
    </Modal>
  );
}
