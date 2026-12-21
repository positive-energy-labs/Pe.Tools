import { z } from "zod";

/**
 * The most characters a document key holds. The SDK mints keys from a path or a cloud id; a
 * Place stores its document in its own column, and this bounds it.
 */
const DOCUMENT_KEY_MAX = 2048;
export const documentKeyText = z.string().min(1).max(DOCUMENT_KEY_MAX);
