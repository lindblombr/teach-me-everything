import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as RPointerEvent } from "react";
import { parseAssistantBlocks } from "../core/blocks";
import type { Block } from "../core/blocks";
import { buildSystemPrompt, curriculumSummaryText } from "../core/prompt";
import { listModels } from "../core/models";
import { runTurn, type ToolStatus } from "../core/tools";
import type { Curriculum, Msg, Session } from "../core/types";
import { mergeCurricula, newSession, sessions as sessionStore } from "../core/storage";
import { setTraceCtx, traceUI } from "../core/trace";
import { tokenizeTopics, widgetTopicCheck } from "../core/widgets";
import { isTauri, tauriToolInvoke, tauriTraceDir, tauriTraceReveal } from "./tauri";
import {
  getApiKey,
  loadSettings,
  modelConfig,
  PRESETS,
  saveSettings,
  setApiKey,
  type Settings,
} from "./settings";
import { renderMarkdown } from "./markdown";
import { WidgetFrame } from "./WidgetFrame";
import { GlossLayer, type GlossDefined, type GlossLookup } from "./gloss";
import appIcon from "./assets/appicon.png";

type Streaming = { live: string; tool: string } | null;
const EMPTY_TERMS: import("../core/types").TermEntry[] = [];

export default function App() {
  const [settings, setSettings] = useState<Settings>(loadSettings);
  const [showSettings, setShowSettings] = useState(false);
  const [navOpen, setNavOpen] = useState(false); // circular-icon session menu
  const [allSessionsOpen, setAllSessionsOpen] = useState(false);
  const navRef = useRef<HTMLDivElement>(null);
  const [list, setList] = useState<Session[]>([]);
  const [session, setSession] = useState<Session | null>(null);
  const [streaming, setStreaming] = useState<Streaming>(null);
  const [error, setError] = useState<string>("");
  const [input, setInput] = useState("");
  const [panelOpen, setPanelOpen] = useState(() => window.innerWidth > 980);
  const sessionRef = useRef<Session | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickBottom = useRef(true);

  sessionRef.current = session;

  const refreshList = useCallback(async () => setList(await sessionStore.list()), []);
  useEffect(() => {
    if (!navOpen) return;
    const off = (e: MouseEvent) => {
      if (navRef.current && !navRef.current.contains(e.target as Node)) setNavOpen(false);
    };
    document.addEventListener("mousedown", off);
    return () => document.removeEventListener("mousedown", off);
  }, [navOpen]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      setNavOpen(false);
      setAllSessionsOpen(false);
    };
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, []);
  useEffect(() => {
    refreshList();
  }, [refreshList]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickBottom.current) el.scrollTop = el.scrollHeight;
  }, [session?.msgs.length, streaming, error]);

  const selectSession = async (id: string) => {
    const s = await sessionStore.load(id);
    if (s) {
      // zombie pending cards from a killed lookup would spin forever — sweep
      if (s.terms?.some((t) => t.pending && !t.def)) {
        s.terms = s.terms.filter((t) => !(t.pending && !t.def));
        void sessionStore.save(s);
      }
      absorbCurricula(s, 0);
      setSession({ ...s });
    }
  };

  const send = useCallback(
    async (text: string, kind: "user" | "confusion" = "user") => {
      if (streaming) return;
      if (!settings.model.trim()) {
        setError("No model configured — open Settings (⚙) and pick an endpoint.");
        setShowSettings(true);
        return;
      }
      setError("");
      let s = sessionRef.current ?? newSession(text.slice(0, 46) || "New lesson");
      if (!sessionRef.current) {
        s.title = text.replace(/\s+/g, " ").slice(0, 46);
        setSession(s);
        sessionRef.current = s;
      }
      s.msgs.push({
        role: "user",
        parts: [{ type: "text", text }],
        meta: { ts: Date.now(), kind },
      });
      const preRunLen = s.msgs.length;
      setTraceCtx({
        session: s.id,
        turn: String(s.msgs[preRunLen - 1]?.meta?.ts ?? Date.now()),
        kind: kind === "confusion" ? "confusion" : "lesson",
      });
      const cfg = await modelConfig(settings);
      const ctrl = new AbortController();
      abortRef.current = ctrl;
      setStreaming({ live: "", tool: "" });

      try {
        const outcome = await runTurn({
          cfg,
          system: buildSystemPrompt({
            curriculumSummary: curriculumSummaryText(s.curricula),
          }),
          history: s.msgs,
          endpoints: {
            apiBase: settings.apiBase || location.origin,
            invoke: isTauri ? tauriToolInvoke : undefined,
          },
          signal: ctrl.signal,
          handlers: {
            onText: (c) =>
              setStreaming((st) => (st ? { ...st, live: st.live + c } : { live: c, tool: "" })),
          },
          onToolStatus: (ts: ToolStatus) =>
            setStreaming((st) => (st ? { ...st, tool: ts.phase === "idle" ? "" : ts.label } : st)),
        });
        if (outcome.error) setError(outcome.error);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        abortRef.current = null;
        setStreaming(null);
      }

      // absorb curriculum blocks from freshly appended assistant messages
      absorbCurricula(s, preRunLen);
      s.updatedAt = Date.now();
      s.model = { kind: settings.kind, model: settings.model, baseUrl: settings.baseUrl };
      await sessionStore.save(s);
      setSession({ ...s });
      refreshList();
    },
    [settings, streaming, refreshList]
  );

  const confuse = (m: Msg) => {
    const snippet = (m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" ") || "").replace(/\s+/g, " ").slice(0, 140);
    send(
      `[CONFUSED] I tapped the confusion button here — I'm stuck around: "${snippet}${snippet.length >= 140 ? "…" : ""}"`,
      "confusion"
    );
  };

  const deleteSession = async (id: string) => {
    await sessionStore.remove(id);
    if (session?.id === id) {
      setSession(null);
      sessionRef.current = null;
    }
    refreshList();
  };

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  const curricula = useMemo(() => Object.values(session?.curricula ?? {}), [session]);

  // ── Interactive Visuals pane state ──
  const visuals = useMemo(() => deriveVisuals(session?.msgs ?? []), [session]);
  const [activeVisual, setActiveVisual] = useState<string | null>(null);
  const activeVisualRef = useRef<string | null>(null);
  activeVisualRef.current = activeVisual;
  const [visualFlash, setVisualFlash] = useState(false);
  const visualCounts = useRef<Record<string, number>>({});

  useEffect(() => {
    if (!session) {
      setActiveVisual(null);
      return;
    }
    const last = visuals.length ? visuals[visuals.length - 1] : null;
    const prev = visualCounts.current[session.id];
    visualCounts.current[session.id] = visuals.length;
    if (prev === undefined) {
      setActiveVisual(last ? last.key : null); // opening a session → newest visual
    } else if (visuals.length > prev) {
      setActiveVisual(last ? last.key : null); // new widget → replaces the view
      setPanelOpen(true);
      setVisualFlash(true);
      window.setTimeout(() => setVisualFlash(false), 1800);
      // Issue #1 gap 3: a new visual that shares no vocabulary with the
      // lesson goes on the tape (flag, never block) so the owner can audit
      // whether poisoned web content steered it.
      for (const v of visuals.slice(prev)) {
        if (v.topicFlag) {
          traceUI({
            kind: "widget-topic-flag",
            key: v.key,
            title: v.title,
            shared: v.topicFlag.shared,
            widgetTokens: v.topicFlag.widgetTokens,
          });
        }
      }
    } else if (!last || !visuals.some((v) => v.key === activeVisualRef.current)) {
      setActiveVisual(last ? last.key : null);
    }
  }, [visuals, session]);

  // Widgets are numbered globally in the pane (select shows "n. title"); the
  // chat card must show the SAME n. Count per-message with deriveVisuals'
  // exact rule (closed, >200 chars) so card numbers and pane numbers agree.
  const topicFlags = useMemo(() => {
    const map: Record<string, NonNullable<VisualEntry["topicFlag"]>> = {};
    for (const v of visuals) if (v.topicFlag) map[v.key] = v.topicFlag;
    return map;
  }, [visuals]);
  const widgetBases = useMemo(() => {
    const bases: number[] = [];
    let n = 0;
    for (const m of session?.msgs ?? []) {
      bases.push(n);
      if (m.role !== "assistant") continue;
      const text = m.parts
        .filter((p) => p.type === "text")
        .map((p) => (p as { text: string }).text)
        .join("");
      n += parseAssistantBlocks(text).filter(
        (b) => b.kind === "widget" && !b.open && b.content.length > 200
      ).length;
    }
    return bases;
  }, [session]);

  const activeIdx = visuals.findIndex((v) => v.key === activeVisual);
  const activeEntry = activeIdx >= 0 ? visuals[activeIdx] : null;
  const openVisual = useCallback((key: string) => {
    setActiveVisual(key);
    setPanelOpen(true);
    setVisualFlash(true);
    window.setTimeout(() => setVisualFlash(false), 900);
  }, []);

  // ── Terminology: hover-lookups saved per session, cycled like visuals ──
  const terms = session?.terms ?? EMPTY_TERMS;
  const [activeTerm, setActiveTerm] = useState<string | null>(null); // word|sentence80 key
  const [termFlash, setTermFlash] = useState(false);
  // The card can cover a tall visual, so the pane collapses to a slim
  // strip with a disclosure chevron; the choice persists across restarts.
  const [termsCollapsed, setTermsCollapsed] = useState(() => {
    try { return localStorage.getItem("tme.termsCollapsed") === "1"; } catch { return false; }
  });
  const toggleTermsCollapsed = () =>
    setTermsCollapsed((c) => {
      try { localStorage.setItem("tme.termsCollapsed", c ? "0" : "1"); } catch { /* private mode */ }
      return !c;
    });
  const termKey = (w: string, sn: string) => w.toLowerCase() + "|" + sn.slice(0, 80);
  const upsertTerm = (d: { word: string; sentence: string; src: "chat" | "widget" }, def: string, pending: boolean, save: boolean) => {
    const s = sessionRef.current;
    if (!s) return;
    const list = s.terms ?? [];
    const k = termKey(d.word, d.sentence);
    const idx = list.findIndex((e) => termKey(e.word, e.sentence) === k);
    const entry = { word: d.word, def, sentence: d.sentence, ts: Date.now(), src: d.src, pending };
    // Same word+context re-looked-up refreshes its slot; new words append,
    // which is what counts as an "arrival".
    const next = idx >= 0 ? list.map((e, i) => (i === idx ? entry : e)) : [...list, entry];
    s.terms = next;
    s.updatedAt = Date.now();
    if (save) void sessionStore.save(s);
    setSession({ ...s });
    setActiveTerm(k);
    return idx;
  };
  // Dwell finished → the lookup's WHOLE life happens in the pane: the card
  // appears immediately ("looking it up…"), streams partials, settles on the
  // final definition. No tooltip anywhere.
  const onTermLookup = useCallback((d: GlossLookup) => {
    if (!d.sid || d.sid !== sessionRef.current?.id) return; // session switched mid-dwell
    // A fresh lookup is an explicit 'show me' — surface it even if the pane
    // was collapsed. The persisted resting state is untouched: the next app
    // start still honors the last manual collapse.
    setTermsCollapsed(false);
    const idx = upsertTerm(d, "", true, false);
    if (idx != null && idx < 0) {
      setTermFlash(true);
      window.setTimeout(() => setTermFlash(false), 1800);
    }
    // if the model dies quietly, the card gives up honestly rather than spin
    const k = termKey(d.word, d.sentence);
    window.setTimeout(() => {
      const s = sessionRef.current;
      const e = s?.terms?.find((x) => termKey(x.word, x.sentence) === k);
      if (e?.pending && !e.def) upsertTerm(d, "(nothing came back — the model is busy or misconfigured; check ⚙)", false, true);
    }, 120_000);
  }, []);
  const onTermProgress = useCallback((d: GlossLookup & { partial: string }) => {
    if (!d.sid || d.sid !== sessionRef.current?.id) return;
    upsertTerm(d, d.partial, true, false); // streaming partial; persisted only at completion
  }, []);
  const addTerm = useCallback((d: GlossDefined) => {
    if (!d.def) return;
    if (!d.sid || d.sid !== sessionRef.current?.id) return;
    upsertTerm(d, d.def, false, true);
  }, []);
  const activeTermIdx = terms.findIndex((t) => termKey(t.word, t.sentence) === activeTerm);
  const activeTermEntry = activeTermIdx >= 0 ? terms[activeTermIdx] : null;
  // A fresh lookup should show itself, not hide behind the previous word.
  useEffect(() => {
    if (activeTermIdx < 0 && terms.length) setActiveTerm(termKey(terms[terms.length - 1].word, terms[terms.length - 1].sentence));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [terms.length]);
  const stepTerm = (delta: number) => {
    const n = terms.length;
    if (!n) return;
    const i = activeTermIdx < 0 ? n - 1 : (activeTermIdx + delta + n) % n;
    setActiveTerm(termKey(terms[i].word, terms[i].sentence));
  };
  // Arrow keys cycle terms whenever the Terminology pane has content —
  // guarded so typing and select widgets keep their arrows.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const t = e.target as HTMLElement | null;
      const tag = t?.tagName ?? "";
      if (t && (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || t.isContentEditable)) return;
      const s = sessionRef.current;
      if (!s?.terms?.length) return;
      e.preventDefault();
      stepTerm(e.key === "ArrowLeft" ? -1 : 1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  // ── resizable panes ──
  const [layout, setLayout] = useState(loadLayout);
  const layoutRef = useRef(layout);
  layoutRef.current = layout;
  const startDrag = (side: "sw" | "rw") => (e: RPointerEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const start = layoutRef.current[side];
    let lastV: number | null = null; // closure truth — avoids racing React's flush on fast drags
    const move = (ev: PointerEvent) => {
      const dx = ev.clientX - startX;
      const v = side === "sw" ? clampN(start + dx, 180, 420) : clampN(start - dx, 340, 820);
      lastV = v;
      setLayout((l) => ({ ...l, [side]: v }));
    };
    const up = () => {
      document.removeEventListener("pointermove", move);
      const final = { ...layoutRef.current, ...(lastV !== null ? { [side]: lastV } : {}) };
      setLayout(final);
      try {
        localStorage.setItem("tme.layout.v1", JSON.stringify(final));
      } catch {
        /* private mode */
      }
    };
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up, { once: true });
  };

  const msgs = streaming ? (session?.msgs ?? []).slice(0, 0) : session?.msgs ?? [];
  const visibleMsgs = session?.msgs ?? [];
  void msgs; // during streaming we hide nothing (assistant msgs appear as they finalize)

  return (
    <div
      className="app"
      style={{ "--sw": `${layout.sw}px`, "--rw": panelOpen ? `${layout.rw}px` : "0px", "--rr": panelOpen ? "5px" : "0px" } as CSSProperties}
    >
      <aside className="sidebar">
        <div className="brand" ref={navRef}>
          <button
            className={`nav-orb${navOpen ? " open" : ""}`}
            title="Lessons — start new or open recent"
            onClick={() => setNavOpen((v) => !v)}
          >
            <img src={appIcon} alt="" />
          </button>
          <div>
            <div className="brand-name">Teach Me Everything</div>
            <div className="brand-sub">guided · multimodal · grounded</div>
          </div>
          {navOpen && (
            <div className="nav-menu">
              <button
                className="nav-item nav-new"
                onClick={() => {
                  setSession(null);
                  sessionRef.current = null;
                  setNavOpen(false);
                }}
              >
                ✨ Learn something new…
              </button>
              <div className="nav-sep" />
              {list.slice(0, 10).map((s, i) => (
                <button
                  key={s.id}
                  className={`nav-item${session?.id === s.id ? " active" : ""}`}
                  onClick={() => {
                    selectSession(s.id);
                    setNavOpen(false);
                  }}
                  title={s.title}
                >
                  <span className="nav-item-title">{i + 1}. {s.title}</span>
                  <span className="nav-item-meta">{new Date(s.updatedAt).toLocaleDateString()}</span>
                </button>
              ))}
              {!list.length && <div className="nav-empty">No lessons yet — start one.</div>}
              {list.length > 10 && (
                <>
                  <div className="nav-sep" />
                  <button className="nav-item" onClick={() => { setAllSessionsOpen(true); setNavOpen(false); }}>
                    🗂️ All {list.length} past sessions…
                  </button>
                </>
              )}
            </div>
          )}
        </div>

        <div className="side-curr">
          <h2 className="side-curr-h">Curriculum</h2>
          {!curricula.length ? (
            <div className="empty-note">Your roadmap appears after the tutor calibrates your level.</div>
          ) : (
            curricula.map((c) => <CurriculumCard key={c.id} c={c} />)
          )}
        </div>
        <button className="btn gear" onClick={() => setShowSettings(true)}>
          ⚙ Model settings
        </button>
      </aside>

      <div className="resizer" onPointerDown={startDrag("sw")} title="Drag to resize sessions list" />

      <main className="chat">
        <div className="chat-head">
          <button className="btn ghost" onClick={() => setPanelOpen((v) => !v)}>
            {panelOpen ? "⇥ Visuals" : "⇤ Visuals"}
          </button>
          <div className="model-chip" onClick={() => setShowSettings(true)} title="Model settings">
            {settings.kind === "anthropic" ? "Anthropic" : "OpenAI-compat"} · {settings.model || "no model"}
          </div>
        </div>

        <div className="messages" ref={scrollRef} onScroll={onScroll}>
          {!visibleMsgs.length && !streaming && (
            <div className="hero">
              <h1>What do you want to learn?</h1>
              <div className="hero-suggestions">
                <button onClick={() => send("I don't understand this math problem: a right triangle has hypotenuse 13 and one leg 5. Find the other leg. Can you help?")}>
                  📐 Help me with this math problem
                </button>
                <button onClick={() => send("I would love to learn quantum mechanics, but I know next to nothing.")}>
                  ⚛️ Teach me quantum mechanics from zero
                </button>
                <button onClick={() => send("I want to learn how to diagnose and troubleshoot internal combustion engines.")}>
                  🔧 Diagnose & troubleshoot car engines
                </button>
              </div>
              <p className="hero-note">
                It never hands you answers — it guides you to produce them. Every visual is a teaching
                illustration, never submission-ready work.
              </p>
            </div>
          )}

          {visibleMsgs.map((m, i) => (
            <MessageView key={i} m={m} onConfuse={() => confuse(m)} canConfuse={!streaming} onOpenVisual={openVisual} ordinalBase={widgetBases[i] ?? 0} topicFlags={topicFlags} />
          ))}

          {streaming && (
            <div className="msg assistant">
              <MessageContent text={streaming.live} />
              {streaming.tool && <div className="tool-status">⏳ {streaming.tool}</div>}
              {!streaming.live && !streaming.tool && <div className="tool-status">Thinking…</div>}
            </div>
          )}

          {error && <div className="error-banner">⚠ {error}</div>}
        </div>

        <Composer
          fresh={visibleMsgs.length === 0}
          value={input}
          onChange={setInput}
          onSend={() => {
            const t = input.trim();
            if (t) {
              setInput("");
              send(t);
            }
          }}
          busy={!!streaming}
          onStop={() => abortRef.current?.abort()}
        />

        <GlossLayer
          sid={session?.id ?? ""}
          containerRef={scrollRef}
          getCtx={(sentence) => ({
            learnerHint: curricula.map((c) => c.learner).filter(Boolean).join("; "),
            recentContext:
              sentence +
              "\n" +
              (session?.msgs ?? [])
                .slice(-3)
                .map((m) => m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join(" "))
                .join(" ")
                .slice(-900),
          })}
          onLookup={onTermLookup}
          onProgress={onTermProgress}
          onDefined={addTerm}
        />
      </main>

      <div
        className={`resizer right ${panelOpen ? "" : "hidden"}`}
        onPointerDown={startDrag("rw")}
        title="Drag to resize the visuals pane"
      />

      <aside className={`curriculum right-pane ${panelOpen ? "" : "closed"}${visualFlash ? " arrive" : ""}`}>
        <div className={`visuals-head${visualFlash ? " flash" : ""}`}>
          <h2>Interactive Visuals</h2>
          {visuals.length > 0 && (
            <div className="visuals-nav">
              <button
                className="visual-btn"
                onClick={() => openVisual(visuals[activeIdx - 1].key)}
                disabled={activeIdx <= 0}
                title="Previous visual"
              >
                ◀
              </button>
              <select
                className="visual-select"
                value={activeVisual ?? ""}
                onChange={(e) => openVisual(e.target.value)}
                title="Jump to a visual"
              >
                {visuals.map((v, n) => (
                  <option key={v.key} value={v.key}>
                    {n + 1}. {v.title}
                    {v.topicFlag ? " ⚠ off-topic?" : ""}
                  </option>
                ))}
              </select>
              <button
                className="visual-btn"
                onClick={() => openVisual(visuals[activeIdx + 1].key)}
                disabled={activeIdx < 0 || activeIdx >= visuals.length - 1}
                title="Next visual"
              >
                ▶
              </button>
              <span className="visuals-count">
                {activeIdx + 1}/{visuals.length}
              </span>
            </div>
          )}
        </div>
        <div className="visuals-body">
          {activeEntry ? (
            <WidgetFrame key={activeEntry.key} block={activeEntry.block} traceId={`pane:${activeEntry.key}`} fit="pane" />
          ) : (
            <div className="empty-note">
              Interactive visuals will appear here — simulations, sliders, diagrams you can poke — as
              soon as a lesson gets visual.
            </div>
          )}
        </div>

        <div className={`term-pane${termFlash ? " flash" : ""}${termsCollapsed ? " collapsed" : ""}`}>
          <div className={`term-head${termFlash ? " flash" : ""}`}>
            <h2>Terminology</h2>
            {termsCollapsed && activeTermEntry && (
              <span className="term-peek" title={activeTermEntry.def || activeTermEntry.word}>
                {activeTermEntry.word}
                <span className="pk-count">{activeTermIdx + 1}/{terms.length}</span>
              </span>
            )}
            {!termsCollapsed && terms.length > 0 && (
              <div className="visuals-nav">
                <button className="visual-btn" onClick={() => stepTerm(-1)} disabled={terms.length < 2} title="Previous word (←)">
                  ◀
                </button>
                <select
                  className="visual-select"
                  value={activeTerm ?? ""}
                  onChange={(e) => setActiveTerm(e.target.value)}
                  title="Jump to a saved word"
                >
                  {terms.map((t, n) => (
                    <option key={termKey(t.word, t.sentence)} value={termKey(t.word, t.sentence)}>
                      {n + 1}. {t.word}
                    </option>
                  ))}
                </select>
                <button className="visual-btn" onClick={() => stepTerm(1)} disabled={terms.length < 2} title="Next word (→)">
                  ▶
                </button>
                <span className="visuals-count">
                  {activeTermIdx + 1}/{terms.length}
                </span>
              </div>
            )}
            <button
              className="term-collapse"
              onClick={toggleTermsCollapsed}
              aria-expanded={!termsCollapsed}
              title={termsCollapsed ? "Expand terminology" : "Collapse terminology"}
            >
              {termsCollapsed ? "\u25B8" : "\u25BE"}
            </button>
          </div>
          {!termsCollapsed && (activeTermEntry ? (
            <div className={`term-card${activeTermEntry.pending && !activeTermEntry.def ? " pending" : ""}`} key={activeTerm}>
              <div className="term-word">{activeTermEntry.word}</div>
              <div className="term-def">
                {activeTermEntry.def || (
                  <span className="term-looking">📖 looking it up<span className="term-dots">…</span></span>
                )}
              </div>
              <div className="term-sent">“{activeTermEntry.sentence.trim().slice(0, 220)}”</div>
              <div className="term-foot">
                <span className="term-meta">
                  {new Date(activeTermEntry.ts).toLocaleTimeString()} · from {activeTermEntry.src === "widget" ? "a visual" : "the lesson"}
                </span>
                {!!activeTermEntry.def && (
                  <button
                    className="gloss-teach"
                    onClick={() => {
                      if (streaming) return;
                      send(`What does "${activeTermEntry.word}" mean? Teach me the word itself — not just a dictionary definition — the way it is being used here.`);
                    }}
                  >
                    🎓 teach me this word
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="empty-note">
              Hold the pointer on any word — chat or visual — and its definition lands here, saved for this lesson.
            </div>
          ))}
        </div>
      </aside>

      {allSessionsOpen && (
        <div className="modal-backdrop" onClick={() => setAllSessionsOpen(false)}>
          <div className="modal" onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <h2>All sessions</h2>
              <button className="modal-x" onClick={() => setAllSessionsOpen(false)}>✕</button>
            </div>
            <div className="modal-list">
              {list.map((s) => (
                <div
                  key={s.id}
                  className={`session-item${session?.id === s.id ? " active" : ""}`}
                  onClick={() => {
                    selectSession(s.id);
                    setAllSessionsOpen(false);
                  }}
                >
                  <div className="session-title">{s.title}</div>
                  <div className="session-meta">
                    {new Date(s.updatedAt).toLocaleString()} · {s.msgs.length} msgs
                  </div>
                  <button
                    className="session-del"
                    title="Delete session"
                    onClick={(e) => {
                      e.stopPropagation();
                      deleteSession(s.id);
                    }}
                  >
                    ✕
                  </button>
                </div>
              ))}
              {!list.length && <div className="empty-note">Nothing yet.</div>}
            </div>
          </div>
        </div>
      )}
      {showSettings && (
        <SettingsModal
          settings={settings}
          onClose={() => setShowSettings(false)}
          onSave={async (s) => {
            saveSettings(s);
            setSettings(s);
            setShowSettings(false);
          }}
        />
      )}
    </div>
  );
}

// ─── interactive visuals gallery ───────────────────────────────────────────
// Finished ```widget blocks are no longer painted inline: each becomes an
// entry in the right-hand "Interactive Visuals" pane. New widgets replace the
// view; learners page back through older ones. Keys must match MessageContent
// traceId#${blockIndex} so chat cards and pane entries address the same item.

export type VisualEntry = {
  key: string;
  block: Extract<Block, { kind: "widget" }>;
  title: string;
  ts: number;
  /**
   * Set when a web tool was used earlier in the session and this widget's
   * visible text shares ZERO vocabulary with the lesson topic (issue #1 gap
   * 3). A flag for the owner, never a block — legitimate lessons drift
   * vocabulary too.
   */
  topicFlag?: { shared: number; widgetTokens: number };
};

export function visualTitle(html: string, _n?: number): string {
  const raw =
    /<title[^>]*>([^<]{2,})<\/title>/i.exec(html)?.[1] ??
    /<h1[^>]*>([\s\S]{2,400}?)<\/h1>/i.exec(html)?.[1] ??
    "";
  const clean = raw.replace(/<[^>]*>/g, "").replace(/\s+/g, " ").trim().slice(0, 64);
  return clean || "untitled visual";
}

export function deriveVisuals(msgs: Msg[]): VisualEntry[] {
  const out: VisualEntry[] = [];
  // Topic model for the consistency check: content words from everything the
  // learner said plus every curriculum block emitted so far. A widget built
  // after web tools should share at least one of these tokens.
  const topic = new Set<string>();
  let sawWebTool = false;
  for (const m of msgs) {
    if (m.role === "user") {
      for (const p of m.parts) {
        if (p.type === "text") for (const t of tokenizeTopics(p.text)) topic.add(t);
        // tool_use turns are assistant-side; tool_result text is web data —
        // never feed it into the topic model (that would poison the check).
      }
    }
    for (const p of m.parts) {
      if (p.type === "tool_use" && (p.name === "web_search" || p.name === "fetch_page"))
        sawWebTool = true;
    }
    if (m.role !== "assistant") continue;
    const text = m.parts
      .filter((p) => p.type === "text")
      .map((p) => (p as { text: string }).text)
      .join("");
    parseAssistantBlocks(text).forEach((b, i) => {
      if (b.kind === "curriculum" && b.parsed) {
        for (const s of b.parsed.steps) {
          for (const t of tokenizeTopics(`${s.title} ${s.why ?? ""}`)) topic.add(t);
        }
        for (const t of tokenizeTopics(b.parsed.title)) topic.add(t);
      }
      if (b.kind === "widget" && !b.open && b.content.length > 200) {
        const entry: VisualEntry = {
          key: `${m.meta?.ts ?? i}#${i}`,
          block: b,
          title: visualTitle(b.content, out.length + 1),
          ts: m.meta?.ts ?? 0,
        };
        if (sawWebTool) {
          const chk = widgetTopicCheck(b.content, topic);
          if (!chk.ok) entry.topicFlag = { shared: chk.shared, widgetTokens: chk.widgetTokens };
        }
        out.push(entry);
      }
    });
  }
  return out;
}

const clampN = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

/** Tooltip for the ⚠ off-topic marker on a visual card (issue #1 gap 3). */
function topicFlagTitle(flag?: { shared: number; widgetTokens: number }): string {
  if (!flag) return "";
  return (
    `Topic check: this visual shares none of its ${flag.widgetTokens} content words ` +
    `with the lesson so far. Flagged for review — it still opens normally. ` +
    `Often means the lesson drifted; sometimes means poisoned web content steered the widget.`
  );
}

/**
 * Provenance on tool chips (issue #1 gap 4): "📄 read en.wikipedia.org"
 * instead of a bare "read a page", so the learner/owner can see where the
 * content the tutor used came from. Best-effort parse — chips never break.
 */
function toolChipArgs(t: { name: string; argsJson: string }): Record<string, unknown> {
  try {
    const a = JSON.parse(t.argsJson || "{}");
    return a && typeof a === "object" ? (a as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}
function toolChipLabel(t: { name: string; argsJson: string }): string {
  if (t.name === "web_search") return "🔎 searched the web";
  const u = toolChipArgs(t).url;
  if (typeof u === "string" && /^https?:\/\//i.test(u)) {
    try {
      return `📄 read ${new URL(u).hostname}`;
    } catch {
      /* fall through to generic */
    }
  }
  return "📄 read a page";
}
function toolChipTitle(t: { name: string; argsJson: string }): string {
  if (t.name === "web_search") {
    const q = toolChipArgs(t).query;
    return typeof q === "string" && q ? `Searched the web for: ${q}` : "Searched the web";
  }
  const u = toolChipArgs(t).url;
  return typeof u === "string" && u ? `Read this page: ${u}` : "Read a web page";
}

function loadLayout(): { sw: number; rw: number } {
  try {
    const v = JSON.parse(localStorage.getItem("tme.layout.v1") || "");
    return { sw: clampN(Number(v.sw) || 250, 180, 420), rw: clampN(Number(v.rw) || 460, 340, 820) };
  } catch {
    return { sw: 250, rw: 460 };
  }
}

// ─── message rendering ─────────────────────────────────────────────────────

function absorbCurricula(s: Session, fromIdx: number) {
  const fresh: Curriculum[] = [];
  for (const m of s.msgs.slice(fromIdx)) {
    if (m.role !== "assistant") continue;
    for (const p of m.parts) {
      if (p.type !== "text") continue;
      for (const b of parseAssistantBlocks(p.text))
        if (b.kind === "curriculum" && b.parsed) fresh.push(b.parsed);
    }
  }
  if (fresh.length) s.curricula = mergeCurricula(s.curricula, fresh);
}

function MessageView({
  m,
  onConfuse,
  canConfuse,
  onOpenVisual,
  ordinalBase = 0,
  topicFlags = {},
}: {
  m: Msg;
  onConfuse: () => void;
  canConfuse: boolean;
  onOpenVisual?: (key: string) => void;
  ordinalBase?: number;
  topicFlags?: Record<string, { shared: number; widgetTokens: number }>;
}) {
  if (m.role === "user") {
    const isTool = (m.parts ?? []).every((p) => p.type === "tool_result");
    if (isTool) return null;
    const text = m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");
    if (m.meta?.kind === "confusion")
      return (
        <div className="msg user confusion">
          <span className="confused-pill">🤔 I'm confused here</span>
          <span className="confusion-ctx">{text.replace(/^\[CONFUSED\].*?:|^\[CONFUSED\]/, "").slice(0, 120)}</span>
        </div>
      );
    return (
      <div className="msg user">
        <div className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(text) }} />
      </div>
    );
  }

  const text = m.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("");
  const tools = m.parts.filter((p) => p.type === "tool_use") as Extract<Msg["parts"][number], { type: "tool_use" }>[];

  return (
    <div className="msg assistant">
      {tools.length > 0 && (
        <div className="tool-chips">
          {tools.map((t) => (
            <span key={t.id} className="tool-chip" title={toolChipTitle(t)}>
              {toolChipLabel(t)}
            </span>
          ))}
        </div>
      )}
      <MessageContent text={text} traceId={String(m.meta?.ts ?? 0)} onOpenVisual={onOpenVisual} ordinalBase={ordinalBase} topicFlags={topicFlags} />
      {text.trim().length > 40 && (
        <button className="confuse-btn" onClick={onConfuse} disabled={!canConfuse} title="Flag confusion — the tutor will diagnose the gap and build a side-curriculum">
          🤔 I'm confused
        </button>
      )}
    </div>
  );
}

function MessageContent({
  text,
  traceId = "stream",
  onOpenVisual,
  ordinalBase = 0,
  topicFlags = {},
}: {
  text: string;
  traceId?: string;
  onOpenVisual?: (key: string) => void;
  ordinalBase?: number;
  topicFlags?: Record<string, { shared: number; widgetTokens: number }>;
}) {
  const blocks = useMemo(() => parseAssistantBlocks(text), [text]);
  let widgetSeen = 0;
  return (
    <>
      {blocks.map((b, i) => {
        if (b.kind === "text")
          return <div key={i} className="md" dangerouslySetInnerHTML={{ __html: renderMarkdown(b.content) }} />;
        if (b.kind === "widget") {
          // Painted in the Interactive Visuals pane; the chat keeps a pointer.
          if (traceId === "stream" || b.open)
            return (
              <div key={i} className="visual-card building">
                🎛 Bringing up an interactive visual…
              </div>
            );
          const key = `${traceId}#${i}`;
          if (b.content.length <= 200)
            // A fence that arrived empty (e.g. the model echoed a history
            // placeholder). The pane skips these by the same rule — showing a
            // card that opens nothing is worse than admitting it.
            return (
              <div key={i} className="tool-status">
                ⚠️ That visual came out empty — ask for a fresh version.
              </div>
            );
          const ord = ordinalBase + (widgetSeen += 1);
          const title = visualTitle(b.content, ord);
          return (
            <button key={i} className="visual-card" onClick={() => onOpenVisual?.(key)}>
              🎛 <strong>Visual {ord}:</strong> {title}
              {topicFlags[`${traceId}#${i}`] ? (
                <span className="visual-flag" title={topicFlagTitle(topicFlags[`${traceId}#${i}`])}>
                  ⚠ off-topic?
                </span>
              ) : null}
              <span className="visual-card-go">Open →</span>
            </button>
          );
        }
        if (b.parsed) return <CurriculumChip key={i} c={b.parsed} />;
        if (b.open) return <div key={i} className="tool-status">🗺️ Updating roadmap…</div>;
        return null;
      })}
    </>
  );
}

function CurriculumChip({ c }: { c: Curriculum }) {
  const done = c.steps.filter((s) => s.status === "done").length;
  return (
    <div className="curriculum-chip">
      🗺️ Roadmap updated — <b>{c.title}</b> · {done}/{c.steps.length} steps done
    </div>
  );
}

const STATUS_ICON: Record<string, string> = { done: "✓", active: "▶", remediation: "◆", todo: "○" };

function CurriculumCard({ c }: { c: Curriculum }) {
  const done = c.steps.filter((s) => s.status === "done").length;
  const main = c.steps.filter((s) => !s.parent);
  const sides = c.steps.filter((s) => s.parent);
  return (
    <div className="curr-card">
      <div className="curr-title">{c.title}</div>
      {c.learner && <div className="curr-learner">{c.learner}</div>}
      <div className="curr-progress">
        <div className="curr-progress-bar" style={{ width: `${(done / Math.max(1, c.steps.length)) * 100}%` }} />
      </div>
      <div className="curr-steps">
        {main.map((s) => (
          <div key={s.id} className={`curr-step ${s.status}`}>
            <span className="curr-icon">{STATUS_ICON[s.status]}</span> {s.title}
            {s.why && <div className="curr-why">{s.why}</div>}
            {sides
              .filter((x) => x.parent === s.id)
              .map((x) => (
                <div key={x.id} className={`curr-step remediation side`}>
                  <span className="curr-icon">◆</span> {x.title}
                </div>
              ))}
          </div>
        ))}
        {sides.filter((x) => !main.some((s) => s.id === x.parent)).map((x) => (
          <div key={x.id} className="curr-step remediation">
            <span className="curr-icon">◆</span> {x.title}
          </div>
        ))}
      </div>
    </div>
  );
}

// ─── composer & settings ───────────────────────────────────────────────────

function Composer({
  fresh,
  value,
  onChange,
  onSend,
  busy,
  onStop,
}: {
  fresh: boolean;
  value: string;
  onChange: (v: string) => void;
  onSend: () => void;
  busy: boolean;
  onStop: () => void;
}) {
  // rows-based height under the app's CSS zoom rounded 1px short and gave the
  // box phantom scrollbars even when empty (user screenshot). Grow to content,
  // capped by CSS max-height; overflow hidden is the belt.
  const taRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = taRef.current;
    if (!el) return;
    el.style.height = "0px";
    el.style.height = Math.max(22, Math.min(170, el.scrollHeight)) + "px";
  }, [value]);
  return (
    <div className="composer">
      <div className="composer-inner">
      <textarea
        ref={taRef}
        rows={1}
        placeholder={fresh ? "Tell me what you want to learn…" : "Answer here…"}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            onSend();
          }
        }}
      />
      {busy ? (
        <button className="btn stop" onClick={onStop}>
          ◼ Stop
        </button>
      ) : (
        <button className="btn send" onClick={onSend} disabled={!value.trim()}>
          ↑
        </button>
      )}
      </div>
    </div>
  );
}

function SettingsModal({
  settings,
  onClose,
  onSave,
}: {
  settings: Settings;
  onClose: () => void;
  onSave: (s: Settings) => void;
}) {
  const [s, setS] = useState<Settings>({ ...settings });
  const [key, setKey] = useState("");
  const [traceDir, setTraceDir] = useState("");
  useEffect(() => {
    if (isTauri) tauriTraceDir().then(setTraceDir).catch(() => {});
  }, []);
  const [keyDirty, setKeyDirty] = useState(false);
  const [probe, setProbe] = useState<{ busy: boolean; ok: boolean; msg: string } | null>(null);
  const [modelIds, setModelIds] = useState<string[]>([]);
  useEffect(() => {
    getApiKey(settings).then(setKey);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const extraText = useMemo(() => JSON.stringify(settings.extraBody ?? {}, null, 0), [settings]);
  const [extra, setExtra] = useState(extraText);

  async function testEndpoint() {
    setProbe({ busy: true, ok: false, msg: "Testing connection…" });
    try {
      const apiKey = keyDirty ? key : await getApiKey(s);
      const ids = await listModels({ kind: s.kind, baseUrl: s.baseUrl, apiKey });
      setModelIds(ids);
      setProbe({ busy: false, ok: true, msg: `✓ ${ids.length} model${ids.length === 1 ? "" : "s"}: ${ids.slice(0, 3).join(", ")}${ids.length > 3 ? "…" : ""}` });
      if (!s.model || !ids.includes(s.model)) setS((p) => ({ ...p, model: ids[0] }));
    } catch (e) {
      setProbe({ busy: false, ok: false, msg: `✗ ${e instanceof Error ? e.message : String(e)}` });
    }
  }

  return (
    <div className="modal-bg" onClick={onClose}>
      <div className="modal" onClick={(e) => e.stopPropagation()}>
        <h2>Model settings</h2>
        <label>
          Preset
          <select
            onChange={(e) => {
              const p = PRESETS[e.target.value];
              if (p) setS({ ...p, temperature: s.temperature, maxTokens: s.maxTokens, extraBody: s.extraBody });
            }}
            defaultValue=""
          >
            <option value="" disabled>
              choose…
            </option>
            <option value="anthropic">Anthropic (Claude)</option>
            <option value="openai">OpenAI (ChatGPT)</option>
            <option value="ollama">Ollama (local)</option>
            <option value="custom">Custom OpenAI-compatible</option>
          </select>
        </label>
        <label>
          Wire
          <select value={s.kind} onChange={(e) => setS({ ...s, kind: e.target.value as Settings["kind"] })}>
            <option value="anthropic">Anthropic Messages API</option>
            <option value="openai">OpenAI-compatible Chat Completions</option>
          </select>
        </label>
        <label>
          Base URL
          <input value={s.baseUrl} onChange={(e) => setS({ ...s, baseUrl: e.target.value })} placeholder="https://api.openai.com/v1" />
        </label>
        <div className="probe-row">
          <button className="btn ghost" disabled={probe?.busy} onClick={testEndpoint}>
            {probe?.busy ? "Testing…" : "Test & load models"}
          </button>
          {probe && !probe.busy && <span className={probe.ok ? "probe-ok" : "probe-err"}>{probe.msg}</span>}
        </div>
        <label>
          Model
          <input
            value={s.model}
            onChange={(e) => setS({ ...s, model: e.target.value })}
            placeholder={modelIds.length ? "pick from the list or type…" : "claude-sonnet-4-5 / gpt-4o / qwen3:4b"}
            list="model-ids"
          />
          <datalist id="model-ids">
            {modelIds.map((id) => (
              <option key={id} value={id} />
            ))}
          </datalist>
        </label>
        <label>
          API key
          <input
            type="password"
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setKeyDirty(true);
            }}
            placeholder="stored in this browser's localStorage for now"
          />
        </label>
        <label>
          Extra request body (JSON)
          <input value={extra} onChange={(e) => setExtra(e.target.value)} placeholder='{"think": false}' />
        </label>
        <label>
          Search/fetch API base (blank = same origin)
          <input value={s.apiBase} onChange={(e) => setS({ ...s, apiBase: e.target.value })} placeholder="http://localhost:5199" />
        </label>
        <div className="key-warning">
          {isTauri
            ? "🔒 Keys are stored in an encrypted vault (XChaCha20-Poly1305, file mode 0600) inside app data — never plaintext on disk, never a system prompt or hang."
            : "🔒 Browser dev build stores keys in localStorage. Desktop uses the encrypted vault (see docs/ARCHITECTURE.md); mobile will use Keychain/Keystore via the SecretStore driver."}
        </div>
        {isTauri && (
          <div className="key-warning">
            📜 Debug traces (JSONL: model I/O + widget events; oldest pruned past 100 MiB):{" "}
            {traceDir ? (
              <>
                <code style={{ fontSize: 11, wordBreak: "break-all" }}>{traceDir}</code>{" "}
                <button onClick={() => void tauriTraceReveal().catch(() => {})}>Show in folder</button>
              </>
            ) : (
              "…"
            )}
          </div>
        )}
        <div className="modal-actions">
          <button className="btn ghost" onClick={onClose}>
            Cancel
          </button>
          <button
            className="btn"
            onClick={async () => {
              let extraBody: Record<string, unknown> | undefined;
              try {
                const p = JSON.parse(extra || "{}");
                if (Object.keys(p).length) extraBody = p;
              } catch {
                /* ignore malformed, keep previous */
              }
              const next = { ...s, extraBody };
              if (keyDirty) await setApiKey(next, key);
              onSave(next);
            }}
          >
            Save
          </button>
        </div>
      </div>
    </div>
  );
}
