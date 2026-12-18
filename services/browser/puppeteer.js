// Зберігаємо доступ до Main World для Facebook runtime без автоматичного Runtime.enable.
process.env.REBROWSER_PATCHES_RUNTIME_FIX_MODE = "addBinding";

// Завантажуємо бібліотеку після налаштування патча для GUI та ручних сценаріїв.
const { default: puppeteer } = await import("rebrowser-puppeteer-core");

export default puppeteer;
