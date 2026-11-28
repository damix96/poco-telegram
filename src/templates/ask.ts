import { z } from "zod";
import {
  act,
  type BuilderButton,
  ParseModeSchema,
  SchemaBuilder,
  type UiSchema,
} from "../core/schema";

export const AskOptionSchema = z
  .object({
    key: z
      .string()
      .min(1)
      .max(32)
      .regex(/^[a-zA-Z0-9_-]+$/)
      .optional(),
    label: z.string().min(1).max(64),
    prompt: z.string().min(1).optional(),
    once: z.boolean().optional(),
    toast: z.string().max(200).optional(),
    ha: z
      .object({
        domain: z.string().min(1),
        service: z.string().min(1),
        data: z.record(z.string(), z.unknown()).optional(),
        target: z.record(z.string(), z.unknown()).optional(),
      })
      .optional(),
  })
  .refine((opt) => Boolean(opt.prompt || opt.ha), {
    message: "Each ask option must specify either 'prompt' or 'ha'",
  });

export const AskTemplateParamsSchema = z.object({
  question: z.string().min(1).max(4096),
  parseMode: ParseModeSchema.optional(),
  columns: z.number().int().min(1).max(4).default(2),
  options: z.array(AskOptionSchema).min(1),
});

export type AskTemplateParams = z.input<typeof AskTemplateParamsSchema>;

export function buildAskTemplate(rawParams: AskTemplateParams): UiSchema {
  const params = AskTemplateParamsSchema.parse(rawParams);

  const buttons: BuilderButton<"question">[][] = [];
  let row: BuilderButton<"question">[] = [];

  params.options.forEach((opt, idx) => {
    const action = opt.ha
      ? act.ha(opt.ha.domain, opt.ha.service, {
          data: opt.ha.data,
          target: opt.ha.target,
          toast: opt.toast ?? opt.label,
        })
      : act.ask(opt.prompt!, {
          once: opt.once ?? true,
          toast: opt.toast ?? `Выбрано: ${opt.label}`,
        });

    row.push({
      key: opt.key ?? `opt_${idx}`,
      label: opt.label,
      action,
    });

    if (row.length >= params.columns) {
      buttons.push(row);
      row = [];
    }
  });

  if (row.length > 0) {
    buttons.push(row);
  }

  return SchemaBuilder.create()
    .meta("ask", rawParams as unknown as Record<string, unknown>)
    .view("question", {
      text: params.question,
      parseMode: params.parseMode,
      buttons,
    })
    .start("question")
    .build();
}
