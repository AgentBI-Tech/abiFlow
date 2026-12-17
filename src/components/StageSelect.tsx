import { L } from "../lib/i18n";
import { Eye, Play, CheckCircle2 } from "lucide-react";
import ComboSelect from "./ComboSelect";

const STAGES = [
  { value: "plan", label: "计划阶段", Icon: Eye },
  { value: "build", label: "执行阶段", Icon: Play },
  { value: "review", label: "复核阶段", Icon: CheckCircle2 },
];

const stageOf = (value: string) => STAGES.find((s) => s.value === value) ?? STAGES[1];

/** 运行结果列表用的只读阶段徽标：图标 + 文字，和下拉同一套视觉。 */
export function StageBadge({ value }: { value: string }) {
  const stage = stageOf(value);
  const Icon = stage.Icon;
  return (
    <span className={`stage-badge ${stage.value}`} data-testid="run-stage">
      <Icon size={11} strokeWidth={2} />{L(stage.label)}
    </span>
  );
}

/** 紧凑的运行阶段选择器，复用通用 ComboSelect，对外 API / testId 不变。 */
export default function StageSelect({
  value,
  onChange,
  testId,
}: {
  value: string;
  onChange: (v: string) => void;
  testId?: string;
}) {
  return (
    <ComboSelect
      options={STAGES}
      value={value}
      onChange={onChange}
      testId={testId}
      wrapperClassName="stage-select"
      triggerClassName="stage-select-trigger"
      menuClassName="stage-menu"
      iconClassName={(v) => `stage-icon ${v}`}
      menuWidth={124}
      iconSize={11}
    />
  );
}
