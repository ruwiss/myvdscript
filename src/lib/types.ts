/** Bir cümlenin orijinal videodaki başlangıcı: paragraf sırası, paragraf içi karakter konumu, saniye. */
export interface SentenceMark {
  para: number;
  start: number;
  t: number;
  /** Çoklu video sentezinde cümlenin geldiği kaynak kimliği (tek videoda tanımsız). */
  sourceId?: string;
  /** Çoklu video sentezinde kaynak kodu (ör. "V1", "V2"). */
  sourceTag?: string;
}

export interface Segment {
  id: string;
  title: string;
  text: string; // paragraflar boş satırla ayrılır
  marks?: SentenceMark[]; // cümle zamanları (AI zaman işaretlerinden); yoksa orijinal ses çalınmaz
}

export interface InsightResult {
  id: string;
  model: string;
  text: string;
  createdAt: number;
}

export interface Insight {
  id: string;
  segmentId: string;
  para: number; // segment içindeki paragraf sırası
  start: number; // paragraf içi karakter offseti
  end: number;
  quote: string;
  results: InsightResult[];
}

export interface ImageMeta {
  name: string;
  note: string;
}

/** Kelime kelime zamanlı altyazı: sırayla kelimeler, satır sonları, notlar ve resimler. */
export type TimedItem =
  | { k: "w"; id: string; w: string; s: number; e: number } // kelime, başlangıç/bitiş (sn)
  | { k: "br" } // satır sonu
  | { k: "note"; id: string; text: string; from?: "script"; approx?: boolean } // yazarın notu (from/approx: resimdeki gibi)
  // resim; from: "script" → senaryodan otomatik yerleştirildi, approx → konumu kesin değil (kontrol edilmeli)
  | { k: "img"; id: string; path: string; name: string; from?: "script"; approx?: boolean };

export interface TimedDoc {
  source: string; // kaynak dosya adı
  lang: string; // algılanan dil
  items: TimedItem[];
  /** AI'ın önerdiği düzeltmeler: kelime kimliği → önerilen metin (onaylanana kadar bekler) */
  suggestions?: Record<string, string>;
  /** Kesim listesi tercihleri: sessizlik eşiği (sn) ve kullanıcının varsayılanı değiştirdiği öneri kimlikleri */
  cuts?: { silenceSec?: number; off?: string[]; on?: string[] };
  /** AI'ın ya da kullanıcının gereksiz bulduğu kelimeler: kelime kimliği → tür (soluk gösterilir). */
  disfluent?: Record<string, DisfluencyKind>;
  /** Kullanıcının "gereksiz değil" dediği kelimeler (otomatik tespiti geçersiz kılar). */
  keepWords?: string[];
}

/** Gereksiz kelime türü: dolgu (ıı, şey), tekrar (bu bu), yarım bırakılıp yeniden söylenen öbek, elle işaret. */
export type DisfluencyKind = "filler" | "repeat" | "retake" | "manual";

/** Kaynak metin hakkında AI ile sohbet mesajı. */
export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  model?: string; // yanıtı üreten model (yalnız assistant)
  quote?: string; // soruya eklenen seçili metin (yalnız user)
  createdAt: number;
}

/** Yeniden işlemeden önceki sürüm: geri dönmek için saklanır. */
export interface HistoryEntry {
  segments: Segment[];
  insights: Insight[];
  createdAt: number; // bu sürümün üretildiği an
  label: string;
}

/** Bir projedeki kaynak video: kendi altyazısı, işlenmiş bölümleri ve açıklamaları vardır. */
export interface Source {
  id: string;
  url: string;
  title: string;
  transcriptRaw: string;
  segments: Segment[];
  insights: Insight[];
  createdAt: number;
  /** Güncel sürümün üretim zamanı ve açıklaması (geçmişe girerken kullanılır). */
  processedAt?: number;
  procLabel?: string;
  history?: HistoryEntry[]; // en yeni başta, en çok 3
  /** Bu kaynak metin hakkında AI ile yapılan sohbet. */
  chat?: ChatMessage[];
  /** Video bölüm başlıklarının Türkçe çevirisi (src: çevrilen özgün başlıklar). */
  chaptersTr?: { src: string[]; tr: string[] };
  /** "Daha anlaşılır" kopyası ise kaynağının kimliği (aynı videoyu taşır; ana sayfada ayrı video sayılmaz). */
  clarifiedFrom?: string;
  /** Özel/kayıtlı istemle üretilen sekme ise türetildiği kaynağın kimliği (ana sayfada ayrı video sayılmaz). */
  promptFrom?: string;
  /** Kayıtlı bir istemden üretildiyse o istemin kimliği. */
  promptId?: string;
  /** Bu sekmenin üretiminde kullanılan özel istem metni (yeniden işleme için). */
  promptText?: string;
  /** Bu sekmenin üretiminde kullanılan özel istem hedefi ("raw" | "processed"). */
  promptTarget?: SavedPromptTarget;
  /** Çoklu video birleştirme sekmesi ise kaynak videoların kimlik ve etiketleri (V1, V2…). */
  mixedFrom?: { sourceId: string; tag: string }[];
  /** Çoklu altyazı çekiminde bu kaynak başarısız olduysa son hata mesajı. */
  fetchError?: string;
  /**
   * 1. aşama (bilgi çıkarımı) önbelleği: `key` altyazının ve çıkarım isteminin özetidir; değişmedikçe
   * yeniden birleştirme / artımlı birleştirme bu taslağı tekrar AI'a çıkartmadan kullanır.
   */
  draft?: { key: string; parts: string[] };
}

/** Ses kaydının kelimesi: zamanlar kaydın başına göre (sn). */
export interface VoiceWord {
  w: string;
  s: number;
  e: number;
}

/**
 * Senaryo için alınan tek ses kaydı parçası. Dosya proje klasöründe `voice/<file>` olarak durur.
 * Sıra listedeki sıradır; tümü oynatılırken/birleştirilirken aralarına ayardaki kadar boşluk konur.
 */
export interface VoiceTake {
  id: string;
  file: string;
  duration: number; // sn
  createdAt: number;
  label?: string; // kullanıcının verdiği ad
  note?: boolean; // ses dışa aktarımında atlanır, metin aktarımında not olur
  /** Kaydın ilgili olduğu soldaki kaynak bölüm (kayıt başlarken seçili/görünen bölüm). */
  link?: { sourceId: string; segmentId: string; title: string };
  /** Whisper ile çıkarılan metin (yeniden kayıtta silinir). */
  stt?: { lang: string; text: string; words: VoiceWord[] } | null;
}

/** Sol panelde renklendirilen özel isim / yabancı terim (değiştirme sonrası renk korunur). */
export interface LeftEntity {
  term: string;
  colorIdx: number;
}

export interface Project {
  id: string;
  title: string;
  url: string; // diskte her zaman ilk kaynağın bağlantısı (proje listesi için)
  createdAt: number;
  updatedAt: number;
  sources: Source[];
  activeSourceId: string;
  editorDoc: any | null; // TipTap JSON
  /** Sol panelde renklendirilen özel isim ve yabancı terimler (sabit renk indeksli). */
  leftEntities?: LeftEntity[];
  /** Senaryodaki yabancı kelimelerin Türkçe okunuşları (kelime → okunuş); kopyalanan metne dahil edilmez. */
  pronunciations?: Record<string, string>;
  /** Kullanıcının okunuşunu kaldırdığı kelimeler (otomatik analiz tekrar eklemez). */
  pronunciationsIgnored?: string[];
  timed?: TimedDoc | null;
  /** Senaryonun parça parça ses kayıtları. */
  takes?: VoiceTake[];
  imageMeta: Record<string, ImageMeta>;
  /** Ana aşama (Settings.stages içindeki kimlik). */
  stage?: string;
  checklist?: CheckItem[];
  note?: string;
  pinned?: boolean;
  archived?: boolean;
}

export interface CheckItem {
  id: string;
  text: string;
  done: boolean;
}

export interface StageDef {
  id: string;
  label: string;
  color: string;
}

/** Arka plan işleminin (altyazı çekme / AI) anlık durumu; tek seferde tek işlem çalışır. */
export interface ProcState {
  running: boolean;
  phase: "transcript" | "subs" | "plan" | "ai" | null;
  progress: { done: number; total: number; label?: string } | null;
  error: string | null;
  live: Segment[] | null;
  /** İşlemin ait olduğu kaynak (sekme değişse de sonuç buraya yazılır). */
  sourceId: string | null;
  /** İşlemin ait olduğu proje (proje değişse de arka planda sürer). */
  projectId: string | null;
  /** Hata sonrası kaldığı yerden devam edilebilir mi? */
  resumable: boolean;
}

export interface ProjectMeta {
  id: string;
  title: string;
  url: string;
  createdAt: number;
  updatedAt: number;
  stage: string;
  checkDone: number;
  checkTotal: number;
  checklist: CheckItem[];
  note: string;
  pinned: boolean;
  archived: boolean;
  /** Kart için tüm video bağlantıları. */
  sources: { url: string; title: string }[];
}

/** Bir videonun izlenme vb. istatistikleri (yt-dlp ya da YouTube API'den; video-stats.json önbelleği). */
export interface VideoStat {
  id: string;
  title: string;
  channel: string;
  views: number | null;
  likes: number | null;
  comments: number | null;
  duration: number; // sn; 0 = bilinmiyor
  uploadedAt: number; // ms; 0 = bilinmiyor
  fetchedAt: number;
  history: { t: number; views: number }[];
}

export type SttEngine = "groq" | "local";

export type HomeSort = "updated" | "views" | "stage" | "created";
export type StatsSource = "ytdlp" | "api" | "auto";

export interface StyleReference {
  id: string;
  name: string;
  content: string;
  enabled: boolean;
}

/** Kayıtlı özel istemin hangi girdi üzerinde çalışacağı: ham transkript veya mevcut işlenmiş metin. */
export type SavedPromptTarget = "raw" | "processed";

/** Sol panel "Yeniden işle" menüsünde saklanan ve tekrar kullanılabilen kullanıcı istemi. */
export interface SavedPrompt {
  id: string;
  name: string;
  prompt: string;
  target: SavedPromptTarget;
  createdAt: number;
}

/** Ayrı model seçilebilen yapay zekâ görevleri. */
export type AiTask =
  | "transcript"
  | "clarify"
  | "customPrompt"
  | "pronunciation"
  | "entities"
  | "wordCheck"
  | "clarityReview"
  | "chat"
  | "chapters";

/** Ana model dışındaki görevler için isteğe bağlı model geçersiz kılmaları (boşsa varsayılan ana model kullanılır). */
export type TaskModels = Partial<Record<Exclude<AiTask, "transcript">, string>>;

/** Yapay zekâya erişim: API anahtarı ile OpenAI uyumlu sunucu ya da bilgisayardaki bir CLI aracı (abonelik). */
export type AiProvider = "api" | "cli";
/** CLI çıktısının nasıl okunacağı. */
export type CliOutput = "text" | "claude" | "codex" | "opencode" | "gemini";

/** Kullanıcının tanımladığı CLI komutu (ör. Claude Code, Codex ya da "lg cx …" gibi özel bir komut). */
export interface CliProfile {
  id: string;
  name: string;
  /** Komut şablonu: {model}, {system_file}, {prompt_file}; [ … ] içindeki bölüm, yer tutucusu boşsa atlanır. */
  command: string;
  /** "system": Windows'ta cmd, macOS/Linux'ta /bin/sh. "profile": Windows'ta PowerShell, macOS/Linux'ta kullanıcının $SHELL'i (takma ad ve işlevler çalışır). */
  shell: "system" | "profile";
  output: CliOutput;
  /** Model listesi önerileri (seçicilerde gösterilir). */
  models: string[];
  /** Metin işleme modeli; boşsa aracın varsayılanı. */
  model: string;
  /** Açıklama/sohbet modeli; boşsa metin işleme modeli. */
  insightModel: string;
  /** Göreve özel model geçersiz kılmaları (boşsa genel/varsayılan model kullanılır). */
  taskModels?: TaskModels;
}

export interface Settings {
  aiProvider: AiProvider;
  cliProfiles: CliProfile[];
  cliProfileId: string;
  styleEnabled: boolean;
  styleReferences: StyleReference[];
  /** Sol panelden kaydedilen özel yeniden işleme istemleri. */
  savedPrompts: SavedPrompt[];
  baseUrl: string;
  model: string;
  insightModel: string;
  /** API kipinde göreve özel model geçersiz kılmaları (boşsa varsayılan ana model kullanılır). */
  taskModels?: TaskModels;
  temperature: number;
  systemPrompt: string;
  insightPrompt: string;
  uiFont: string;
  readFont: string;
  writeFont: string;
  fontSize: number;
  lineHeight: number;
  textWidth: number;
  splitRatio: number;
  /** Video açıkken üç bölmeli düzen: sol ve orta panelin genişlik oranları (kalan sağ panel). */
  splitLeft: number;
  splitMid: number;
  segmentTint: number;
  chunkChars: number;
  lastProjectId: string;
  sttLanguage: string; // ses→yazı dili (boşsa otomatik)
  /** Ses → yazı motoru: Groq (bulut) ya da bu bilgisayarda çalışan Whisper. */
  sttEngine: SttEngine;
  /** Yerel Whisper modeli (ggml-<ad>.bin). */
  whisperModel: string;
  /** CUDA paketi indirildiyse yerel Whisper'ı NVIDIA ekran kartında çalıştır. */
  whisperGpu: boolean;
  cookiesBrowser: string; // yt-dlp çerez kaynağı: "" (yok) veya "firefox"
  stages: StageDef[];
  defaultChecklist: string[];
  autoStage: boolean;
  /** AI metni gelince otomatik olarak "Anlaşılır" kaynak sekmesi de üretilsin. */
  autoClarify: boolean;
  statsSource: StatsSource;
  homeSort: HomeSort;
  /** Ses kaydı: mikrofon (boş = sistem varsayılanı) ve tarayıcı ses işleme seçenekleri. */
  voiceDeviceId: string;
  voiceNoiseSuppression: boolean;
  voiceEchoCancel: boolean;
  voiceAutoGain: boolean;
  /** Kayıtların yazıya çevrilme dili; boşsa genel konuşma dili (sttLanguage) kullanılır. */
  voiceLanguage: string;
  /** Kayıt bitince otomatik yazıya çevir. */
  voiceAutoTranscribe: boolean;
  /** Tümü oynatılırken / tek dosyada birleştirilirken parçalar arasındaki sessizlik (ms). */
  voiceGapMs: number;
  /** Kayıt başlamadan önce geri sayım (sn, 0 = yok). */
  voiceCountdown: number;
  /** Ses kaydı kısayolları (ör. "Ctrl+Shift+M", "Space"); eksik olanlar varsayılandan gelir. */
  voiceKeys: Partial<Record<VoiceKeyAction, string>>;
}

/** Ses kaydı panelindeki kısayol eylemleri. */
export type VoiceKeyAction = "toggle" | "record" | "finish" | "cancel" | "pause" | "play" | "rerecord" | "remove";
