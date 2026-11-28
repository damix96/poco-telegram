import { z } from "zod";

export const ParseModeSchema = z.enum(["HTML", "MarkdownV2"]);
export type ParseMode = z.infer<typeof ParseModeSchema>;

export const MediaRefSchema = z.object({
  type: z.enum(["photo", "video"]),
  source: z.string().min(1, "media.source must be a non-empty path, URL, or file_id"),
});
export type MediaRef = z.infer<typeof MediaRefSchema>;

export const GotoActionSchema = z.object({
  type: z.literal("goto"),
  view: z.string().min(1, "goto.view must be non-empty"),
  toast: z.string().max(200).optional(),
});

export const BackActionSchema = z.object({
  type: z.literal("back"),
  toast: z.string().max(200).optional(),
});

export const PrevActionSchema = z.object({
  type: z.literal("prev"),
  toast: z.string().max(200).optional(),
});

export const NextActionSchema = z.object({
  type: z.literal("next"),
  toast: z.string().max(200).optional(),
});

export const HaActionSchema = z.object({
  type: z.literal("ha"),
  domain: z.string().min(1, "ha.domain must be non-empty"),
  service: z.string().min(1, "ha.service must be non-empty"),
  data: z.record(z.string(), z.unknown()).optional(),
  target: z.record(z.string(), z.unknown()).optional(),
  toast: z.string().max(200).optional(),
  refresh: z.boolean().optional(),
  goto: z.string().min(1).optional(),
});

export const AskActionSchema = z.object({
  type: z.literal("ask"),
  prompt: z.string().min(1, "ask.prompt must be non-empty"),
  once: z.boolean().optional(),
  toast: z.string().max(200).optional(),
});

export const TemplateActionSchema = z.object({
  type: z.literal("template"),
  name: z.string().min(1, "template.name must be non-empty"),
  params: z.record(z.string(), z.unknown()).optional(),
  toast: z.string().max(200).optional(),
});

export const UrlActionSchema = z.object({
  type: z.literal("url"),
  url: z.string().url("url must be a valid URL"),
});

export const ActionSchema = z.discriminatedUnion("type", [
  GotoActionSchema,
  BackActionSchema,
  PrevActionSchema,
  NextActionSchema,
  HaActionSchema,
  AskActionSchema,
  TemplateActionSchema,
  UrlActionSchema,
]);
export type Action = z.infer<typeof ActionSchema>;

export const ButtonSchema = z.object({
  key: z
    .string()
    .min(1, "button.key must be non-empty")
    .max(32, "button.key must be <= 32 chars (Telegram callback_data limit is 64 bytes)")
    .regex(/^[a-zA-Z0-9_-]+$/, "button.key must match /^[a-zA-Z0-9_-]+$/"),
  label: z.string().min(1, "button.label must be non-empty").max(64),
  action: ActionSchema,
});
export type Button = z.infer<typeof ButtonSchema>;

export const ButtonRowSchema = z.array(ButtonSchema).min(1).max(8);
export type ButtonRow = z.infer<typeof ButtonRowSchema>;

export const ViewSchema = z.object({
  kind: z.literal("view"),
  text: z.string().min(1, "view.text must be non-empty").max(4096),
  parseMode: ParseModeSchema.optional(),
  media: MediaRefSchema.optional(),
  buttons: z.array(ButtonRowSchema).default([]),
});
export type View = z.infer<typeof ViewSchema>;

export const CarouselItemSchema = z.object({
  media: MediaRefSchema,
  caption: z.string().max(1024).optional(),
  parseMode: ParseModeSchema.optional(),
  buttons: z.array(ButtonRowSchema).default([]),
});
export type CarouselItem = z.infer<typeof CarouselItemSchema>;

export const CarouselViewSchema = z.object({
  kind: z.literal("carousel"),
  title: z.string().max(256).optional(),
  items: z.array(CarouselItemSchema).min(1, "carousel.items must contain at least 1 item"),
  footerButtons: z.array(ButtonRowSchema).default([]),
  wrap: z.boolean().default(true),
});
export type CarouselView = z.infer<typeof CarouselViewSchema>;

const RawAnyViewSchema = z.preprocess((val) => {
  if (val && typeof val === "object" && !("kind" in val)) {
    const obj = val as Record<string, unknown>;
    return {
      ...obj,
      kind: Array.isArray(obj.items) ? "carousel" : "view",
    };
  }
  return val;
}, z.discriminatedUnion("kind", [ViewSchema, CarouselViewSchema]));

export type AnyView = View | CarouselView;

export const UiSchemaSchema = z
  .object({
    version: z.literal(1).default(1),
    start: z.string().min(1, "schema.start must be non-empty"),
    ttlSeconds: z.number().int().positive().max(30 * 86400).optional(),
    templateName: z.string().min(1).optional(),
    templateParams: z.record(z.string(), z.unknown()).optional(),
    views: z
      .record(z.string().min(1), RawAnyViewSchema)
      .refine((v) => Object.keys(v).length > 0, "schema.views must contain at least one view"),
  })
  .superRefine((schema, ctx) => {
    const viewNames = new Set(Object.keys(schema.views));

    if (!viewNames.has(schema.start)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["start"],
        message: `start view "${schema.start}" does not exist in views (${[...viewNames].join(", ")})`,
      });
    }

    const checkRows = (rows: ButtonRow[], basePath: (string | number)[]) => {
      const seenKeys = new Set<string>();
      rows.forEach((row, rIdx) => {
        row.forEach((btn, bIdx) => {
          const btnPath = [...basePath, rIdx, bIdx];
          if (seenKeys.has(btn.key)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...btnPath, "key"],
              message: `Duplicate button key "${btn.key}" in the same view`,
            });
          }
          seenKeys.add(btn.key);

          if (btn.action.type === "goto" && !viewNames.has(btn.action.view)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...btnPath, "action", "view"],
              message: `goto target view "${btn.action.view}" does not exist in views`,
            });
          }
          if (btn.action.type === "ha" && btn.action.goto && !viewNames.has(btn.action.goto)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [...btnPath, "action", "goto"],
              message: `ha.goto target view "${btn.action.goto}" does not exist in views`,
            });
          }
        });
      });
    };

    for (const [viewName, view] of Object.entries(schema.views)) {
      if (view.kind === "view") {
        checkRows(view.buttons, ["views", viewName, "buttons"]);
      } else {
        const footerKeys = new Set<string>();
        view.footerButtons.forEach((row) => row.forEach((b) => footerKeys.add(b.key)));
        checkRows(view.footerButtons, ["views", viewName, "footerButtons"]);
        view.items.forEach((item, iIdx) => {
          checkRows(item.buttons, ["views", viewName, "items", iIdx, "buttons"]);
          item.buttons.forEach((row, rIdx) => {
            row.forEach((btn, bIdx) => {
              if (footerKeys.has(btn.key)) {
                ctx.addIssue({
                  code: z.ZodIssueCode.custom,
                  path: ["views", viewName, "items", iIdx, "buttons", rIdx, bIdx, "key"],
                  message: `Carousel item button key "${btn.key}" collides with footerButtons key`,
                });
              }
            });
          });
        });
      }
    }
  });

export type UiSchema = z.infer<typeof UiSchemaSchema>;

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "(root)";
      return `- ${path}: ${issue.message}`;
    })
    .join("\n");
}

// --- Fluent Type-Safe Builder (inspired by WizardBuilder.ts) ---

export type OptionalLiteral<T extends string> = T | (string & { a?: unknown });

export type VIEW_ALREADY_EXISTS = "VIEW_ALREADY_EXISTS";

export type TypedAction<TViews extends string> =
  | { type: "goto"; view: OptionalLiteral<TViews>; toast?: string }
  | { type: "back"; toast?: string }
  | { type: "prev"; toast?: string }
  | { type: "next"; toast?: string }
  | {
      type: "ha";
      domain: string;
      service: string;
      data?: Record<string, unknown>;
      target?: Record<string, unknown>;
      toast?: string;
      refresh?: boolean;
      goto?: OptionalLiteral<TViews>;
    }
  | { type: "ask"; prompt: string; once?: boolean; toast?: string }
  | { type: "template"; name: string; params?: Record<string, unknown>; toast?: string }
  | { type: "url"; url: string };

export interface BuilderButton<TViews extends string> {
  key?: string;
  label: string;
  action: TypedAction<TViews>;
}

export interface BuilderViewInput<TViews extends string> {
  text: string;
  parseMode?: ParseMode;
  media?: MediaRef;
  buttons?: BuilderButton<TViews>[][];
}

export interface BuilderCarouselItemInput<TViews extends string> {
  media: MediaRef;
  caption?: string;
  parseMode?: ParseMode;
  buttons?: BuilderButton<TViews>[][];
}

export interface BuilderCarouselInput<TViews extends string> {
  title?: string;
  items: BuilderCarouselItemInput<TViews>[];
  footerButtons?: BuilderButton<TViews>[][];
  wrap?: boolean;
}

function normalizeRows<TViews extends string>(
  rows: BuilderButton<TViews>[][] | undefined,
  prefix: string,
): ButtonRow[] {
  if (!rows || rows.length === 0) return [];
  let autoIdx = 0;
  return rows
    .filter((row) => row.length > 0)
    .map((row) =>
      row.map((btn) => ({
        key: btn.key ?? `${prefix}${autoIdx++}`,
        label: btn.label,
        action: btn.action as Action,
      })),
    );
}

export const act = {
  goto<TViews extends string = string>(
    view: OptionalLiteral<TViews>,
    toast?: string,
  ): TypedAction<TViews> {
    return toast ? { type: "goto", view, toast } : { type: "goto", view };
  },
  back(toast?: string): TypedAction<never> {
    return toast ? { type: "back", toast } : { type: "back" };
  },
  prev(toast?: string): TypedAction<never> {
    return toast ? { type: "prev", toast } : { type: "prev" };
  },
  next(toast?: string): TypedAction<never> {
    return toast ? { type: "next", toast } : { type: "next" };
  },
  ha<TViews extends string = string>(
    domain: string,
    service: string,
    opts?: {
      data?: Record<string, unknown>;
      target?: Record<string, unknown>;
      toast?: string;
      refresh?: boolean;
      goto?: OptionalLiteral<TViews>;
    },
  ): TypedAction<TViews> {
    return {
      type: "ha",
      domain,
      service,
      ...opts,
    };
  },
  ask(prompt: string, opts?: { once?: boolean; toast?: string }): TypedAction<never> {
    return {
      type: "ask",
      prompt,
      ...opts,
    };
  },
  template(
    name: string,
    params?: Record<string, unknown>,
    toast?: string,
  ): TypedAction<never> {
    return {
      type: "template",
      name,
      ...(params ? { params } : {}),
      ...(toast ? { toast } : {}),
    };
  },
  url(url: string): TypedAction<never> {
    return { type: "url", url };
  },
};

export class SchemaBuilder<TViews extends string = never> {
  private _views: Record<string, AnyView> = {};
  private _start?: string;
  private _ttlSeconds?: number;
  private _templateName?: string;
  private _templateParams?: Record<string, unknown>;

  static create(): SchemaBuilder<never> {
    return new SchemaBuilder<never>();
  }

  view<K extends string>(
    name: K extends TViews ? VIEW_ALREADY_EXISTS : K,
    def: BuilderViewInput<NoInfer<TViews | K>>,
  ): SchemaBuilder<TViews | K> {
    const viewName = name as string;
    if (this._views[viewName]) {
      throw new Error(`View "${viewName}" is already registered in SchemaBuilder`);
    }

    this._views[viewName] = {
      kind: "view",
      text: def.text,
      ...(def.parseMode ? { parseMode: def.parseMode } : {}),
      ...(def.media ? { media: def.media } : {}),
      buttons: normalizeRows(def.buttons, "b"),
    };

    if (!this._start) {
      this._start = viewName;
    }

    return this as unknown as SchemaBuilder<TViews | K>;
  }

  carousel<K extends string>(
    name: K extends TViews ? VIEW_ALREADY_EXISTS : K,
    def: BuilderCarouselInput<NoInfer<TViews | K>>,
  ): SchemaBuilder<TViews | K> {
    const viewName = name as string;
    if (this._views[viewName]) {
      throw new Error(`View "${viewName}" is already registered in SchemaBuilder`);
    }

    this._views[viewName] = {
      kind: "carousel",
      ...(def.title ? { title: def.title } : {}),
      items: def.items.map((item, idx) => ({
        media: item.media,
        ...(item.caption !== undefined ? { caption: item.caption } : {}),
        ...(item.parseMode ? { parseMode: item.parseMode } : {}),
        buttons: normalizeRows(item.buttons, `i${idx}_b`),
      })),
      footerButtons: normalizeRows(def.footerButtons, "f"),
      wrap: def.wrap ?? true,
    };

    if (!this._start) {
      this._start = viewName;
    }

    return this as unknown as SchemaBuilder<TViews | K>;
  }

  start(view: TViews): this {
    this._start = view;
    return this;
  }

  ttl(seconds: number): this {
    this._ttlSeconds = seconds;
    return this;
  }

  meta(templateName: string, templateParams?: Record<string, unknown>): this {
    this._templateName = templateName;
    this._templateParams = templateParams;
    return this;
  }

  build(startView?: TViews): UiSchema {
    const start = startView ?? this._start;
    if (!start) {
      throw new Error("SchemaBuilder requires at least one view before calling build()");
    }
    return UiSchemaSchema.parse({
      version: 1,
      start,
      ...(this._ttlSeconds ? { ttlSeconds: this._ttlSeconds } : {}),
      ...(this._templateName ? { templateName: this._templateName } : {}),
      ...(this._templateParams ? { templateParams: this._templateParams } : {}),
      views: this._views,
    });
  }
}
