import { L } from "../lib/i18n";
import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ChevronDown, type LucideIcon } from "lucide-react";

export type ComboOption = {
  value: string;
  label: string;
  Icon?: LucideIcon;
  /** false = label 是数据本身（站点名/用户名/运行 id），不再查字典 */
  translate?: boolean;
};

/**
 * 通用下拉：触发器 + portal 菜单。菜单浮到 body，避免被滚动容器裁剪。
 * wrapper/trigger/menu 的 class 可覆盖，便于 StageSelect / ViewSelect 复用既有样式。
 */
export default function ComboSelect({
  options,
  value,
  onChange,
  testId,
  disabled = false,
  disabledValues = [],
  wrapperClassName = "combo-select",
  triggerClassName = "combo-trigger",
  menuClassName = "stage-menu",
  iconClassName,
  labelPrefix,
  menuWidth = 180,
  iconSize = 13,
  chevronSize = 11,
  searchable = false,
  searchPlaceholder,
}: {
  options: ComboOption[];
  value: string;
  onChange: (v: string) => void;
  testId?: string;
  disabled?: boolean;
  disabledValues?: string[];
  wrapperClassName?: string;
  triggerClassName?: string;
  menuClassName?: string;
  iconClassName?: (v: string) => string;
  labelPrefix?: string;
  menuWidth?: number;
  iconSize?: number;
  chevronSize?: number;
  /** 菜单顶部显示搜索框，按 label/value 过滤 */
  searchable?: boolean;
  searchPlaceholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const current = options.find((o) => o.value === value);
  const Icon = current?.Icon;
  const text = current
    ? current.translate === false ? current.label : L(current.label)
    : "";

  const toggle = () => {
    if (disabled) return;
    if (!open && triggerRef.current) {
      const r = triggerRef.current.getBoundingClientRect();
      setPos({ top: r.bottom + 4, left: Math.max(8, Math.min(r.left, window.innerWidth - menuWidth)) });
    }
    setOpen((o) => !o);
    if (open) setQuery("");
  };

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
        return;
      }
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const items = Array.from(menuRef.current?.querySelectorAll<HTMLButtonElement>("button:not(:disabled)") ?? []);
      if (!items.length) return;
      e.preventDefault();
      const i = items.indexOf(document.activeElement as HTMLButtonElement);
      const next = e.key === "ArrowDown"
        ? (i < 0 ? 0 : (i + 1) % items.length)
        : (i <= 0 ? items.length - 1 : i - 1);
      items[next].focus();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  return (
    <div className={wrapperClassName} onClick={(e) => e.stopPropagation()}>
      <button
        ref={triggerRef}
        type="button"
        className={`${triggerClassName}${current ? ` ${current.value}` : ""}`}
        data-testid={testId}
        aria-haspopup="listbox"
        aria-expanded={open}
        disabled={disabled}
        onClick={toggle}
      >
        {labelPrefix && <span className="combo-prefix">{L(labelPrefix)}</span>}
        {Icon && <Icon size={iconSize} strokeWidth={2} className={iconClassName?.(current!.value)} />}
        <span className="combo-label">{text}</span>
        <ChevronDown size={chevronSize} />
      </button>
      {open && pos && createPortal(
        <>
          <div className="stage-menu-away" onClick={() => setOpen(false)} />
          <div
            ref={menuRef}
            className={`${menuClassName} combo-menu`}
            role="listbox"
            style={{ top: pos.top, left: pos.left, minWidth: Math.max(menuWidth, 120) }}
          >
            {searchable && (
              <input
                className="combo-search"
                data-testid={testId ? `${testId}-search` : undefined}
                autoFocus
                value={query}
                placeholder={searchPlaceholder ?? L("搜索…")}
                onChange={(e) => setQuery(e.target.value)}
              />
            )}
            <div className={searchable ? "combo-menu-list" : undefined}>
            {options
              .filter((o) => !query.trim() || (o.translate === false ? o.label : L(o.label))
                .toLowerCase().includes(query.trim().toLowerCase()) || o.value.toLowerCase().includes(query.trim().toLowerCase()))
              .map((o) => {
              const ItemIcon = o.Icon;
              const isDisabled = disabledValues.includes(o.value);
              return (
                <button
                  key={o.value}
                  type="button"
                  role="option"
                  data-combo-option={o.value}
                  data-testid={testId ? `${testId}-option-${o.value}` : undefined}
                  aria-selected={o.value === value}
                  disabled={isDisabled}
                  className={o.value === value ? "on" : ""}
                  onClick={() => { if (!isDisabled) { onChange(o.value); setOpen(false); setQuery(""); } }}
                >
                  {ItemIcon && <ItemIcon size={iconSize} strokeWidth={2} className={iconClassName?.(o.value)} />}
                  {o.translate === false ? o.label : L(o.label)}
                </button>
              );
            })}
            </div>
          </div>
        </>,
        document.body,
      )}
    </div>
  );
}
