import { useEffect, useId, useState } from "react";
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
import { peClient } from "#/host/pe-client";

type Apply = (act: AgentSettingsAct) => Promise<boolean>;

export function MachineAgentSettings({ stale, remote }: { stale: boolean; remote: boolean }) {
  const [snapshot, setSnapshot] = useState<AgentSettingsSnapshot | null>();
  const [error, setError] = useState<string>();
  useEffect(() => {
    if (!remote) return;
    const request = new AbortController();
    void peClient
      .call("agent-settings.get", {}, { signal: request.signal })
      .then(setSnapshot, () => {
        if (!request.signal.aborted) setError("Agent settings could not be read.");
      });
    return () => request.abort();
  }, [remote]);
  if (!remote) return <OutcomeLine kind="refused" label="Agent settings require the host" />;
  if (error) return <OutcomeLine kind="error" label={error} />;
  if (snapshot === null) return <OutcomeLine kind="error" label="Agent settings unavailable" />;
  if (!snapshot) return <OutcomeLine kind="busy" label="Reading agent settings" />;
  return (
    <AgentSettingsForm
      snapshot={snapshot}
      disabled={stale}
      apply={async (body) => setSnapshot(await peClient.call("agent-settings.act", { body }))}
    />
  );
}

export function AgentSettingsForm({
  snapshot,
  apply,
  disabled = false,
}: {
  snapshot: AgentSettingsSnapshot;
  apply: (act: AgentSettingsAct) => Promise<void>;
  disabled?: boolean;
}) {
  const [sectionId, setSectionId] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const defaults = { key: "defaults", id: undefined, label: "Agent defaults" };
  const targets = [
    defaults,
    ...snapshot.instances.map((row) => {
      const label =
        snapshot.spec.drivers.find(({ driver }) => driver === row.driver)?.label ?? row.driver;
      return {
        key: `instance:${row.id}`,
        id: row.id,
        label: row.label === row.id && row.id === row.driver ? label : `${label} · ${row.label}`,
      };
    }),
  ];
  const target = targets.find(({ id }) => id === sectionId) ?? defaults;
  const instance = snapshot.instances.find(({ id }) => id === target.id);
  const fields = instance
    ? (snapshot.spec.drivers.find(({ driver }) => driver === instance.driver)?.fields ?? [])
    : snapshot.spec.general;
  const values = instance?.values ?? snapshot.values;
  const save: Apply = async (act) => {
    setBusy(true);
    setError(undefined);
    try {
      await apply(act);
      return true;
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : "The setting could not be saved.");
      return false;
    } finally {
      setBusy(false);
    }
  };
  const locked = busy || disabled;
  return (
    <section aria-label="Agent settings" className="hairline-t flex min-w-0 flex-col gap-1 pt-2">
      <div className="flex items-center gap-2">
        <ListPopup
          anchor="trigger"
          aria-label="Agent settings sections"
          triggerLabel="Agent settings section"
          trigger={target.label}
          items={targets}
          keyOf={(row) => row.key}
          labelOf={(row) => row.label}
          selected={[target.key]}
          row={(row) => ({ label: row.label })}
          empty="No settings sections"
          searchAbove={7}
          onPick={({ id }) => {
            setSectionId(id);
            setError(undefined);
          }}
          disabled={busy}
        />
        <AddInstance
          drivers={snapshot.spec.drivers}
          locked={locked}
          apply={save}
          onCreate={setSectionId}
        />
      </div>
      {error ? <OutcomeLine kind="error" label={error} /> : null}
      {busy ? <OutcomeLine kind="busy" label="Saving agent settings" /> : null}
      {disabled ? (
        <OutcomeLine kind="advisory" label="Wait for a current machine reading to edit settings." />
      ) : null}
      {fields.filter((field) => !field.hidden).length === 0 ? (
        <OutcomeLine kind="advisory" label="This driver has no editable settings." />
      ) : null}
      {fields.map((field) => {
        const key = field.path.join(".");
        const condition = field.visibleWhen;
        const stored = Object.hasOwn(values, key) ? values[key] : undefined;
        const value = stored === undefined ? field.default : stored;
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
            key={`${target.key}:${key}`}
            field={field}
            value={value}
            disabled={locked}
            save={(value) =>
              save({
                kind: "field",
                path: field.path,
                value,
                ...(instance ? { instanceId: instance.id } : {}),
              })
            }
          />
        );
      })}
    </section>
  );
}

function AddInstance({
  drivers,
  locked,
  apply,
  onCreate,
}: {
  drivers: AgentSettingsSnapshot["spec"]["drivers"];
  locked: boolean;
  apply: Apply;
  onCreate: (id: string) => void;
}) {
  const [driver, setDriver] = useState<(typeof drivers)[number]>();
  const [id, setId] = useState("");
  return (
    <>
      <ListPopup
        anchor="trigger"
        aria-label="Provider drivers"
        triggerLabel="Add provider instance"
        trigger={driver?.label ?? "Add instance"}
        items={drivers}
        keyOf={(row) => row.driver}
        labelOf={(row) => row.label}
        selected={driver ? [driver.driver] : []}
        row={(row) => ({ label: row.label })}
        empty="No provider drivers"
        searchAbove={7}
        disabled={locked}
        onPick={(row) => {
          setDriver(row);
          setId(row.driver);
        }}
      />
      {driver ? (
        <form
          className="flex min-w-0 items-center gap-1"
          onSubmit={async (event) => {
            event.preventDefault();
            if (locked) return;
            if (await apply({ kind: "create-instance", driver: driver.driver, instanceId: id })) {
              onCreate(id);
              setDriver(undefined);
            }
          }}
        >
          <Input
            aria-label="Provider instance ID"
            value={id}
            required
            disabled={locked}
            pattern="[a-zA-Z][a-zA-Z0-9_\\-]{0,63}"
            onChange={(event) => setId(event.target.value)}
          />
          <Button
            label="Create provider instance"
            type="submit"
            refusal={locked ? "Wait for settings to be ready." : undefined}
          >
            Create
          </Button>
          <Button label="Cancel new provider instance" onClick={() => setDriver(undefined)}>
            Cancel
          </Button>
        </form>
      ) : null}
    </>
  );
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
  const label = (
    <TooltipHint content={field.description ?? undefined}>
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
        <TooltipHint content={field.description ?? undefined}>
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
