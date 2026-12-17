import { Eye, Play, CheckCircle2, LayoutGrid } from "lucide-react";
import ComboSelect from "./ComboSelect";

const VIEWS = [
  { value: "plan", label: "计划", Icon: Eye },
  { value: "build", label: "执行", Icon: Play },
  { value: "review", label: "复核", Icon: CheckCircle2 },
  { value: "all", label: "全部", Icon: LayoutGrid },
];

const VIEW_LABEL_PREFIX = "查看";

/** 工具注册表的「查看」选择器，复用通用 ComboSelect，对外 API / testId 不变。 */
export default function ViewSelect({
  value,
  onChange,
  disabledValues = [],
  testId,
}: {
  value: string;
  onChange: (v: string) => void;
  disabledValues?: string[];
  testId?: string;
}) {
  return (
    <ComboSelect
      options={VIEWS}
      value={value}
      onChange={onChange}
      disabledValues={disabledValues}
      testId={testId}
      wrapperClassName="view-select"
      triggerClassName="view-select-trigger"
      labelPrefix={VIEW_LABEL_PREFIX}
      menuClassName="stage-menu view-menu"
      iconClassName={(v) => `view-icon ${v}`}
      menuWidth={132}
      iconSize={12}
      chevronSize={11}
    />
  );
}
