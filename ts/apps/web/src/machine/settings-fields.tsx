import { useId, useState } from "react";
import type {
  AgentSettingsAct,
  AgentSettingsField,
  AgentSettingsSnapshot,
  AgentSettingsValue,
} from "@pe/agent-contracts/agent-settings";
import { Button } from "@pe/kit/lang/button";
import { Input, Label, Textarea } from "@pe/kit/lang/input";
import { ListPopup } from "@pe/kit/lang/list-popup";
import { OutcomeLine } from "@pe/kit/lang/outcome";
import { TooltipHint } from "@pe/kit/lang/tooltip";

export type ApplySetting = (act: AgentSettingsAct) => Promise<boolean>;
export function AgentSettingsForm({
  snapshot,
  apply,
  disabled = false,
}: {
  snapshot: AgentSettingsSnapshot;
  apply: (act: AgentSettingsAct) => Promise<void>;
  disabled?: boolean;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <section aria-label="Agent defaults">
      {error ? <OutcomeLine kind="error" label={error} /> : null}
      <SettingsFields
        fields={snapshot.spec.general}
        values={snapshot.values}
        disabled={disabled || busy}
        save={async (act) => {
          setBusy(true);
          setError(undefined);
          try {
            await apply(act);
            return true;
          } catch (cause) {
            setError(cause instanceof Error ? cause.message : "The setting could not be saved.");
            return false;
          } finally {
            setBusy(false);
          }
        }}
      />
    </section>
  );
}

function SettingsFields({
  fields,
  values,
  disabled,
  instanceId,
  save,
}: {
  fields: readonly AgentSettingsField[];
  values: AgentSettingsSnapshot["values"];
  disabled: boolean;
  instanceId?: NonNullable<Extract<AgentSettingsAct, { kind: "field" }>["instanceId"]>;
  save: ApplySetting;
}) {
  return fields.map((field) => {
    const key = field.path.join(".");
    const condition = field.visibleWhen;
    const value = Object.hasOwn(values, key) ? values[key] : field.default;
    const configured = field.secret ? value === true : value !== null && value !== "";
    if (
      field.hidden ||
      (condition &&
        !configured &&
        !condition.values.includes(
          String(
            values[condition.field] ??
              fields.find((choice) => choice.path.join(".") === condition.field)?.default,
          ),
        ))
    )
      return null;
    return (
      <SettingsField
        key={key}
        field={field}
        value={value}
        disabled={disabled}
        save={(value) =>
          save({ kind: "field", path: field.path, value, ...(instanceId ? { instanceId } : {}) })
        }
      />
    );
  });
}
function SettingsField({
  field,
  value,
  disabled,
  save,
}: {
  field: AgentSettingsField;
  value: AgentSettingsValue;
  disabled: boolean;
  save: (value: AgentSettingsValue) => Promise<boolean>;
}) {
  const id = useId();
  const description = field.description ?? undefined;
  const label = (
    <TooltipHint content={description}>
      <Label htmlFor={id}>{field.title}</Label>
    </TooltipHint>
  );
  if (field.type === "boolean")
    return (
      <div className="hairline-b flex items-center gap-2 py-1">
        <Input
          id={id}
          type="checkbox"
          checked={value === true}
          disabled={disabled}
          onChange={(event) => void save(event.target.checked)}
        />
        {label}
      </div>
    );
  if (field.type === "choice") {
    const chosen = field.choices.find((choice) => choice.value === value);
    return (
      <div className="hairline-b flex items-center justify-between gap-2 py-1">
        <TooltipHint content={description}>
          <span>{field.title}</span>
        </TooltipHint>
        <ListPopup
          anchor="trigger"
          aria-label={field.title}
          triggerLabel={field.title}
          trigger={chosen?.label ?? "Default"}
          items={field.choices}
          keyOf={(choice) => JSON.stringify(choice.value)}
          labelOf={(choice) => choice.label}
          selected={chosen ? [JSON.stringify(chosen.value)] : []}
          row={(choice) => ({ label: choice.label })}
          empty="No choices"
          disabled={disabled}
          onPick={(choice) => void save(choice.value)}
        />
      </div>
    );
  }
  return (
    <TextSetting key={JSON.stringify(value)} {...{ field, value, disabled, save, id, label }} />
  );
}

function TextSetting({
  field,
  value,
  disabled,
  save,
  id,
  label,
}: {
  field: AgentSettingsField;
  value: AgentSettingsValue;
  disabled: boolean;
  save: (value: AgentSettingsValue) => Promise<boolean>;
  id: string;
  label: React.ReactNode;
}) {
  const initial = field.secret
    ? ""
    : field.type === "json"
      ? JSON.stringify(value)
      : String(value ?? "");
  const [draft, setDraft] = useState(initial);
  const [invalid, setInvalid] = useState(false);
  const props = {
    id,
    name: field.path.join("."),
    value: draft,
    disabled,
    placeholder:
      field.secret && value === true
        ? "Configured"
        : (field.placeholder ?? (field.nullable ? "Off" : undefined)),
    onChange: (event: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
      setDraft(event.target.value);
      setInvalid(false);
    },
  };
  return (
    <form
      className="hairline-b flex min-w-0 flex-col gap-1 py-1"
      onSubmit={async (event) => {
        event.preventDefault();
        if (disabled || draft === initial) return;
        let next: AgentSettingsValue = draft;
        try {
          if (field.type === "json") next = JSON.parse(draft);
          if (field.type === "number") {
            next = draft.trim() ? Number(draft) : null;
            if (next === null ? !field.nullable : !Number.isFinite(next)) throw new Error();
          }
        } catch {
          setInvalid(true);
          return;
        }
        if ((await save(next)) && field.secret) setDraft("");
      }}
    >
      {label}
      <div className="flex min-w-0 items-start gap-1">
        <div className="min-w-0 flex-1">
          {field.multiline || field.type === "json" ? (
            <Textarea {...props} size="compact" face="mono" />
          ) : (
            <Input
              {...props}
              type={field.secret ? "password" : field.type === "number" ? "number" : "text"}
              min={field.minimum}
              max={field.maximum}
              step={field.type === "number" && field.nullable ? "any" : undefined}
              autoComplete={field.secret ? "new-password" : undefined}
            />
          )}
        </div>
        <Button
          label={`Save ${field.title}`}
          type="submit"
          refusal={
            disabled
              ? "Wait for settings to be ready."
              : draft === initial
                ? "Change the value to save it."
                : undefined
          }
        >
          Save
        </Button>
        {field.secret && value === true ? (
          <Button
            label={`Clear ${field.title}`}
            refusal={disabled ? "Wait for settings to be ready." : undefined}
            onClick={async () => {
              if (await save("")) setDraft("");
            }}
          >
            Clear
          </Button>
        ) : null}
      </div>
      {invalid ? <OutcomeLine kind="error" label={`Enter a valid ${field.type} value.`} /> : null}
    </form>
  );
}
