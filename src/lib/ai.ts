import type { CliOutput, CliProfile, Settings } from "./types";

/** Hazır CLI tanımı: "tool" PATH'te aranır (yüklü rozeti), boşsa özel komuttur. */
export interface CliPreset {
  key: string;
  tool: string;
  profile: Omit<CliProfile, "id">;
}

/**
 * Hazır komutlar. Hepsi araçları "yalnızca yanıt ver" kipinde çalıştırır: dosya düzenleme ve komut
 * çalıştırma kapalıdır (altyazı gibi dış kaynaklı metinler istemin içine girer).
 */
export const CLI_PRESETS: CliPreset[] = [
  {
    key: "claude",
    tool: "claude",
    profile: {
      name: "Claude Code",
      command:
        'claude -p --output-format stream-json --include-partial-messages --verbose --tools "" --strict-mcp-config --no-session-persistence --system-prompt-file {system_file} [--model {model}]',
      shell: "system",
      output: "claude",
      models: ["sonnet", "opus", "haiku"],
      model: "",
      insightModel: "",
    },
  },
  {
    key: "codex",
    tool: "codex",
    profile: {
      name: "Codex",
      command: "codex exec --skip-git-repo-check --ephemeral -s read-only --json [-m {model}] -",
      shell: "system",
      output: "codex",
      models: [],
      model: "",
      insightModel: "",
    },
  },
  {
    key: "opencode",
    tool: "opencode",
    profile: {
      name: "OpenCode",
      command: "opencode run --format json [-m {model}]",
      shell: "system",
      output: "opencode",
      models: [],
      model: "",
      insightModel: "",
    },
  },
  {
    key: "gemini",
    tool: "gemini",
    profile: {
      name: "Gemini CLI",
      command: 'gemini -p "" -o stream-json --approval-mode plan [-m {model}]',
      shell: "system",
      output: "gemini",
      models: ["gemini-2.5-pro", "gemini-2.5-flash"],
      model: "",
      insightModel: "",
    },
  },
  {
    key: "custom",
    tool: "",
    profile: { name: "Özel komut", command: "", shell: "system", output: "text", models: [], model: "", insightModel: "" },
  },
];

export const CLI_OUTPUTS: { v: CliOutput; label: string; hint: string }[] = [
  { v: "text", label: "Düz metin", hint: "Standart çıktı olduğu gibi yanıt sayılır." },
  { v: "claude", label: "Claude Code (stream-json)", hint: "--output-format stream-json --verbose" },
  { v: "codex", label: "Codex (--json)", hint: "codex exec --json" },
  { v: "opencode", label: "OpenCode (--format json)", hint: "opencode run --format json" },
  { v: "gemini", label: "Gemini CLI (stream-json)", hint: "-o stream-json" },
];

export const IS_WINDOWS = typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

/** Kabuk seçeneklerinin bu işletim sistemindeki adları. */
export const SHELL_LABELS: Record<CliProfile["shell"], string> = IS_WINDOWS
  ? { system: "cmd", profile: "PowerShell" }
  : { system: "sh", profile: "Kullanıcı kabuğu" };

export function newCliProfile(preset: CliPreset): CliProfile {
  return { ...preset.profile, models: [...preset.profile.models], id: crypto.randomUUID() };
}

/** Etkin CLI profili (CLI kipinde değilse ya da profil yoksa null). */
export function activeCli(s: Pick<Settings, "aiProvider" | "cliProfiles" | "cliProfileId">): CliProfile | null {
  if (s.aiProvider !== "cli") return null;
  return s.cliProfiles.find((p) => p.id === s.cliProfileId) ?? s.cliProfiles[0] ?? null;
}

/** Yapay zekâ istek göndermeye hazır mı? (CLI'da model boş olabilir: aracın varsayılanı kullanılır.) */
export function aiReady(s: Settings): boolean {
  if (s.aiProvider === "cli") return !!activeCli(s)?.command.trim();
  return !!s.model;
}

/** Hazır değilse kullanıcıya gösterilecek ileti. */
export function aiNotReadyMsg(s: Settings): string {
  return s.aiProvider === "cli" ? "Önce Ayarlar'dan bir CLI komutu tanımlayın" : "Önce Ayarlar'dan bir model seçin";
}

/** Metin işleme modeli. */
export function mainModel(s: Settings): string {
  const cli = activeCli(s);
  return cli ? cli.model : s.model;
}

/** Açıklama / sohbet / kısa işler için model (boşsa metin işleme modeli). */
export function insightModelOf(s: Settings): string {
  const cli = activeCli(s);
  return cli ? cli.insightModel || cli.model : s.insightModel || s.model;
}

/** Model seçicilerinde gösterilecek liste. */
export function modelChoices(s: Settings, apiModels: string[]): string[] {
  const cli = activeCli(s);
  if (!cli) return apiModels;
  return Array.from(new Set([cli.model, cli.insightModel, ...cli.models].filter(Boolean)));
}

/** Durum çubuğu için kısa özet. */
export function aiSummary(s: Settings): string {
  const cli = activeCli(s);
  if (s.aiProvider === "cli") {
    if (!cli) return "CLI tanımlanmadı";
    return `${cli.name}${cli.model ? ` · ${cli.model}` : ""}`;
  }
  return s.model ? `Model: ${s.model}` : "Model seçilmedi";
}

/** Kayıtlı ayarlardaki CLI alanlarını onarır (eski sürüm ya da elle düzenlenmiş dosya). */
export function normalizeCli(s: Settings): Settings {
  const profiles = Array.isArray(s.cliProfiles)
    ? s.cliProfiles
        .filter((p) => p && typeof p.id === "string")
        .map((p) => ({
          id: p.id,
          name: String(p.name ?? "CLI"),
          command: String(p.command ?? ""),
          shell: (p.shell as string) === "profile" || (p.shell as string) === "powershell" ? ("profile" as const) : ("system" as const),
          output: CLI_OUTPUTS.some((o) => o.v === p.output) ? p.output : ("text" as const),
          models: Array.isArray(p.models) ? p.models.map(String).filter(Boolean) : [],
          model: String(p.model ?? ""),
          insightModel: String(p.insightModel ?? ""),
        }))
    : [];
  return { ...s, aiProvider: s.aiProvider === "cli" ? "cli" : "api", cliProfiles: profiles, cliProfileId: String(s.cliProfileId ?? "") };
}
