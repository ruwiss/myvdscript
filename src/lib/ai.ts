import type { AiTask, CliOutput, CliProfile, SavedPrompt, Settings, TaskModels } from "./types";

export type SubAiTask = Exclude<AiTask, "transcript">;

export interface AiTaskDef {
  id: SubAiTask;
  group: "generate" | "analyze" | "assist";
  label: string;
  desc: string;
}

export const AI_TASK_GROUPS: { id: AiTaskDef["group"]; title: string; hint: string }[] = [
  { id: "generate", title: "Metin üretimi ve yeniden işleme", hint: "Altyazı özetleme, anlaşılır metin ve özel istemler." },
  { id: "analyze", title: "Analiz ve düzeltme", hint: "Okunuş belirleme, özel isim renklendirme ve hata düzeltme." },
  { id: "assist", title: "Sohbet ve yardımcı işler", hint: "Soru-cevap, seçim açıklaması ve video bölüm başlıkları." },
];

export const AI_TASK_DEFS: AiTaskDef[] = [
  { id: "clarify", group: "generate", label: "Anlaşılır metin oluşturma", desc: "“Daha anlaşılır hale getir” ve otomatik anlaşılır sekmesi." },
  { id: "customPrompt", group: "generate", label: "Özel istemler ve düzenleme", desc: "Kayıtlı özel istemler ve “AI ile düzenle” işlemleri." },
  { id: "pronunciation", group: "analyze", label: "Okunuş belirleme", desc: "Senaryodaki yabancı kelimelerin Türkçe okunuşlarını çıkarma." },
  { id: "entities", group: "analyze", label: "Özel isim ve terim renklendirme", desc: "Sol panelde özel isim ve yabancı terimleri otomatik algılama." },
  { id: "wordCheck", group: "analyze", label: "Yanlışları düzeltme ve kontrol", desc: "Zamanlı metinde yanlış kelime düzeltme, gereksiz kelimeler ve görsel yerleştirme." },
  { id: "clarityReview", group: "analyze", label: "Senaryo anlaşılırlık incelemesi", desc: "Sağ paneldeki “AI anlaşılırlık” düzenleme önerileri." },
  { id: "chat", group: "assist", label: "Sohbet (Sor) ve açıklama", desc: "Orta paneldeki AI sohbeti ve seçili ifadeyi açıklama." },
  { id: "chapters", group: "assist", label: "Video bölüm başlığı çevirisi", desc: "YouTube video bölüm başlıklarını Türkçeye çevirme." },
];

const VALID_TASKS = new Set<string>(AI_TASK_DEFS.map((t) => t.id));
/** Eski `insightModel` ayarının kapsadığı görevler (geriye dönük uyumluluk). */
const LEGACY_INSIGHT_TASKS = new Set<AiTask>(["chat", "pronunciation", "entities", "chapters"]);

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
export function aiReady(s: Settings, task?: AiTask): boolean {
  if (s.aiProvider === "cli") return !!activeCli(s)?.command.trim();
  return !!(task ? modelForTask(s, task) : s.model);
}

/** Hazır değilse kullanıcıya gösterilecek ileti. */
export function aiNotReadyMsg(s: Settings): string {
  return s.aiProvider === "cli" ? "Önce Ayarlar'dan bir CLI komutu tanımlayın" : "Önce Ayarlar'dan bir model seçin";
}

/** Metin işleme (varsayılan ana) modeli. */
export function mainModel(s: Settings): string {
  const cli = activeCli(s);
  return cli ? cli.model : s.model;
}

/** Belirli bir görev için açıkça tanımlanmış model (yoksa boş dize). */
export function explicitTaskModel(s: Settings, task: SubAiTask): string {
  const cli = activeCli(s);
  const map = cli ? cli.taskModels : s.taskModels;
  const direct = map?.[task]?.trim();
  if (direct) return direct;
  if (map && Object.prototype.hasOwnProperty.call(map, task)) return "";
  if (LEGACY_INSIGHT_TASKS.has(task)) {
    return (cli ? cli.insightModel : s.insightModel)?.trim() || "";
  }
  return "";
}

/** Verilen görev için kullanılacak model: göreve özel model → (eski insightModel) → varsayılan ana model. */
export function modelForTask(s: Settings, task: AiTask): string {
  if (task === "transcript") return mainModel(s);
  return explicitTaskModel(s, task) || mainModel(s);
}

/** Açıklama / sohbet modeli (geriye dönük uyumluluk sarmalayıcısı). */
export function insightModelOf(s: Settings): string {
  return modelForTask(s, "chat");
}

/** Etkin sağlayıcıda varsayılandan farklı ayarlanmış görev sayısı. */
export function customTaskModelCount(s: Settings): number {
  return AI_TASK_DEFS.filter((d) => !!explicitTaskModel(s, d.id)).length;
}

/** Model seçicilerinde gösterilecek liste. */
export function modelChoices(s: Settings, apiModels: string[]): string[] {
  const cli = activeCli(s);
  if (!cli) {
    const extras = Object.values(s.taskModels ?? {}).filter((v): v is string => !!v?.trim());
    return Array.from(new Set([s.model, s.insightModel, ...extras, ...apiModels].filter(Boolean)));
  }
  const extras = Object.values(cli.taskModels ?? {}).filter((v): v is string => !!v?.trim());
  return Array.from(new Set([cli.model, cli.insightModel, ...extras, ...cli.models].filter(Boolean)));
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

function normalizeTaskModels(raw: unknown): TaskModels | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const out: TaskModels = {};
  let hasAny = false;
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (!VALID_TASKS.has(k) || typeof v !== "string") continue;
    const trimmed = v.trim();
    if (trimmed) {
      out[k as SubAiTask] = trimmed;
      hasAny = true;
    }
  }
  return hasAny ? out : undefined;
}

export function normalizeSavedPrompts(raw: unknown): SavedPrompt[] {
  if (!Array.isArray(raw)) return [];
  const out: SavedPrompt[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const o = item as Record<string, unknown>;
    const prompt = String(o.prompt ?? "").trim();
    if (!prompt) continue;
    const name = String(o.name ?? "").trim() || prompt.slice(0, 32);
    const id = typeof o.id === "string" && o.id.trim() ? o.id.trim() : crypto.randomUUID();
    const target = o.target === "raw" ? ("raw" as const) : ("processed" as const);
    const createdAt = typeof o.createdAt === "number" && Number.isFinite(o.createdAt) ? o.createdAt : Date.now();
    out.push({ id, name, prompt, target, createdAt });
  }
  return out;
}

/** Kayıtlı ayarlardaki CLI, görev modelleri ve kayıtlı istem alanlarını onarır. */
export function normalizeCli(s: Settings): Settings {
  const profiles = Array.isArray(s.cliProfiles)
    ? s.cliProfiles
        .filter((p) => p && typeof p.id === "string")
        .map((p) => {
          const tm = normalizeTaskModels(p.taskModels);
          return {
            id: p.id,
            name: String(p.name ?? "CLI"),
            command: String(p.command ?? ""),
            shell: (p.shell as string) === "profile" || (p.shell as string) === "powershell" ? ("profile" as const) : ("system" as const),
            output: CLI_OUTPUTS.some((o) => o.v === p.output) ? p.output : ("text" as const),
            models: Array.isArray(p.models) ? p.models.map(String).filter(Boolean) : [],
            model: String(p.model ?? ""),
            insightModel: String(p.insightModel ?? ""),
            ...(tm ? { taskModels: tm } : {}),
          };
        })
    : [];
  const taskModels = normalizeTaskModels(s.taskModels);
  const savedPrompts = normalizeSavedPrompts(s.savedPrompts);
  return {
    ...s,
    aiProvider: s.aiProvider === "cli" ? "cli" : "api",
    cliProfiles: profiles,
    cliProfileId: String(s.cliProfileId ?? ""),
    taskModels: taskModels ?? {},
    savedPrompts,
  };
}
