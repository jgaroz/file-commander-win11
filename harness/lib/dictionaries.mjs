// Loads the application's own dictionaries (src/i18n.ts) into Node, so that
// tests look texts up by key instead of hard-coding one language.
Object.defineProperty(globalThis, "localStorage", {
  configurable: true,
  value: { getItem: () => null, setItem: () => {} },
});

const { dictionaries } = await import("../../src/i18n.ts");

export { dictionaries };

export const translator = (lang) => (key, params = {}) => {
  const text = dictionaries[lang][key];
  if (text === undefined) throw new Error(`unknown text key: ${key}`);
  return text.replace(/\{(\w+)\}/g, (match, name) => (name in params ? String(params[name]) : match));
};
