// Stand-in for marked (ESM only, jest here cannot load it). Used through moduleNameMapper in jest.config.js.
// Only what src/util/index.ts calls: marked.marked(text). Plain escape, no markdown rendering.
const escape = (text) => String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const marked = (text) => `<p>${escape(text)}</p>\n`
module.exports = { marked, default: { marked }, __esModule: true }
