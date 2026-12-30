const clears = "A Pe.Tools update may clear it while Pe is in beta.";
export const keptSays = {
  work: `Kept on this computer, per model: your paired devices see it, coworkers do not. ${clears} If it must last, or a coworker needs it, write it to a Revit parameter or a file in the project folder, or keep it per element with "record": true and record it.`,
  record: `Kept on this computer, per model, until it is recorded: your paired devices see it, coworkers do not. ${clears} Recording puts it in the project folder, where coworkers see it and updates leave it.`,
  setting:
    "A change waits on this computer until it is saved in Settings, and a Pe.Tools update may clear it until then. Once saved it is a file updates leave alone: a user setting is yours only, a project or firm setting reaches coworkers through the shared drive.",
  parameter: `Staged on this computer, not in the model yet. ${clears} Coworkers see it after it is applied and the model is synchronized.`,
} as const;
