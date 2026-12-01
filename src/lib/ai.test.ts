import { describe, expect, it } from "vitest";
import { activeCli, aiReady, aiSummary, CLI_PRESETS, insightModelOf, mainModel, modelChoices, newCliProfile, normalizeCli } from "./ai";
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
});
