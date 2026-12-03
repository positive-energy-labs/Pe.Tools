// The draft's attachments, headless: admit by size and count, then stage through the composer.
// Wire `fileInputProps` to a hidden input, `dropProps` to the drop box, `pasteHandler` to the field.
import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type DragEvent as ReactDragEvent,
} from "react";

// ponytail: our own ceiling, 5 MB a file and 10 a message; the model provider's limit is the real
// authority. Raise these when a provider accepts more and users hit them.
const ATTACHMENT_LIMITS = { fileBytes: 5 * 1024 * 1024, files: 10 };

/** The one attachment rule: which files fit beside `held` ones, and one line naming the rest. */
function admitFiles(files: File[], held: number): { admitted: File[]; refusal?: string } {
  const admitted: File[] = [];
  const tooBig: string[] = [];
  const tooMany: string[] = [];
  for (const file of files) {
    if (file.size > ATTACHMENT_LIMITS.fileBytes) tooBig.push(file.name);
    else if (held + admitted.length >= ATTACHMENT_LIMITS.files) tooMany.push(file.name);
    else admitted.push(file);
  }
  const reasons = [
    tooBig.length
      ? `${tooBig.join(", ")} (over the ${ATTACHMENT_LIMITS.fileBytes / 1024 / 1024} MB limit per file)`
      : "",
    tooMany.length
      ? `${tooMany.join(", ")} (${ATTACHMENT_LIMITS.files} files per message at most)`
      : "",
  ].filter(Boolean);
  return { admitted, refusal: reasons.length ? `Not added: ${reasons.join("; ")}` : undefined };
}

const carriesFiles = (event: ReactDragEvent) =>
  Array.from(event.dataTransfer?.types ?? []).includes("Files");

export function useFileIntake(held: number, accept: (files: File[]) => Promise<void> | void) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [refusal, setRefusal] = useState<string>();

  const add = async (list: ArrayLike<File>) => {
    const { admitted, refusal } = admitFiles(Array.from(list), held);
    setRefusal(refusal);
    if (admitted.length) await accept(admitted);
  };

  // A file dropped anywhere else must not navigate the tab to it.
  useEffect(() => {
    const guard = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) event.preventDefault();
    };
    window.addEventListener("dragover", guard);
    window.addEventListener("drop", guard);
    return () => {
      window.removeEventListener("dragover", guard);
      window.removeEventListener("drop", guard);
    };
  }, []);

  const onDragOver = (event: ReactDragEvent) => {
    if (!carriesFiles(event)) return;
    event.preventDefault();
    setDragging(true);
  };

  return {
    add,
    refusal,
    dragging,
    /** Opens the file picker behind `fileInputProps`. */
    browse: () => input.current?.click(),
    fileInputProps: {
      ref: input,
      type: "file" as const,
      multiple: true,
      hidden: true,
      onChange: (event: { currentTarget: HTMLInputElement }) => {
        const target = event.currentTarget;
        if (!target.files?.length) return;
        void add(target.files).then(() => {
          target.value = "";
        });
      },
    },
    dropProps: {
      onDragEnter: onDragOver,
      onDragOver,
      onDragLeave: (event: ReactDragEvent) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false);
      },
      onDrop: (event: ReactDragEvent) => {
        if (!carriesFiles(event)) return;
        event.preventDefault();
        setDragging(false);
        void add(event.dataTransfer.files);
      },
    },
    pasteHandler: (event: ClipboardEvent) => {
      const files = event.clipboardData.files;
      if (files.length === 0) return;
      event.preventDefault();
      void add(files);
    },
  };
}
