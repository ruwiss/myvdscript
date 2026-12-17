import { describe, expect, it } from "vitest";
import {
  activeCli,
  aiReady,
  aiSummary,
  CLI_PRESETS,
  customTaskModelCount,
  explicitTaskModel,
  insightModelOf,
  mainModel,
  modelChoices,
  modelForTask,
  newCliProfile,
  normalizeCli,
} from "./ai";
import { DEFAULT_SETTINGS } from "./settingsDefaults";
import type { CliProfile, Settings } from "./types";

const preset = (key: string) => CLI_PRESETS.find((p) => p.key === key)!;
const cliSettings = (profiles: CliProfile[], id = profiles[0]?.id ?? ""): Settings => ({
  ...DEFAULT_SETTINGS,
  aiProvider: "cli",
  cliProfiles: profiles,
  cliProfileId: id,
});

describe("yapay zekâ erişim yöntemi", () => {
  it("API kipinde model gerekir, CLI profili yok sayılır", () => {
    const s: Settings = { ...DEFAULT_SETTINGS, model: "", cliProfiles: [newCliProfile(preset("codex"))] };
    expect(activeCli(s)).toBeNull();
    expect(aiReady(s)).toBe(false);
    expect(aiReady({ ...s, model: "gpt-x" })).toBe(true);
    expect(mainModel({ ...s, model: "gpt-x" })).toBe("gpt-x");
    expect(insightModelOf({ ...s, model: "gpt-x", insightModel: "mini" })).toBe("mini");
  });

  it("CLI kipinde model boş olabilir (aracın varsayılanı)", () => {
    const p = newCliProfile(preset("claude"));
    const s = cliSettings([p]);
    expect(aiReady(s)).toBe(true);
    expect(mainModel(s)).toBe("");
    expect(aiSummary(s)).toBe("Claude Code");
  });

  it("komut boşsa hazır değildir", () => {
    expect(aiReady(cliSettings([newCliProfile(preset("custom"))]))).toBe(false);
    expect(aiReady(cliSettings([]))).toBe(false);
  });

  it("seçili profil yoksa ilki kullanılır; modeller profilden gelir", () => {
    const a = { ...newCliProfile(preset("codex")), model: "gpt-5", insightModel: "mini", models: ["gpt-5", "o4"] };
    const b = newCliProfile(preset("opencode"));
    const s = cliSettings([a, b], "silinmis");
    expect(activeCli(s)?.id).toBe(a.id);
    expect(mainModel(s)).toBe("gpt-5");
    expect(insightModelOf(s)).toBe("mini");
    expect(modelChoices(s, ["api-model"])).toEqual(["gpt-5", "mini", "o4"]);
    expect(activeCli(cliSettings([a, b], b.id))?.id).toBe(b.id);
  });

  it("kayıtlı ayarları onarır ve eski kabuk adlarını çevirir", () => {
    const raw = {
      ...DEFAULT_SETTINGS,
      aiProvider: "bilinmeyen",
      cliProfiles: [{ id: "x", name: "Eski", command: "lg cx", shell: "powershell", output: "yok", models: "a" }, null],
    } as unknown as Settings;
    const s = normalizeCli(raw);
    expect(s.aiProvider).toBe("api");
    expect(s.cliProfiles).toEqual([{ id: "x", name: "Eski", command: "lg cx", shell: "profile", output: "text", models: [], model: "", insightModel: "" }]);
    expect(normalizeCli({ ...DEFAULT_SETTINGS, cliProfiles: undefined } as unknown as Settings).cliProfiles).toEqual([]);
  });

  it("hazır komutlar yalnızca yanıt verme kipinde çalışır", () => {
    expect(preset("claude").profile.command).toContain('--tools ""');
    expect(preset("codex").profile.command).toContain("-s read-only");
    expect(preset("gemini").profile.command).toContain("--approval-mode plan");
    for (const p of CLI_PRESETS.filter((x) => x.tool)) expect(p.profile.command).toMatch(/\[[^\]]*\{model\}[^\]]*\]/);
  });

  it("göreve özel model seçimini API ve CLI kiplerinde ayrı ayrı çözümler", () => {
    const s: Settings = {
      ...DEFAULT_SETTINGS,
      model: "gpt-4.1",
      taskModels: {
        pronunciation: "gpt-4o-mini",
        wordCheck: "claude-haiku",
        clarify: "gpt-4.1-mini",
      },
    };
    expect(modelForTask(s, "transcript")).toBe("gpt-4.1");
    expect(modelForTask(s, "pronunciation")).toBe("gpt-4o-mini");
    expect(modelForTask(s, "wordCheck")).toBe("claude-haiku");
    expect(modelForTask(s, "clarify")).toBe("gpt-4.1-mini");
    expect(modelForTask(s, "chat")).toBe("gpt-4.1");
    expect(explicitTaskModel(s, "pronunciation")).toBe("gpt-4o-mini");
    expect(explicitTaskModel(s, "chat")).toBe("");
    expect(customTaskModelCount(s)).toBe(3);

    // Eski insightModel geriye dönük olarak chat/pronunciation/entities/chapters için çalışır.
    const legacy: Settings = { ...DEFAULT_SETTINGS, model: "ana", insightModel: "hizli" };
    expect(modelForTask(legacy, "chat")).toBe("hizli");
    expect(modelForTask(legacy, "pronunciation")).toBe("hizli");
    expect(modelForTask(legacy, "entities")).toBe("hizli");
    expect(modelForTask(legacy, "chapters")).toBe("hizli");
    expect(modelForTask(legacy, "wordCheck")).toBe("ana");

    // CLI profili taskModels desteği
    const cli = {
      ...newCliProfile(preset("claude")),
      model: "opus",
      taskModels: { pronunciation: "haiku", wordCheck: "sonnet" },
    };
    const cs = cliSettings([cli]);
    expect(modelForTask(cs, "transcript")).toBe("opus");
    expect(modelForTask(cs, "pronunciation")).toBe("haiku");
    expect(modelForTask(cs, "wordCheck")).toBe("sonnet");
    expect(modelForTask(cs, "clarify")).toBe("opus");
    expect(modelChoices(cs, [])).toContain("haiku");
    expect(modelChoices(cs, [])).toContain("sonnet");
  });

  it("normalizeCli kayıtlı istemleri ve görev modellerini onarır", () => {
    const raw = {
      ...DEFAULT_SETTINGS,
      taskModels: { pronunciation: "  fast  ", gecersiz: "x", wordCheck: "   " },
      savedPrompts: [
        { id: "p1", name: "Özet", prompt: "Kısalt", target: "raw", createdAt: 10 },
        { id: "p2", name: "", prompt: "   ", target: "processed", createdAt: 20 },
        { prompt: "Madde madde yaz", target: "processed" },
      ],
    } as unknown as Settings;
    const norm = normalizeCli(raw);
    expect(norm.taskModels).toEqual({ pronunciation: "fast" });
    expect(norm.savedPrompts).toHaveLength(2);
    expect(norm.savedPrompts[0]).toEqual({ id: "p1", name: "Özet", prompt: "Kısalt", target: "raw", createdAt: 10 });
    expect(norm.savedPrompts[1].target).toBe("processed");
    expect(norm.savedPrompts[1].name).toBe("Madde madde yaz");
  });
});
