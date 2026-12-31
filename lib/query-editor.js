const etch = require("@lumine-code/etch");
const { dom } = etch;
const { TextBuffer } = require("lumine");
const { statementAtSource, checkQueryLength } = require("./sql-source");

const SQL_GRAMMAR_SCOPE = "source.sql";

class QueryEditor {
  constructor({ text = "", ...props }) {
    this.props = props;
    etch.initialize(this);
    this.editor = lumine.workspace.buildTextEditor({
      softWrapped: true,
      autoHeight: false,
      lineNumberGutterVisible: false,
      placeholderText: "SELECT * FROM …",
    });
    this.editor.element.classList.add("sqlite-view-query-input");
    this.editor.element.setAttribute("input", "");
    this.applyGrammar();
    this.text = text;
    this.editor.setText(TextBuffer.createTextSnapshot(text));
    this.element.appendChild(this.editor.element);
    this.changeDisposable = this.editor.getBuffer().onDidChangeText(() => {
      this.text = this.editor.getBuffer().getTextSnapshot();
      this.props.onDidChange?.(this.text);
    });
  }

  update({ text, ...props }) {
    this.props = props;
    // Grid updates feed the editor its own immutable query. Only an external
    // replacement needs conversion or a content comparison.
    if (text !== undefined && text !== this.text) {
      const source = TextBuffer.createTextSnapshot(text);
      if (!source.equals(this.editor.getBuffer().getTextSnapshot())) this.editor.setText(source);
      else this.text = text;
    }
    return Promise.resolve();
  }

  getStatementSource({ signal } = {}) {
    const buffer = this.editor.getBuffer();
    const range = this.editor.getSelectedBufferRange();
    if (!range.isEmpty()) {
      checkQueryLength(buffer.getTextLengthInRange(range));
      const selected = buffer.getTextInRange(range);
      if (/\S/.test(selected)) return selected;
    }
    const index = buffer.characterIndexForPosition(this.editor.getCursorBufferPosition());
    const source = buffer.getTextSnapshot();
    if (source.length <= 65536) return this.props.statementAt(source.toString(), index);
    const revision = buffer.getTextRevision();
    return statementAtSource(source, index, {
      signal,
      isCurrent: () =>
        !this.destroyed &&
        buffer.getTextRevision() === revision &&
        this.editor.getSelectedBufferRange().isEqual(range),
    });
  }

  applyGrammar() {
    if (!this.editor || this.destroyed) return false;
    const assigned = lumine.grammars.assignLanguageMode(this.editor.getBuffer(), SQL_GRAMMAR_SCOPE);
    if (assigned) {
      this.grammarDisposable?.dispose();
      this.grammarDisposable = null;
    } else if (!this.grammarDisposable) {
      this.grammarDisposable = lumine.grammars.onDidAddGrammar((grammar) => {
        if (grammar.scopeName === SQL_GRAMMAR_SCOPE) this.applyGrammar();
      });
    }
    return assigned;
  }

  focus() {
    this.editor.element.focus({ preventScroll: true });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.grammarDisposable?.dispose();
    this.grammarDisposable = null;
    this.changeDisposable?.dispose();
    this.editor?.destroy();
    return etch.destroy(this);
  }

  render() {
    return dom("div", { className: "sqlite-view-query-editor" });
  }
}

module.exports = QueryEditor;
