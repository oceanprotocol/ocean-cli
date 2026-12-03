import chalk from "chalk";
import type {
  ResolvedTemplateStart,
  TemplateInfo,
} from "../templateHelpers.js";
import {
  templateDetailLines,
  templatePlanLines,
  templateSummaryLines,
  USER_DATA_PLACEHOLDER,
} from "../templateHelpers.js";

/**
 * Human renderers for the Service-on-Demand template commands. Each takes data
 * already resolved by Commands (templates, per-env access, the resolved start)
 * and returns one string, so the same payload can be rendered here (human mode)
 * or emitted as the JSON envelope by `out.result`. None of these print user
 * variable *values* — see the secret note on each.
 */

export interface TemplateCatalogueItem {
  template: TemplateInfo;
  // Environment ids this wallet may use that fit the template; "denied" envs removed.
  compatible: string[];
}

/** `getServiceTemplates` catalogue. Mirrors the per-template loop 1:1. */
export function renderTemplatesCatalogue(
  items: TemplateCatalogueItem[],
  hiddenUnlisted: number,
): string {
  const lines: string[] = [];
  for (const { template, compatible } of items) {
    const [title, ...rest] = templateSummaryLines(template, compatible);
    lines.push(`\n${chalk.bold(title)}`);
    rest.forEach((line, i) => {
      // The compatible-environments line is always last; colour it red when none, by
      // position (not by matching display text, which a template's name could contain).
      const isLast = i === rest.length - 1;
      lines.push(isLast && compatible.length === 0 ? chalk.red(line) : line);
    });
  }
  lines.push(
    `\n${items.length} template(s) shown` +
      (hiddenUnlisted
        ? `, ${hiddenUnlisted} unlisted hidden (--all shows them)`
        : "") +
      ".",
  );
  lines.push(
    "Details: getServiceTemplate <id>   Start: startTemplate <id>   Save: saveTemplate <id>",
  );
  return lines.join("\n");
}

/** `getServiceTemplate` detail block. */
export function renderTemplateDetail(
  template: TemplateInfo,
  envReasons: { envId: string; reason: string | null }[],
  full: boolean,
): string {
  const [title, ...rest] = templateDetailLines(template, envReasons, full);
  const lines = [`\n${chalk.bold(title)}`, ...rest];
  const required = (template.userConfigurableEnvVars ?? [])
    .filter((v) => v.required)
    .map((v) => ` --set ${v.key}=<value>`)
    .join("");
  lines.push(`\nStart it: startTemplate ${template.id}${required}`);
  return lines.join("\n");
}

/**
 * `startTemplate` plan. Variable KEYS only (templatePlanLines never prints
 * values). `dryRun` appends the "nothing started / nothing paid" note.
 */
export function renderTemplatePlan(
  resolved: ResolvedTemplateStart,
  opts: { dryRun?: boolean } = {},
): string {
  const lines = templatePlanLines(resolved);
  if (opts.dryRun) {
    lines.push(chalk.yellow("Dry run: nothing was started and nothing was paid."));
  }
  return lines.join("\n");
}

export interface TemplateSavedInfo {
  templateId: string;
  outPath: string;
  dockerfilePath?: string;
  notes: string[];
  missingRequired: string[];
  optionalVariables: string[];
}

/** `saveTemplate` result summary. */
export function renderTemplateSaved(info: TemplateSavedInfo): string {
  const lines = [chalk.green(`Saved template "${info.templateId}" to ${info.outPath}`)];
  if (info.dockerfilePath) lines.push(`Dockerfile written to ${info.dockerfilePath}`);
  for (const note of info.notes) lines.push(`Note: ${note}`);
  if (info.missingRequired.length) {
    lines.push(
      chalk.yellow(
        `Edit before starting: replace ${USER_DATA_PLACEHOLDER} for ${info.missingRequired.join(", ")}`,
      ),
    );
  }
  if (info.optionalVariables.length) {
    lines.push(
      `Optional variables you can add under "userData": ${info.optionalVariables.join(", ")}`,
    );
  }
  lines.push(
    chalk.yellow(
      "The file may contain secrets (userData). Keep it out of version control.",
    ),
  );
  lines.push(`Start it with: startService --from-json ${info.outPath}`);
  return lines.join("\n");
}
