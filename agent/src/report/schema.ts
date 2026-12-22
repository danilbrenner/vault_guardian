import { z } from "zod";

export const reportStateSchema = z.strictObject({
  vulnerabilities: z.array(z.string().min(1))
    .refine((ids) => new Set(ids).size === ids.length, "vulnerability ids must be unique"),
});

export const reportResponseSchema = z.strictObject({
  report: z.string().trim().min(1),
  memory: reportStateSchema,
});

export type ReportState = z.infer<typeof reportStateSchema>;
export type ReportResponse = z.infer<typeof reportResponseSchema>;
