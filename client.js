// dsh-watch-video, browser half: the plugin's own page in the Settings menu.
//
// Two things live here:
// - "Video input": the permission switch that lets individual models be
//   marked video-capable when their backend does not declare `video` in the
//   model's input modalities, plus one toggle per advertised model.
// - "Speech recognition": the SenseVoice readiness the watch_video tool uses
//   for audio, with the same download the dictation feature performs. The
//   download is NOT reimplemented: this page calls the Host's speech Remote
//   (`ctx.remote.speech.prepare`), whose Host-owned preparation task already
//   verifies checksums and joins a download another surface started, so the
//   models land once, in ~/.dsh/speech-to-text/sensevoice.
//
// Plain JS in DSH's module wrapper, so the package needs no build step: React
// and the UI primitives come from the shell's module table.
window.__ModuleLoader__.load({
  id: "dsh-watch-video",
  factory: (require) => {
    var module = { exports: {} };
    const React = require("react");
    const h = React.createElement;

    const ENTRY_ID = "watch-video";
    const SECTION_ID = "watch-video";
    const STYLE_ID = "dsh-watch-video-settings";

    // Optional: the host ships the primitives package; if a deployment does
    // not, the page still renders with plain controls.
    let primitives = {};
    try { primitives = require("@deepseek-ai/dsh-client-ui-primitives/client"); }
    catch (_subpath) {
      try { primitives = require("@deepseek-ai/dsh-client-ui-primitives"); } catch (_root) { primitives = {}; }
    }
    const Switch = primitives.Switch;
    const Button = primitives.Button;
    const StateDot = primitives.StateDot;

    const EMPTY_SPEECH = { catalog: null, connected: false, error: null };

    const CSS = `
.dwv-settings { display: flex; flex-direction: column; gap: 16px; padding: 4px 0 24px; }
.dwv-card { display: flex; flex-direction: column; gap: 12px; padding: 16px; border: 0.5px solid var(--dsw-alias-border-l2); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-2); }
.dwv-title { margin: 0; font-size: 14px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dwv-row { display: flex; align-items: flex-start; justify-content: space-between; gap: 16px; }
.dwv-row + .dwv-row { padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dwv-text { display: flex; flex-direction: column; gap: 3px; min-width: 0; }
.dwv-label { font-size: 13px; font-weight: 500; color: var(--dsw-alias-label-primary); }
.dwv-desc { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.dwv-status { display: flex; align-items: center; gap: 8px; font-size: 13px; color: var(--dsw-alias-label-primary); }
.dwv-metric { font-size: 12px; color: var(--dsw-alias-label-secondary); }
.dwv-progress { width: 100%; height: 6px; accent-color: var(--dsw-alias-brand-primary); }
.dwv-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.dwv-select { padding: 4px 8px; border: 0.5px solid var(--dsw-alias-border-l4); border-radius: var(--dsw-radius-md); background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-primary); font: inherit; }
.dwv-error { margin: 0; font-size: 12px; color: var(--dsw-alias-state-error-primary); }
.dwv-note { margin: 0; font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); }
.dwv-badge { padding: 1px 6px; border-radius: 999px; font-size: 11px; background: var(--dsw-alias-bg-layer-3); color: var(--dsw-alias-label-secondary); }
.dwv-toggle { flex: 0 0 auto; padding-top: 2px; }
.dwv-models { display: flex; flex-direction: column; gap: 10px; padding-top: 12px; border-top: 0.5px solid var(--dsw-alias-border-l2); }
.dwv-origin { display: flex; flex-direction: column; gap: 6px; }
.dwv-origin-title { display: flex; align-items: baseline; gap: 8px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-primary); }
.dwv-model { display: flex; align-items: center; gap: 8px; padding: 4px 0; font-size: 13px; color: var(--dsw-alias-label-primary); cursor: pointer; }
.dwv-model[data-disabled="true"] { cursor: default; opacity: 0.85; }
.dwv-model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
`;

    function installStyles() {
      if (typeof document === "undefined") return;
      if (document.getElementById(STYLE_ID) !== null) return;
      const style = document.createElement("style");
      style.id = STYLE_ID;
      style.textContent = CSS;
      document.head.appendChild(style);
    }

    /** Subscribe a component to a ConfigForm's accepted snapshots. */
    function useForm(form) {
      const [snap, setSnap] = React.useState(() => form.getSnapshot());
      React.useEffect(() => {
        setSnap(form.getSnapshot());
        return form.subscribe(() => { setSnap(form.getSnapshot()); });
      }, [form]);
      return snap;
    }

    /** Subscribe a component to the shared speech readiness store. */
    function useSpeech(slot) {
      const [snap, setSnap] = React.useState(() => slot.getSnapshot());
      React.useEffect(() => {
        setSnap(slot.getSnapshot());
        return slot.subscribe(() => { setSnap(slot.getSnapshot()); });
      }, [slot]);
      return snap;
    }

    /**
     * The raw model lists each configured origin advertises, read from the
     * plugin's own route. Refetched when the settings revision changes, so a
     * just-ticked model shows up as forced without a page reload.
     */
    function useOriginModels(revision) {
      const [state, setState] = React.useState({ status: "loading", origins: [], allowed: false, error: null });
      React.useEffect(() => {
        let cancelled = false;
        const controller = typeof AbortController === "function" ? new AbortController() : undefined;
        setState((previous) => ({ ...previous, status: "loading" }));
        fetch("api/watch-video/models", {
          method: "GET",
          headers: { accept: "application/json" },
          credentials: "same-origin",
          signal: controller === undefined ? undefined : controller.signal,
        })
          .then(async (response) => {
            const body = await response.json().catch(() => null);
            if (cancelled) return;
            if (!response.ok || body?.ok !== true) {
              setState({ status: "error", origins: [], allowed: false, error: body?.error ?? `HTTP ${response.status}` });
              return;
            }
            setState({
              status: "ready",
              origins: body.value?.origins ?? [],
              allowed: body.value?.allowed === true,
              error: null,
            });
          })
          .catch((failure) => {
            if (cancelled) return;
            setState({
              status: "error",
              origins: [],
              allowed: false,
              error: failure instanceof Error ? failure.message : String(failure),
            });
          });
        return () => {
          cancelled = true;
          if (controller !== undefined) controller.abort();
        };
      }, [revision]);
      return state;
    }

    /** One Host readiness mirror over the speech Remote, shared by every render of the page. */
    function createSpeechReadiness(remote) {
      let state = EMPTY_SPEECH;
      const listeners = new Set();
      let stream;
      let disposed = false;
      const publish = (next) => {
        state = next;
        for (const listener of listeners) { try { listener(); } catch (_listenerError) { /* one bad listener must not stop the rest */ } }
      };
      const fail = (error) => { publish({ ...state, connected: false, error: String(error?.message ?? error) }); };
      try {
        stream = remote.$stream({
          name: "Watch video speech readiness",
          open: (signal) => remote.speech.follow(signal),
          ended: () => new Error("speech readiness stream ended"),
          carrierFailed: fail,
        });
      } catch (error) {
        fail(error);
        stream = undefined;
      }
      if (stream !== undefined) {
        void (async () => {
          try {
            for await (const item of stream) {
              if (disposed) break;
              publish({ catalog: item.value, connected: true, error: null });
              item.accept();
            }
          } catch (error) { if (!disposed) fail(error); }
        })();
      }
      return {
        getSnapshot: () => state,
        subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
        dispose: () => {
          disposed = true;
          listeners.clear();
          try { stream?.dispose(); } catch (_disposeError) { /* already closed */ }
        },
      };
    }

    function megabytes(bytes) { return (bytes / 1_000_000).toFixed(1); }

    function preparationTone(state) {
      if (state.phase === "ready" || state.phase === "standby") return "done";
      if (state.phase === "failed") return "error";
      if (state.phase === "unprepared" || state.phase === "cancelled" || state.phase === "unavailable") return "idle";
      return "ongoing";
    }

    function preparationText(state) {
      switch (state.phase) {
        case "ready":
        case "standby": return "Models installed";
        case "unprepared": return "Models not downloaded yet";
        case "cancelled": return "Download cancelled";
        case "unavailable": return state.reason === "sign-in-required" ? "Sign-in required" : "Unavailable in this deployment";
        case "downloading": return `Downloading ${state.resource}`;
        case "checking": return "Checking models…";
        case "loading": return "Loading the recognizer…";
        case "waking": return "Waking the recognizer…";
        case "cancelling": return "Cancelling…";
        case "failed": return `Failed: ${state.message}`;
        default: return "Unknown state";
      }
    }

    function DownloadProgress({ state }) {
      if (state.phase !== "downloading" || state.totalBytes === undefined) return null;
      const percent = state.totalBytes === 0 ? 0 : Math.floor(state.completedBytes / state.totalBytes * 100);
      return h("div", { style: { display: "flex", flexDirection: "column", gap: 4 } },
        h("progress", { className: "dwv-progress", "aria-label": "Model download progress", value: state.completedBytes, max: state.totalBytes }),
        h("span", { className: "dwv-metric", role: "status" },
          `${megabytes(state.completedBytes)} MB of ${megabytes(state.totalBytes)} MB · ${percent}%`),
      );
    }

    function DownloadFailure({ state }) {
      const failure = state.download;
      if (failure === undefined) return null;
      return h("p", { className: "dwv-metric" },
        `Source ${failure.source} · ${failure.reason}${failure.status === undefined ? "" : ` (HTTP ${failure.status})`}`);
    }

    /** The plugin's settings page. */
    function WatchVideoSettings({ form }) {
      const snap = useForm(form);
      const readiness = useSpeech(speechSlot);
      const models = useOriginModels(snap.revision);
      const [busy, setBusy] = React.useState(false);
      const [error, setError] = React.useState("");
      const [source, setSource] = React.useState("");

      const catalog = readiness.catalog;
      const providers = catalog?.providers ?? [];
      const provider = providers.find((entry) => entry.id === "sensevoice-local")
        ?? providers.find((entry) => String(entry.id).includes("sensevoice"))
        ?? (catalog === null ? undefined : providers.find((entry) => entry.id === catalog.selection.providerId));
      const sources = provider?.downloadSources ?? [];
      const selectedSource = sources.includes(source) ? source : sources.length === 1 ? sources[0] : "";
      const ready = snap.status === "ready";
      const value = snap.value ?? {};
      const forceVideo = value.video?.force === true;
      const hideOnOrigin = value.video?.hideOnOrigin !== false;
      const forceModels = Array.isArray(value.video?.forceModels) ? value.video.forceModels : [];
      const allowed = forceVideo || models.allowed === true;
      const transcribe = value.transcribeAudio !== false;

      const write = React.useCallback(async (action, failureText) => {
        setBusy(true); setError("");
        try {
          const accepted = await action();
          if (accepted === false) setError(`${failureText} The Host refused the change.`);
        } catch (failure) {
          setError(`${failureText} ${failure instanceof Error ? failure.message : String(failure)}`);
        } finally { setBusy(false); }
      }, []);

      const toggleForce = (next) => {
        void write(() => form.mutate([{ op: "set", path: ["video", "force"], value: next }]), "Could not save the force-video setting.");
      };
      const toggleHideOnOrigin = (next) => {
        void write(
          () => form.mutate([{ op: "set", path: ["video", "hideOnOrigin"], value: next }]),
          "Could not save the model-listing setting.",
        );
      };
      const toggleModel = (key, next) => {
        const nextList = next
          ? [...forceModels.filter((entry) => entry !== key), key]
          : forceModels.filter((entry) => entry !== key);
        void write(
          () => form.mutate([{ op: "set", path: ["video", "forceModels"], value: nextList }]),
          "Could not save the model list.",
        );
      };
      const toggleTranscribe = (next) => {
        void write(() => form.set("transcribeAudio", next), "Could not save the transcription setting.");
      };
      const prepare = () => {
        if (speechFace === null || provider === undefined) return;
        void write(() => {
          speechFace.prepare(provider.id, selectedSource === "" ? undefined : { downloadSource: selectedSource });
        }, "Could not start the download.");
      };
      const cancelPrepare = () => {
        if (speechFace === null || provider === undefined) return;
        void write(() => speechFace.cancel(provider.id), "Could not cancel the download.");
      };

      const canPrepare = provider !== undefined && ["unprepared", "cancelled", "failed"].includes(provider.preparation.phase);
      const preparing = provider !== undefined && preparationTone(provider.preparation) === "ongoing";
      const switchControl = Switch !== undefined
        ? (checked, onChange, label, disabled) => h(Switch, { checked, onChange, label, disabled })
        : (checked, onChange, label, disabled) => h("input", {
          type: "checkbox", checked, "aria-label": label, disabled,
          onChange: (event) => { onChange(event.target.checked); },
        });

      return h("div", { className: "dwv-settings" },
        h("section", { className: "dwv-card", "aria-labelledby": "dwv-video-title" },
          h("h2", { className: "dwv-title", id: "dwv-video-title" }, "Video input"),
          h("div", { className: "dwv-row" },
            h("div", { className: "dwv-text" },
              h("span", { className: "dwv-label", id: "dwv-force-label" }, "Allow forcing video mode"),
              h("span", { className: "dwv-desc" },
                "Let you mark individual models below as video-capable even when their backend does not declare " +
                "video input. It does not force video on by itself — tick the specific models that accept video " +
                "parts once this is on."),
            ),
            h("div", { className: "dwv-toggle" }, switchControl(forceVideo, toggleForce, "Allow forcing video mode", !ready || busy)),
          ),
          h("div", { className: "dwv-row" },
            h("div", { className: "dwv-text" },
              h("span", { className: "dwv-label", id: "dwv-hide-label" }, "Hide video-compatible models on their origin provider"),
              h("span", { className: "dwv-desc" },
                "Show a model only inside Video Compatible Models, not again in the group of the provider it was " +
                "fetched from. A provider whose every model would be hidden leaves the model selector entirely. " +
                "This only changes the picker — a session already using a hidden model still sends."),
            ),
            h("div", { className: "dwv-toggle" }, switchControl(hideOnOrigin, toggleHideOnOrigin, "Hide video-compatible models on their origin provider", !ready || busy)),
          ),
          h("div", { className: "dwv-models", role: "group", "aria-labelledby": "dwv-models-title" },
            h("span", { className: "dwv-label", id: "dwv-models-title" }, "Models"),
            h("span", { className: "dwv-desc" },
              "One toggle per model the configured origins advertise. Models whose backend already declares video " +
              "are marked automatic and need no tick. Ticking another model treats it as video-capable so it " +
              "appears in Video Compatible Models; that is only possible while “Allow forcing video mode” is on."),
            models.status === "loading"
              ? h("p", { className: "dwv-note" }, "Reading the models each origin advertises…")
              : models.status === "error"
                ? h("p", { className: "dwv-note" }, `Could not read the origin model lists: ${models.error}`)
                : models.origins.length === 0
                  ? h("p", { className: "dwv-note" }, "The configured origins advertise no models.")
                  : models.origins.map((origin) => h("div", {
                    className: "dwv-origin",
                    key: `${origin.provider ?? ""}@${origin.baseURL}`,
                  },
                    h("div", { className: "dwv-origin-title" },
                      h("span", null, origin.provider ?? origin.baseURL),
                      origin.provider === null ? null : h("span", { className: "dwv-metric" }, origin.baseURL)),
                    origin.models.length === 0
                      ? h("p", { className: "dwv-note" }, "This origin advertises no models.")
                      : origin.models.map((model) => {
                        const automatic = model.video === true;
                        const forced = allowed && model.forced === true;
                        const checked = automatic || forced;
                        const disabled = automatic || !ready || busy || !allowed;
                        const label = `${origin.provider ?? origin.baseURL}: ${model.name}`;
                        return h("div", {
                          className: "dwv-model",
                          key: model.key,
                          "data-disabled": disabled ? "true" : "false",
                          onClick: () => {
                            if (disabled) return;
                            toggleModel(model.key, !model.forced);
                          },
                        },
                          h("span", { className: "dwv-toggle", onClick: (event) => { event.stopPropagation(); } },
                            switchControl(checked, (next) => { toggleModel(model.key, next); }, label, disabled)),
                          h("span", { className: "dwv-model-name", title: model.id }, model.name),
                          automatic ? h("span", { className: "dwv-badge" }, "auto") : null,
                          forced ? h("span", { className: "dwv-badge" }, "forced") : null,
                        );
                      })),
                  ),
          ),
          ready ? null : h("p", { className: "dwv-note" },
            snap.status === "loading"
              ? "Loading the plugin's saved settings…"
              : "This Host does not expose this plugin's configuration, so the escape hatch cannot be changed here."),
        ),
        h("section", { className: "dwv-card", "aria-labelledby": "dwv-speech-title" },
          h("h2", { className: "dwv-title", id: "dwv-speech-title" }, "Speech recognition"),
          h("div", { className: "dwv-row" },
            h("div", { className: "dwv-text" },
              h("span", { className: "dwv-label" }, "Transcribe audio"),
              h("span", { className: "dwv-desc" },
                "Give the model a local SenseVoice transcript of the video's audio. Providers receive text and image only, " +
                "so without this the model cannot hear the video. Each call can still opt out with transcribe=false."),
            ),
            h("div", { className: "dwv-toggle" }, switchControl(transcribe, toggleTranscribe, "Transcribe audio", !ready || busy)),
          ),
          h("div", { className: "dwv-row", style: { flexDirection: "column", alignItems: "stretch" } },
            h("div", { className: "dwv-status" },
              provider === undefined || StateDot === undefined
                ? h("span", { className: "dwv-metric", "aria-hidden": "true" }, "•")
                : h(StateDot, { state: preparationTone(provider.preparation), size: 16, appearance: "step" }),
              h("span", null,
                readiness.error !== null && !readiness.connected
                  ? `Speech service unavailable: ${readiness.error}`
                  : provider === undefined
                    ? (catalog === null ? "Connecting to the speech service…" : "No SenseVoice provider in this deployment")
                    : preparationText(provider.preparation)),
              provider !== undefined && provider.location === "host-local"
                ? h("span", { className: "dwv-badge" }, "local")
                : null,
            ),
            provider === undefined ? null : h(DownloadProgress, { state: provider.preparation }),
            provider !== undefined && provider.preparation.phase === "failed"
              ? h(DownloadFailure, { state: provider.preparation })
              : null,
            provider !== undefined && provider.preparation.phase === "unprepared" && provider.setupEstimate !== undefined
              ? h("p", { className: "dwv-note" },
                `About ${(provider.setupEstimate.recommendedDiskBytes / 1_000_000_000).toFixed(1)} GB on disk, ` +
                `${(provider.setupEstimate.expectedMemoryBytes / 1_000_000_000).toFixed(1)} GB of memory, ` +
                `${provider.setupEstimate.minimumMinutes}–${provider.setupEstimate.maximumMinutes} minutes.`)
              : null,
            canPrepare && sources.length > 0
              ? h("div", { className: "dwv-actions" },
                h("select", {
                  className: "dwv-select", "aria-label": "Download source", value: selectedSource,
                  disabled: !readiness.connected || busy || sources.length === 1,
                  onChange: (event) => { setSource(event.target.value); },
                },
                sources.length > 1 ? h("option", { value: "" }, "Choose automatically") : null,
                sources.map((origin) => h("option", { key: origin, value: origin },
                  origin === "https://huggingface.co" ? "Hugging Face"
                    : origin === "https://hf-mirror.com" ? "Hugging Face mirror" : origin)),
                ),
                h("span", { className: "dwv-metric" },
                  selectedSource === "" ? "The Host probes both origins and downloads from the fastest." : "Only this origin is used."),
              )
              : null,
            h("div", { className: "dwv-actions" },
              canPrepare
                ? h(Button === undefined ? "button" : Button, {
                  variant: "outline", size: "sm", disabled: !readiness.connected || busy,
                  onClick: prepare,
                }, provider.preparation.phase === "unprepared" ? "Download models" : "Retry download")
                : null,
              preparing
                ? h(Button === undefined ? "button" : Button, {
                  variant: "ghost", size: "sm", disabled: !readiness.connected || busy || provider.preparation.phase === "cancelling",
                  onClick: cancelPrepare,
                }, "Cancel download")
                : null,
            ),
            h("p", { className: "dwv-note" },
              "Uses the same verified SenseVoice models as DSH dictation, so a download started in either place " +
              "is shared and never fetched twice."),
            error === "" ? null : h("p", { className: "dwv-error", role: "alert" }, error),
          ),
        ),
      );
    }

    // Filled by apply(); the component reads them through closures.
    let speechFace = null;

    // Stable indirection: the speech Remote becomes available after the page
    // mounts (voice input is an optional deployment), so the page subscribes
    // to this slot once and the slot forwards whatever store exists.
    const speechSlot = {
      current: null,
      listeners: new Set(),
      getSnapshot() { return this.current === null ? EMPTY_SPEECH : this.current.getSnapshot(); },
      subscribe(listener) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
      },
      notify() {
        for (const listener of this.listeners) { try { listener(); } catch (_listenerError) { /* one bad listener must not stop the rest */ } }
      },
      attach(store) {
        this.current = store;
        store.subscribe(() => { this.notify(); });
        this.notify();
      },
    };

    function apply(ctx) {
      installStyles();
      // The speech Remote belongs to the voice-input deployment; its absence
      // must not stop the page (the video section still works).
      ctx.inject(["remote", "remote.speech"], (scope) => {
        const store = createSpeechReadiness(scope.remote);
        speechSlot.attach(store);
        speechFace = {
          prepare: (providerId, options) => scope.remote.speech.prepare(providerId, options),
          cancel: (providerId) => scope.remote.speech.cancelPreparation(providerId),
        };
        ctx.effect(() => () => store.dispose(), "watch-video: speech readiness");
      });
      // The form is owned by the settings provider and shared by every
      // consumer, so this page must not dispose it.
      const form = ctx.configForms.get(ENTRY_ID);
      const SettingsPage = (props) => h(WatchVideoSettings, { ...props, form });
      ctx.slots.inject("settings.section", () => ctx.slots.register({
        name: "settings.section", id: SECTION_ID, order: 60,
        label: () => "Watch Video",
      }, SettingsPage));
    }

    module.exports.inject = ["slots", "configForms"];
    module.exports.apply = apply;
    return module.exports;
  },
});
