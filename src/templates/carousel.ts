import { z } from "zod";
import {
  ActionSchema,
  type BuilderButton,
  MediaRefSchema,
  ParseModeSchema,
  SchemaBuilder,
  type UiSchema,
} from "../core/schema";

const CarouselButtonInputSchema = z.object({
  key: z
    .string()
    .min(1)
    .max(32)
    .regex(/^[a-zA-Z0-9_-]+$/)
    .optional(),
  label: z.string().min(1).max(64),
  action: ActionSchema,
});

export const CarouselTemplateParamsSchema = z.object({
  title: z.string().max(256).optional(),
  wrap: z.boolean().default(true),
  items: z
    .array(
      z.object({
        media: MediaRefSchema,
        caption: z.string().max(1024).optional(),
        parseMode: ParseModeSchema.optional(),
        buttons: z.array(z.array(CarouselButtonInputSchema).min(1).max(8)).default([]),
      }),
    )
    .min(1),
  footerButtons: z.array(z.array(CarouselButtonInputSchema).min(1).max(8)).default([]),
});

export type CarouselTemplateParams = z.input<typeof CarouselTemplateParamsSchema>;

export function buildCarouselTemplate(rawParams: CarouselTemplateParams): UiSchema {
  const params = CarouselTemplateParamsSchema.parse(rawParams);

  return SchemaBuilder.create()
    .meta("carousel", rawParams as unknown as Record<string, unknown>)
    .carousel("gallery", {
      title: params.title,
      wrap: params.wrap,
      items: params.items.map((item) => ({
        media: item.media,
        caption: item.caption,
        parseMode: item.parseMode,
        buttons: item.buttons as BuilderButton<"gallery">[][],
      })),
      footerButtons: params.footerButtons as BuilderButton<"gallery">[][],
    })
    .start("gallery")
    .build();
}
