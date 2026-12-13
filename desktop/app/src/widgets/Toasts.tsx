// Toast stack — rendered once by App, fed by shared/toast.ts.
import { ICONS, Icon } from "../shared/icons";
import { toast, useToasts, type ToastKind } from "../shared/toast";

const BAR: Record<ToastKind, string> = {
  success: "bg-green",
  info: "bg-amber",
  error: "bg-red",
};

export function Toasts() {
  const toasts = useToasts();
  if (toasts.length === 0) return null;
  return (
    <div className="pointer-events-none fixed bottom-10 right-4 z-[90] flex w-[360px] max-w-[calc(100vw-32px)] flex-col gap-2">
      {toasts.map((t) => (
        <div
          key={t.id}
          role={t.kind === "error" ? "alert" : "status"}
          className="pointer-events-auto flex items-stretch gap-3 overflow-hidden rounded-[9px] border border-line2 bg-panel2 pr-2 shadow-2xl"
        >
          <span className={`w-[3px] flex-none ${BAR[t.kind]}`} />
          <span className="min-w-0 flex-1 py-2.5 text-[12px] leading-relaxed text-ink">{t.msg}</span>
          {t.actionLabel && t.onAction && (
            <button
              className="flex-none self-center rounded-[6px] px-2 py-1 text-[12px] font-semibold text-amber2 hover:bg-panel3"
              onClick={() => {
                t.onAction?.();
                toast.dismiss(t.id);
              }}
            >
              {t.actionLabel}
            </button>
          )}
          <button
            className="flex-none self-center rounded-[6px] p-1 text-faint hover:bg-panel3 hover:text-ink"
            onClick={() => toast.dismiss(t.id)}
            title="Dismiss"
          >
            <Icon d={ICONS.x} size={12} />
          </button>
        </div>
      ))}
    </div>
  );
}
