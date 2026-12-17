import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { streamChat } from "../lib/api";
import { activeCli, aiNotReadyMsg, aiReady, modelForTask } from "../lib/ai";
import { buildChatSystem, buildExplainChatPrompt, chatHistory, chatUserText, EXPLAIN_USER_LABEL } from "../lib/chat";
import { DEFAULT_INSIGHT_PROMPT, type MultiPromptSource } from "../lib/prompts";
import type { ChatMessage, Segment, Settings } from "../lib/types";
import { Markdown } from "./Markdown";

const MODEL_KEY = "sa.chatModel";

export interface ChatExplainRequest {
  id: number;
  sourceId: string;
  quote: string;
  context: string;
}

interface Props {
  sourceId: string;
  title: string;
  segments: Segment[];
  messages: ChatMessage[];
  settings: Settings;
  models: string[];
  /** Çoklu video birleşik scripti için kaynak video listesi (V1, V2…). */
  sourceLegend?: { tag: string; title: string }[];
  /** Çoklu video kaynaklarının ham altyazıları (sorularda ayrıntı doğrulama ve karşılaştırma için). */
  rawSources?: MultiPromptSource[];
  /** İşlenmiş bölümü olmayan ham kaynaklarda bağlam olarak kullanılan ham altyazı. */
  rawTranscript?: string;
  /** Soldaki panelde "Açıkla" tıklanınca sohbete doğrudan gönderilecek istek. */
  explainRequest?: ChatExplainRequest | null;
  onConsumeExplain?: (id: number) => void;
  /** "Sor" düğmesiyle panel açıldığında giriş kutusuna odaklanmak için sayaç. */
  focusTick?: number;
  onChange: (msgs: ChatMessage[]) => void;
  onClose: () => void;
  onToast: (msg: string, kind?: "error" | "info") => void;
}

/** Kaynak metin bağlamında, seçilen modelle çok turlu soru-cevap ve anlık açıklama. */
export function ChatPanel({
  sourceId,
  title,
  segments,
  messages,
  settings,
  models,
  sourceLegend,
  rawSources,
  rawTranscript,
  explainRequest,
  onConsumeExplain,
  focusTick,
  onChange,
  onClose,
  onToast,
}: Props) {
  const fallback = modelForTask(settings, "chat");
  // API ve her CLI profili için seçilen sohbet modeli ayrı hatırlanır.
  const cli = activeCli(settings);
  const modelKey = cli ? `${MODEL_KEY}:${cli.id}` : MODEL_KEY;
  const [model, setModel] = useState(() => localStorage.getItem(modelKey) || fallback);
  useEffect(() => setModel(localStorage.getItem(modelKey) || fallback), [modelKey, fallback]);
  const [input, setInput] = useState("");
  const [live, setLive] = useState<{ text: string; error?: string } | null>(null);
  const runRef = useRef<{ cancel: () => void } | null>(null);
  const msgsRef = useRef(messages);
  msgsRef.current = messages;
  const bodyRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const stickRef = useRef(true);

  // Panel kapanır ya da kaynak değişirse akış durur; o ana kadar gelen yanıt kaybolmasın diye kaydedilir.
  const liveRef = useRef(live);
  liveRef.current = live;
  const onChangeRef = useRef(onChange);
  onChangeRef.current = onChange;
  const modelRef = useRef(model || fallback);
  modelRef.current = model || fallback;
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const onToastRef = useRef(onToast);
  onToastRef.current = onToast;
  const onConsumeExplainRef = useRef(onConsumeExplain);
  onConsumeExplainRef.current = onConsumeExplain;
  const explainStateRef = useRef<{ reqId: number; askId: string; running: boolean } | null>(null);
  const explainPromptsRef = useRef<Map<string, string>>(new Map());
  useEffect(
    () => () => {
      if (explainStateRef.current) explainStateRef.current.running = false;
      if (!runRef.current) return;
      runRef.current.cancel();
      runRef.current = null;
      const partial = liveRef.current && !liveRef.current.error ? liveRef.current.text.trim() : "";
      if (partial) {
        onChangeRef.current([
          ...msgsRef.current,
          { id: crypto.randomUUID(), role: "assistant", text: partial + " …", model: modelRef.current, createdAt: Date.now() },
        ]);
      }
    },
    [],
  );
  useEffect(() => {
    if (focusTick && focusTick > 0) inputRef.current?.focus();
  }, [focusTick]);
  // Yeni yanıt gelmeye başlayınca yanıtın başına yumuşakça kaydırılır; sonra akış sırasında aşağı çekilmez,
  // böylece uzun yanıt baştan okunabilir. (Soru gönderilince alta inilir ki soru ve "bekleniyor" görünsün.)
  const jumpRef = useRef(false);
  const liveElRef = useRef<HTMLDivElement>(null);
  // Yumuşak kaydırma sürerken kaydırma olayları "altta kal" kararını değiştirmesin (animasyon yarıda kesilmesin)
  const jumpingUntil = useRef(0);
  useLayoutEffect(() => {
    const el = bodyRef.current;
    if (!el) return;
    if (jumpRef.current) {
      const lastMsg = msgsRef.current[msgsRef.current.length - 1];
      const target = live
        ? live.text && !live.error
          ? liveElRef.current
          : null
        : lastMsg?.role === "assistant"
          ? (el.querySelector(".chat-msg:last-of-type") as HTMLElement | null)
          : null;
      if (target) {
        jumpRef.current = false;
        stickRef.current = false;
        jumpingUntil.current = Date.now() + 800;
        const top = el.scrollTop + target.getBoundingClientRect().top - el.getBoundingClientRect().top - 8;
        el.scrollTo({ top: Math.max(0, top), behavior: "smooth" });
        return;
      }
    }
    if (stickRef.current) el.scrollTop = el.scrollHeight;
  }, [messages, live]);

  const pickModel = (m: string) => {
    setModel(m);
    localStorage.setItem(modelKey, m);
  };

  const busy = !!live && !live.error;

  /** `before` önceki mesajlar, `ask` cevaplanacak kullanıcı mesajı (listede zaten var). */
  const run = (before: ChatMessage[], ask: ChatMessage, userOverride?: string) => {
    const useModel = model || fallback;
    if (!aiReady(settings, "chat")) return onToast(aiNotReadyMsg(settings), "error");
    runRef.current?.cancel();
    stickRef.current = true;
    jumpRef.current = true;
    const h = streamChat({
      ai: settings,
      model: useModel,
      system: buildChatSystem(title, segments, sourceLegend, { rawSources, rawTranscript }),
      history: chatHistory(before),
      user: userOverride ?? explainPromptsRef.current.get(ask.id) ?? chatUserText(ask),
      temperature: settings.temperature,
      onText: (t) => setLive({ text: t }),
    });
    runRef.current = h;
    setLive({ text: "" });
    h.done
      .then((text) => {
        runRef.current = null;
        setLive(null);
        const res: ChatMessage = { id: crypto.randomUUID(), role: "assistant", text: text.trim(), model: useModel, createdAt: Date.now() };
        onChangeRef.current([...msgsRef.current, res]);
      })
      .catch((e) => {
        if (e.message === "İptal edildi") return;
        runRef.current = null;
        setLive({ text: "", error: e.message });
      });
  };

  const runFnRef = useRef(run);
  runFnRef.current = run;

  // Soldaki panelden "Açıkla" tıklandığında seçili metni hemen bu sohbette açıklat.
  useEffect(() => {
    if (!explainRequest || explainRequest.sourceId !== sourceId) return;
    const existing = explainStateRef.current;
    if (existing?.reqId === explainRequest.id && existing.running) return;

    const s = settingsRef.current;
    if (!aiReady(s, "chat")) {
      onConsumeExplainRef.current?.(explainRequest.id);
      onToastRef.current(aiNotReadyMsg(s), "error");
      return;
    }

    const customGuidance =
      s.insightPrompt.trim() && s.insightPrompt.trim() !== DEFAULT_INSIGHT_PROMPT.trim()
        ? s.insightPrompt.trim()
        : undefined;
    const promptText = buildExplainChatPrompt(explainRequest.quote, explainRequest.context, customGuidance);

    // Önceki akış sürüyorsa gelen kısmını koruyup durdur.
    if (runRef.current) {
      runRef.current.cancel();
      runRef.current = null;
      const partial = liveRef.current && !liveRef.current.error ? liveRef.current.text.trim() : "";
      if (partial) {
        const saved: ChatMessage = {
          id: crypto.randomUUID(),
          role: "assistant",
          text: partial + " …",
          model: modelRef.current,
          createdAt: Date.now(),
        };
        const next = [...msgsRef.current, saved];
        msgsRef.current = next;
        onChangeRef.current(next);
      }
      setLive(null);
    }

    const askId = existing?.reqId === explainRequest.id ? existing.askId : crypto.randomUUID();
    explainPromptsRef.current.set(askId, promptText);

    const existingIdx = msgsRef.current.findIndex((m) => m.id === askId);
    let before: ChatMessage[];
    let ask: ChatMessage;
    if (existingIdx >= 0) {
      before = msgsRef.current.slice(0, existingIdx);
      ask = msgsRef.current[existingIdx];
    } else {
      before = msgsRef.current;
      ask = {
        id: askId,
        role: "user",
        text: EXPLAIN_USER_LABEL,
        quote: explainRequest.quote,
        createdAt: Date.now(),
      };
      const next = [...before, ask];
      msgsRef.current = next;
      onChangeRef.current(next);
    }

    explainStateRef.current = { reqId: explainRequest.id, askId, running: true };
    onConsumeExplainRef.current?.(explainRequest.id);
    runFnRef.current(before, ask, promptText);
  }, [explainRequest, sourceId]);

  const send = () => {
    const text = input.trim();
    if (!text || busy) return;
    const ask: ChatMessage = { id: crypto.randomUUID(), role: "user", text, createdAt: Date.now() };
    const before = msgsRef.current;
    onChange([...before, ask]);
    msgsRef.current = [...before, ask];
    setInput("");
    run(before, ask);
  };

  const stop = () => {
    const partial = live?.text.trim();
    runRef.current?.cancel();
    runRef.current = null;
    setLive(null);
    // Yarıda kesilen yanıtın gelen kısmı kaybolmasın.
    if (partial) onChange([...msgsRef.current, { id: crypto.randomUUID(), role: "assistant", text: partial + " …", model: modelRef.current, createdAt: Date.now() }]);
  };

  // Son kullanıcı sorusunu (sonrasındaki yanıt silinerek) yeniden sorar.
  const lastAsk = [...messages].reverse().find((m) => m.role === "user");
  const retry = () => {
    if (!lastAsk || busy) return;
    const i = messages.lastIndexOf(lastAsk);
    const kept = messages.slice(0, i + 1);
    onChange(kept);
    msgsRef.current = kept;
    run(messages.slice(0, i), lastAsk);
  };

  const clear = () => {
    runRef.current?.cancel();
    runRef.current = null;
    explainPromptsRef.current.clear();
    setLive(null);
    onChange([]);
  };

  const copy = async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      onToast("Kopyalandı", "info");
    } catch {
      onToast("Kopyalanamadı", "error");
    }
  };

  const modelOptions = Array.from(new Set([model, fallback, ...models].filter(Boolean)));
  const last = messages[messages.length - 1];

  return (
    <div className="chat-panel">
      <div className="chat-head">
        <span className="chat-title">AI'a sor</span>
        <select className="input small chat-model" value={model} onChange={(e) => pickModel(e.target.value)} title="Sohbet modeli">
          {!model && <option value="">(model seçin)</option>}
          {modelOptions.map((m) => (
            <option key={m} value={m}>{m}</option>
          ))}
        </select>
        <button className="icon-btn" onClick={clear} disabled={!messages.length && !live} title="Sohbeti temizle">
          Temizle
        </button>
        <button className="icon-btn" onClick={onClose} title="Kapat">✕</button>
      </div>
      <div
        className="chat-body"
        ref={bodyRef}
        onScroll={(e) => {
          const el = e.currentTarget;
          if (Date.now() < jumpingUntil.current) return;
          stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {!messages.length && !live && (
          <div className="chat-empty muted">
            Bu metin hakkında merak ettiğini sor. Kaynak metnin tamamı bağlam olarak gönderilir; soldaki metinde bir yeri seçip <b>Açıkla</b> diyerek doğrudan burada açıklatabilirsin.
          </div>
        )}
        {messages.map((m) => (
          <div key={m.id} className={"chat-msg " + m.role}>
            {m.quote && <div className="chat-quote">“{m.quote}”</div>}
            {m.role === "assistant" ? <Markdown text={m.text} /> : <div className="chat-text">{m.text}</div>}
            {m.role === "assistant" && (
              <div className="chat-meta">
                <span>{m.model}</span>
                <button className="icon-btn" onClick={() => copy(m.text)} title="Yanıtı kopyala">Kopyala</button>
                {m === last && !busy && (
                  <button className="icon-btn" onClick={retry} title="Aynı soruyu yeniden sor">↻ Yeniden</button>
                )}
              </div>
            )}
          </div>
        ))}
        {live && (
          <div className="chat-msg assistant" ref={liveElRef}>
            {live.error ? (
              <div className="banner error">
                <span>{live.error}</span>
                <button className="btn small" onClick={retry}>Tekrar dene</button>
              </div>
            ) : live.text ? (
              <>
                <Markdown text={live.text} />
                <span className="caret" />
              </>
            ) : (
              <div className="muted">Yanıt bekleniyor… <span className="caret" /></div>
            )}
          </div>
        )}
      </div>
      <div className="chat-input">
        <textarea
          ref={inputRef}
          className="input"
          rows={2}
          placeholder="Sorunu yaz… (Enter gönderir, Shift+Enter yeni satır)"
          value={input}
          onChange={(e) => setInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault();
              send();
            }
          }}
        />
        {busy ? (
          <button className="btn small" onClick={stop} title="Yanıtı durdur">Durdur</button>
        ) : (
          <button className="btn primary small" onClick={send} disabled={!input.trim()}>Gönder</button>
        )}
      </div>
    </div>
  );
}
