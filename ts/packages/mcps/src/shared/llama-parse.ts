export const LLAMA_CLOUD_KEY_VAR = "LLAMA_CLOUD_API_KEY";

export const LLAMA_TIER = "agentic_plus";

interface LlamaParseWork {
  file: File;
  targetPages?: string;
  expand: string[];
  imagesToSave?: Array<"screenshot" | "embedded" | "layout">;
}
export interface LlamaSend {
  fileName: string;
  pages: string;
}
export type LlamaParseRequest = LlamaParseWork & {
  apiKey: string;
  recordAttempt: (send: LlamaSend) => void;
};

type LlamaCloudClient = InstanceType<(typeof import("@llamaindex/llama-cloud"))["default"]>;
export type LlamaParseResult = Awaited<ReturnType<LlamaCloudClient["parsing"]["parse"]>>;

export async function parseWithLlamaCloud(request: LlamaParseRequest): Promise<LlamaParseResult> {
  try {
    return await upload(request);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(message.replaceAll(request.apiKey, "[key]"));
  }
}

async function upload(request: LlamaParseRequest): Promise<LlamaParseResult> {
  const { default: LlamaCloud } = await import("@llamaindex/llama-cloud");
  const client = new LlamaCloud({ apiKey: request.apiKey });
  request.recordAttempt({ fileName: request.file.name, pages: request.targetPages ?? "all pages" });
  const job = await client.parsing.create(
    {
      tier: LLAMA_TIER,
      version: "latest",
      upload_file: request.file,
      ...(request.targetPages ? { page_ranges: { target_pages: request.targetPages } } : {}),
      ...(request.imagesToSave ? { output_options: { images_to_save: request.imagesToSave } } : {}),
    },
    { maxRetries: 0 },
  );
  const result = await client.parsing.waitForCompletion(
    job.id,
    { expand: request.expand },
    { timeout: 10 * 60 },
  );
  if (result.job.status !== "COMPLETED") {
    throw new Error(result.job.error_message ?? `Parse job ${result.job.status}`);
  }
  return result;
}
