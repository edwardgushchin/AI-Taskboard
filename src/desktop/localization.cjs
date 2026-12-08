(function (root) {
  const names = { en: "English", es: "Español", de: "Deutsch", ja: "日本語", fr: "Français", pt: "Português", ru: "Русский", it: "Italiano", nl: "Nederlands", pl: "Polski" };
  const catalogs = typeof module === "object" ? Object.fromEntries(Object.keys(names).map(id => [id, require("./locales/" + id + ".json")])) : {};
  const formatters = new Map(Object.keys(names).map(id => [id, {}]));
  let locale = "en", preference = "system";
  let errorRules;
  function resolve(preferred = []) {
    for (const value of preferred) {
      try { const base = new Intl.Locale(String(value).replaceAll("_", "-")).language; if (Object.hasOwn(names, base)) return base; } catch {}
    }
    return "en";
  }
  function select(value, preferred = []) {
    if (value !== "system" && !Object.hasOwn(names, value)) throw new Error("Unsupported application language");
    preference = value; locale = value === "system" ? resolve(preferred) : value;
  }
  function install(state) {
    if (state.messages) {
      if (typeof module !== "object" && locale !== "en" && locale !== state.locale) delete catalogs[locale];
      catalogs.en = state.english; catalogs[state.locale] = state.messages;
      errorRules = undefined;
    }
    locale = state.locale; preference = state.preference;
  }
  function state() { return { locale, preference, messages: catalogs[locale], english: catalogs.en }; }
  function text(key, parameters = {}, language = locale) {
    let value = catalogs[language]?.[key] || catalogs.en?.[key];
    if (!value) throw new Error("Unknown application message: " + key);
    const formats = formatters.get(language) ?? {};
    if (typeof value === "object") {
      const rules = formats.plurals ??= new Intl.PluralRules(language);
      value = value[rules.select(parameters.count)] || value.other;
    }
    return value.replace(/\{([a-zA-Z0-9_]+)\}/g, (_, name) => {
      if (!Object.hasOwn(parameters, name)) throw new Error("Missing message parameter: " + key + "." + name);
      const parameter = parameters[name];
      if (typeof parameter !== "number") return String(parameter);
      const numbers = formats.numbers ??= new Intl.NumberFormat(language);
      return numbers.format(parameter);
    });
  }
  function buildErrorRules() {
    const rules = [];
    let literals;
    for (const [key, value] of Object.entries(catalogs.en ?? {})) {
      if (!key.startsWith("errors.") || typeof value !== "string") continue;
      // A pattern can also match a later literal. Keep contiguous literals together in catalog order.
      if (!/\{p\d+\}/.test(value)) {
        if (!literals) { literals = new Map(); rules.push(literals); }
        if (!literals.has(value)) literals.set(value, key);
        continue;
      }
      literals = undefined;
      const names = [];
      const pattern = value.split(/(\{p\d+\})/).map(part => {
        if (/^\{p\d+\}$/.test(part)) { names.push(part.slice(1, -1)); return "([\\s\\S]*?)"; }
        return part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
      }).join("");
      rules.push({ key, names, pattern: new RegExp("^" + pattern + "$", "u") });
    }
    return rules;
  }
  function errorText(message) {
    if (typeof message !== "string") return message;
    errorRules ??= buildErrorRules();
    for (const rule of errorRules) {
      if (rule instanceof Map) {
        const key = rule.get(message);
        if (key) return text(key);
      } else {
        const match = rule.pattern.exec(message);
        if (match) return text(rule.key, Object.fromEntries(rule.names.map((name, index) => [name, match[index + 1]])));
      }
    }
    return message;
  }
  const api = { errorText, names, resolve, select, install, state, text, get locale() { return locale; }, catalogs };
  if (typeof module === "object") module.exports = api; else root.taskboardLocalization = api;
})(globalThis);
