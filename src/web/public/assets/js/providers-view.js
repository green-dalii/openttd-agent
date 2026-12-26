/* Providers page — Alpine view model.
 *
 * 职责: 把"选 provider/model、看凭据状态、确认最终生效配置"的**推导**集中为可测逻辑：
 *   凭据面板该说什么、生效配置表的每一行、保存按钮是否可以按、哪些 provider 已就绪。
 *   模板只做声明式渲染。
 *
 * 为什么这样分层（docs/FRONTEND.md §3.4 阶段 4）:
 *   凭据面板的分支最多（env 变量 / 已存 key / 需要 OAuth / 完全没配），而且它决定了
 *   用户下一步做什么。原来这些分支散在 `renderAuth()` 里直接写 DOM，无法单测。
 *   抽成纯推导后，"什么情况下该显示什么"可以被完整锁住。
 *
 * 事实来源: docs/DASHBOARD-API.md §6（/api/llm 与 catalog 形状）、§6.3（env key 探测）。
 * 禁止:
 *   - 在此发请求（页面组件负责 IO）。
 *   - **渲染或回传任何密钥明文**：本文件只处理"有没有 key"这一事实，不保存 key 值。
 */
"use strict";
(function () {
  const U = window.UI;

  /**
   * Create the Providers view model.
   */
  function create() {
    return {
      /* ------------------------------ state ------------------------------ */
      providers: [],
      models: [],
      providerId: "",
      model: "",
      custom: false,
      /**
       * What was selected in catalog mode, remembered while Custom mode is active.
       *
       * 为什么需要它:切换模式时如果不分开存,自定义端点会**继承目录 Provider 的 id**
       * (实测把 `{"source":"custom","providerId":"deepseek"}` 写进了 llm.json ——
       * 一条把凭据归错主的混合记录)。
       */
      lastCatalogProvider: "",
      lastCatalogModel: "",
      modelsLoading: false,
      /** Custom-endpoint form fields (also the "effective config" preview). */
      form: { baseUrl: "", api: "openai-completions", model: "", key: "" },
      /** Catalog-mode key input (never echoed back). */
      catalogKey: "",
      msg: { text: "", kind: "" },
      catalogError: "",
      loadWarning: "",

      /* --------------------------- catalog stats --------------------------- */
      providerCount() {
        return this.providers.length;
      },

      /** Providers that can be used right now (env key or stored credential). */
      readyProviders() {
        return this.providers.filter((p) => p.auth && p.auth.configured);
      },

      /** Compact label for the header: "3 / 39". */
      readyCount() {
        return `${this.readyProviders().length} / ${this.providers.length}`;
      },

      /** What the header shows as the current selection. */
      selectionLabel() {
        const model = this.custom ? this.form.model.trim() : this.model;
        if (!this.providerId) return "—";
        return model ? `${this.providerId} / ${model}` : this.providerId;
      },

      /* ------------------------------ panels ------------------------------ */
      catalogFieldsVisible() {
        return !this.custom;
      },
      customFieldsVisible() {
        return this.custom;
      },

      /** The currently selected catalog provider, if any. */
      currentProvider() {
        return this.providers.find((p) => p.id === this.providerId);
      },

      /**
       * What the credentials panel should say.
       *
       * Each branch answers a different question ("can I use this as-is?", "do I
       * need to do something?"), which is why it is computed here rather than
       * branched in the template.
       */
      authPanel() {
        const p = this.currentProvider();
        if (!this.providerId) {
          return {
            badge: "", badgeCls: "",
            hint: "Pick a provider first — a key already in your environment is detected automatically.",
            placeholder: "paste a key",
          };
        }
        const auth = (p && p.auth) || {};
        if (auth.configured && auth.source === "env") {
          return {
            badge: "ready — no action needed", badgeCls: "ok",
            hint:
              `This machine already has ${auth.envVar || "the key"} set, so the agent can use ` +
              `${this.providerId} right away. Only paste a key below if you want this app to use a different one.`,
            placeholder: "(optional) override for this app only",
            envVar: auth.envVar || "",
          };
        }
        if (auth.configured) {
          return {
            badge: "key stored", badgeCls: "ok",
            hint: "A key is stored locally. Leave the field blank when saving to keep it.",
            placeholder: "(stored — leave blank to keep)",
          };
        }
        if (p && p.hint) {
          return {
            badge: "cloud / OAuth", badgeCls: "warn",
            hint: p.hint,
            placeholder: "paste a token if this provider accepts one",
          };
        }
        if (p && p.envKeys && p.envKeys.length) {
          return {
            badge: "needs a key", badgeCls: "bad",
            hint: `No key found. Either export ${p.envKeys.join(" or ")} in your shell, or paste one below.`,
            placeholder: "paste API key",
            envKeys: p.envKeys,
          };
        }
        return {
          badge: "needs a key", badgeCls: "bad",
          hint: "No key found for this provider — paste one below.",
          placeholder: "paste API key",
        };
      },

      /**
       * Does this provider still need a key?
       *
       * 「key 是 provider 级事实，模型列表是用 key 换来的」⇒ 缺 key 时模型选择器
       * 不可用（而不是给一个空下拉让用户猜）。
       */
      needsKey() {
        if (this.custom) return false;
        if (!this.providerId) return false;
        // authPanel() already separates the branches: "needs a key" (bad) vs
        // "key stored" / "ready — no action needed" (ok) vs "cloud / OAuth" (warn,
        // the key is optional there).
        return this.authPanel().badgeCls === "bad";
      },

      /** The model picker is gated on the credential. */
      modelSelectDisabled() {
        return this.needsKey();
      },

      /** Why the model picker is disabled — never silent (MEMORY B8). */
      modelGateHint() {
        if (!this.modelSelectDisabled()) return "";
        return (
          "This provider's model list is fetched with the API key — save the key above first, " +
          "then the models appear here."
        );
      },

      /** "Save key" is meaningful only with a provider and a typed key. */
      canSaveKey() {
        if (this.custom) return false;
        if (!this.providerId) return false;
        return String(this.catalogKey || "").trim().length > 0;
      },

      /** Why "Save key" is disabled — never silent. */
      keySaveHint() {
        if (this.canSaveKey()) return "";
        if (this.custom) return "A custom endpoint carries its own key in the form below.";
        if (!this.providerId) return "Pick a provider first.";
        if (this.authPanel().badgeCls === "ok") {
          return "Key already stored — enter a new one only to replace it.";
        }
        return U.term("provider.key.pasteToSave", "Paste the API key to enable saving it.");
      },

      /** The solved model object, for the context-window line. */
      currentModel() {
        return this.models.find((x) => x.id === this.model);
      },

      /** The "what will actually be used" table. */
      effectiveRows() {
        const p = this.currentProvider();
        const m = this.currentModel();
        const model = this.custom ? this.form.model.trim() : this.model;
        const auth = (p && p.auth) || {};
        const authText = this.custom
          ? this.form.key.trim()
            ? "key from this form"
            : "no key (server may not need one)"
          : auth.source === "env"
            ? `environment (${auth.envVar || "env"})`
            : auth.configured
              ? "stored credential"
              : "not configured — set a key";
        return [
          ["Mode", this.custom ? "custom OpenAI-compatible endpoint" : "pi-ai built-in provider"],
          ["Provider", this.providerId || "—"],
          ["Model", model || "—"],
          ["API", this.custom ? this.form.api : (m && m.api) || "—"],
          ["Base URL", this.custom ? this.form.baseUrl.trim() || "—" : (p && p.baseUrl) || "(provider default)"],
          ["Context", m ? U.term("provider.context.window", "{0} in / {1} out").replace("{0}", U.fmtTok(m.contextWindow)).replace("{1}", U.fmtTok(m.maxTokens)) : "—"],
          ["Auth", authText],
        ];
      },

      /**
       * Whether Save can be pressed.
       *
       * Mirrors what the server will accept, so the button cannot invite a save
       * that is bound to fail.
       */
      saveReady() {
        if (this.custom) {
          return Boolean(this.form.baseUrl.trim() && this.form.model.trim());
        }
        return Boolean(this.providerId && this.model);
      },

      /**
       * Switch between built-in catalog and a custom endpoint.
       *
       * Keeps the two selections separate in both directions: a catalog provider id
       * must never leak into a custom record, and switching back must not silently
       * drop what the user had chosen.
       */
      setMode(mode) {
        const wantCustom = mode === "custom";
        if (wantCustom === this.custom) return;
        if (wantCustom) {
          this.lastCatalogProvider = this.providerId;
          this.lastCatalogModel = this.model;
          // Cleared on purpose: saveBody() falls back to "custom-endpoint".
          this.providerId = "";
        } else {
          this.providerId = this.lastCatalogProvider || "";
          this.model = this.lastCatalogModel || "";
        }
        this.custom = wantCustom;
        // The selects are x-show'd, so just refresh their labels.
        if (this.provCbx) this.provCbx.refresh();
        if (this.modelCbx) this.modelCbx.refresh();
      },

      /**
       * Why Save is unavailable right now, or "" when it is available.
       *
       * 为什么必须有这个:早先的按钮只在 `saveReady()` 为假时 `disabled`,而 CSS 没有给
       * `:disabled` 任何样式——于是它看起来完全可点。用户点下去**什么都没发生**
       * (不发请求、不报错、不提示),然后刷新页面发现配置没变,
       * 只能得出"保存坏了"的结论。**沉默的禁用按钮等于一个 bug。**
       *
       * 每个分支都必须说清楚**下一步该做什么**,而不只是否定。
       */
      saveHint() {
        if (this.saveReady()) return "";
        if (this.custom) {
          if (!this.form.baseUrl.trim()) return "Enter the endpoint base URL to enable saving.";
          if (!this.form.model.trim()) return "Enter a model name to enable saving.";
          return "Fill in the endpoint details to enable saving.";
        }
        if (!this.providerId) return "Pick a provider to enable saving.";
        if (!this.model) return "Pick a model — the provider changed, so the model must be chosen again.";
        return "Complete the selection to enable saving.";
      },

      /** Whether a stored key can be cleared (needs a selected provider). */
      canClearKey() {
        if (!this.providerId) return false;
        return !this.custom;
      },

      /** "Why are there no models?" — a loading vs empty distinction. */
      modelPlaceholder() {
        if (this.modelsLoading) return "Loading models…";
        if (!this.providerId) return "Pick a provider first";
        if (!this.models.length) return "No models listed for this provider";
        return "Search models…";
      },

      /** The request body for Save, built in one place so it can be asserted. */
      saveBody() {
        if (this.custom) {
          const body = {
            source: "custom",
            providerId: this.providerId || "custom-endpoint",
            model: this.form.model.trim(),
            api: this.form.api,
            baseUrl: this.form.baseUrl.trim(),
            // An empty string explicitly clears a previously stored custom key.
            apiKey: this.form.key.trim(),
          };
          return body;
        }
        const body = { source: "catalog", providerId: this.providerId, model: this.model };
        const key = this.catalogKey.trim();
        // Blank means "keep whatever is stored", so omit the field entirely.
        if (key) body.apiKey = key;
        return body;
      },

      /** Options for the provider combobox (search across id + apis + env keys). */
      providerOptions() {
        const rank = (p) => {
          if (p.auth && p.auth.configured) return 0;
          if (p.hint) return 2;
          return 1;
        };
        const groupOf = (p) => {
          if (p.auth && p.auth.configured) return "Ready now";
          if (p.hint) return "Needs cloud/OAuth credentials";
          return "Needs an API key";
        };
        return this.providers
          .slice()
          .sort((a, b) => rank(a) - rank(b) || String(a.id).localeCompare(String(b.id)))
          .map((p) => ({
            id: p.id,
            group: groupOf(p),
            search: `${p.id} ${(p.apis || []).join(" ")} ${p.envKeys ? p.envKeys.join(" ") : ""}`,
            sub: this.providerSub(p),
          }));
      },

      /** Secondary line on a provider option: why you can / cannot use it. */
      providerSub(p) {
        const bits = [`${U.fmtInt(p.modelCount)} models`, (p.apis || []).join(", ")];
        if (p.auth && p.auth.source === "env" && p.auth.envVar) bits.push(`env ${p.auth.envVar}`);
        else if (p.auth && p.auth.configured) bits.push("stored key");
        return bits.filter(Boolean).join(" · ");
      },

      /** Options for the model combobox. */
      modelOptions() {
        return this.models.map((m) => {
          const bits = [];
          // Say it in the row itself: a live-only model's limits are borrowed from a
          // sibling and its price is unknown, so it is not the same kind of entry.
          if (m.source === "live") bits.push("live · price unknown");
          if (m.contextWindow) bits.push(`${U.fmtTok(m.contextWindow)} ctx`);
          return {
            id: m.id,
            search: `${m.id} ${m.name || ""} ${m.api || ""}`,
            sub: bits.join(" · "),
          };
        });
      },

      /**
       * The reasons a refresh did not work, **as the server gave them**.
       *
       * B5: the server sends `{code, message, hint}` per reason, so the page
       * draws them instead of reverse-engineering intent from a sentence with a
       * regex (the old `refreshHint()` guessed "401" out of free text, and the
       * same 401 read differently on three pages). The hint is the server's
       * canonical wording for that code - one wording, everywhere.
       */
      refreshProblems(problems) {
        const list = Array.isArray(problems) ? problems : [];
        return list
          .filter((p) => p && typeof p === "object")
          .map((p) => ({
            code: String(p.code || ""),
            message: String(p.message || ""),
            hint: String(p.hint || ""),
          }));
      },

      /**
       * One line about where the model list came from (never blank).
       *
       * **带数字的句子必须走占位符模板**（2026-12-09 真机：中文界面里显示
       * "10 models · 7 newer than this build's snapshot"）—— 整串匹配永远翻不了，
       * 因为数字每分钟都不同 ⇒ 句子按 id 查一个带 `{0}` 的模板，数字自己填进去。
       */
      modelsFreshness() {
        const n = (this.models || []).length;
        const live = (this.models || []).filter((m) => m && m.source === "live").length;
        if (!n) return this.modelsLoading ? "loading…" : U.term("provider.models.loading", "loading…");
        // The count and the noun are **two placeholders**: English needs the
        // singular for one model ("1 model"), and a template that hard-codes
        // "models" would say "1 models".
        // **名词也要翻**（2026-12-13 真机）：模板翻了而名词没翻 ⇒ 中文界面里
        // 出现「10 models · 其中 7 个比这个构建的快照新」（中英混排）。
        const noun = U.term(
          n === 1 ? "provider.models.count.one" : "provider.models.count.many",
          n === 1 ? "model" : "models",
        );
        if (live) {
          return U.term("provider.models.freshness.live", "{0} {1} · {2} newer than this build's snapshot")
            .replace("{0}", String(n))
            .replace("{1}", noun)
            .replace("{2}", String(live));
        }
        return U.term("provider.models.freshness.snapshot", "{0} {1} from this build's snapshot (pi-ai)")
          .replace("{0}", String(n))
          .replace("{1}", noun);
      },

      /** Message setter (single place, so kind/class cannot drift). */
      setMsg(text, kind) {
        this.msg = { text: text || "", kind: kind || "" };
      },
    };
  }

  window.ProvidersView = { create: create };
})();
