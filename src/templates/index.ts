import type { HaClient } from "../core/ha";
import type { UiSchema } from "../core/schema";
import { buildAskTemplate, type AskTemplateParams } from "./ask";
import { buildBatteryTemplate, type BatteryTemplateDeps } from "./battery";
import { buildCarouselTemplate, type CarouselTemplateParams } from "./carousel";
import {
  buildControlsTemplate,
  type ControlsTemplateDeps,
  type ControlsTemplateParams,
} from "./controls";
import {
  buildIntercomTemplate,
  type IntercomTemplateDeps,
  type IntercomTemplateParams,
} from "./intercom";

export type TemplateName = "ask" | "carousel" | "intercom" | "controls" | "battery";

export const AVAILABLE_TEMPLATES: readonly TemplateName[] = [
  "ask",
  "carousel",
  "intercom",
  "controls",
  "battery",
] as const;

export interface TemplateRegistryDeps {
  ha?: HaClient;
  intercom?: Omit<IntercomTemplateDeps, "ha">;
  controls?: Omit<ControlsTemplateDeps, "ha">;
  battery?: BatteryTemplateDeps;
}

export async function resolveTemplate(
  name: string,
  params: Record<string, unknown> = {},
  deps: TemplateRegistryDeps = {},
): Promise<UiSchema> {
  switch (name) {
    case "ask":
      return buildAskTemplate(params as unknown as AskTemplateParams);
    case "carousel":
      return buildCarouselTemplate(params as unknown as CarouselTemplateParams);
    case "intercom":
      return buildIntercomTemplate(params as unknown as IntercomTemplateParams, {
        ha: deps.ha,
        ...deps.intercom,
      });
    case "controls":
      return buildControlsTemplate(params as unknown as ControlsTemplateParams, {
        ha: deps.ha,
        ...deps.controls,
      });
    case "battery":
      return buildBatteryTemplate(params, deps.battery);
    default:
      throw new Error(
        `Unknown template "${name}". Available templates: ${AVAILABLE_TEMPLATES.join(", ")}`,
      );
  }
}

export {
  buildAskTemplate,
  buildBatteryTemplate,
  buildCarouselTemplate,
  buildControlsTemplate,
  buildIntercomTemplate,
};
