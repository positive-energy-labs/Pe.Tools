import { z } from "zod";

const DOCUMENT_KEY_MAX = 2048;
export const documentKeyText = z.string().min(1).max(DOCUMENT_KEY_MAX);
