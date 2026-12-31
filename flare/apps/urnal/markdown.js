// Markdown to HTML converter ported from journal-app/markdown_to_html.py.
// Kept behavior-compatible with the Python implementation, including its
// quirks (header markers stay in the output, list processing, tables, etc.).

function makeGuid() {
  if (globalThis.crypto && typeof globalThis.crypto.randomUUID === 'function') {
    return globalThis.crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (char) => {
    const random = (Math.random() * 16) | 0;
    const value = char === 'x' ? random : (random & 0x3) | 0x8;
    return value.toString(16);
  });
}

function replaceAllText(text, search, replacement) {
  if (!search) {
    return text;
  }
  return text.split(search).join(replacement);
}

function expandTabs(text, tabSize) {
  let result = '';
  let column = 0;
  for (const char of text) {
    if (char === '\t') {
      const spaces = tabSize - (column % tabSize);
      result += ' '.repeat(spaces);
      column += spaces;
    } else {
      result += char;
      column += 1;
    }
  }
  return result;
}

function stripPipes(text) {
  return text.replace(/^\|+/, '').replace(/\|+$/, '');
}

const ROMAN_VALUES = {
  i: 1,
  v: 5,
  x: 10,
  l: 50,
  c: 100,
  d: 500,
  m: 1000
};

export class MarkdownToHtmlConverter {
  constructor() {
    this.code_block_pattern = /```([\p{L}\p{N}_+]+)?\n([\s\S]*?)```/gu;
    this.inline_code_pattern = /`([^`]+)`/g;
    this.header_pattern = /^(#{1,6})\s+(.+)/gm;
    this.bold_pattern = /\*\*(.+?)\*\*/g;
    this.italic_pattern = /\*(.+?)\*/g;
    this.strikethrough_pattern = /~~(.+?)~~/g;
    this.link_pattern = /\[(.+?)\]\((.+?)\)/g;
    this.image_pattern = /!\[(.*?)\]\((.+?)\)/g;
    this.table_pattern = /^\|(.+?)\|\n\|(?:\s*:?-+:?\s*\|)+\n((?:\|.+?\|\n)+)/gm;

    this.code_blocks = new Map();
    this.tables = new Map();
  }

  convert(markdown) {
    let html = markdown;

    // Extract code blocks
    html = html.replace(this.code_block_pattern, (_match, language, code) => {
      const guid = makeGuid();
      this.code_blocks.set(guid, {
        language: language ? language : 'plaintext',
        code
      });
      return guid;
    });

    // Extract inline code
    html = html.replace(this.inline_code_pattern, (_match, code) => {
      const guid = makeGuid();
      this.code_blocks.set(guid, code);
      return guid;
    });

    // Extract tables
    html = html.replace(this.table_pattern, (match) => {
      const guid = makeGuid();
      this.tables.set(guid, match);
      return guid;
    });

    // Process headers
    html = html.replace(
      this.header_pattern,
      (match) => `<b style="display: block" class="header">${match}</b>`
    );

    // Inline formatting
    html = html.replace(this.bold_pattern, '<strong>$1</strong>');
    html = html.replace(this.italic_pattern, '<em>$1</em>');
    html = html.replace(this.strikethrough_pattern, '<del>$1</del>');

    // Images
    html = html.replace(this.image_pattern, '<img src="$2" alt="$1" />');

    // Links
    html = html.replace(this.link_pattern, '<a href="$2">$1</a>');

    // Process all lists together
    html = this._replaceLists(html);

    // Wrap paragraphs
    html = this._wrapParagraphs(html);

    // Restore code blocks and inline code
    for (const [guid, content] of this.code_blocks) {
      if (typeof content === 'object' && content !== null) {
        html = replaceAllText(
          html,
          guid,
          this._wrapCodeBlock(content.language, content.code)
        );
      } else {
        html = replaceAllText(html, guid, `<code>${this._escapeHtml(content)}</code>`);
      }
    }

    // Restore tables
    for (const [guid, rawTable] of this.tables) {
      let table = rawTable;
      for (const [codeGuid, content] of this.code_blocks) {
        if (typeof content === 'object' && content !== null) {
          table = replaceAllText(
            table,
            codeGuid,
            this._wrapCodeBlock(content.language, content.code)
          );
        } else {
          table = replaceAllText(table, codeGuid, `<code>${this._escapeHtml(content)}</code>`);
        }
      }
      html = replaceAllText(html, guid, this._renderTable(table));
    }

    return html;
  }

  _wrapCodeBlock(language, code) {
    const escapedCode = this._escapeHtml(code);
    return `<pre><code class="codeblock language-${language}">${escapedCode}</code></pre>`;
  }

  // ---------------------------------------------------------
  // List processing
  // ---------------------------------------------------------

  _parseListMarker(line) {
    const match = line.match(/^([ \t]*)(?:(\d+|[A-Za-z]+)\.\s+|([-*+])\s+)(.*)$/);
    if (!match) {
      return null;
    }

    const indentation = expandTabs(match[1], 4);
    const indent = indentation.length;

    const numberMarker = match[2];
    const unorderedMarker = match[3];
    const content = match[4];

    if (unorderedMarker) {
      return { indent, tag: 'ul', style: null, start: null, content };
    }

    if (/^[0-9]+$/.test(numberMarker)) {
      return { indent, tag: 'ol', style: '1', start: Number.parseInt(numberMarker, 10), content };
    }

    const marker = numberMarker;
    const isUpper = marker === marker.toUpperCase();
    let style;
    let start;

    if (marker.length > 1 && /^[ivxlcdm]+$/i.test(marker)) {
      style = isUpper ? 'I' : 'i';
      start = this._romanToInt(marker);
    } else {
      style = isUpper ? 'A' : 'a';
      start = this._alphaToInt(marker);
    }

    return { indent, tag: 'ol', style, start, content };
  }

  _alphaToInt(marker) {
    let result = 0;
    for (const char of marker.toLowerCase()) {
      result = result * 26 + (char.charCodeAt(0) - 97) + 1;
    }
    return result;
  }

  _romanToInt(marker) {
    const lower = marker.toLowerCase();
    let result = 0;
    for (let i = 0; i < lower.length; i += 1) {
      const value = ROMAN_VALUES[lower[i]];
      if (i + 1 < lower.length && value < ROMAN_VALUES[lower[i + 1]]) {
        result -= value;
      } else {
        result += value;
      }
    }
    return result;
  }

  _openList(result, tag, style, start) {
    if (tag === 'ul') {
      result.push('<ul>');
      return;
    }

    let attributes = '';
    if (style && style !== '1') {
      attributes += ` type="${style}"`;
    }
    if (start && start !== 1) {
      attributes += ` start="${start}"`;
    }
    result.push(`<ol${attributes}>`);
  }

  _replaceLists(text) {
    const lines = text.split('\n');
    const result = [];
    const stack = [];

    const closeItem = () => {
      if (stack.length > 0 && stack[stack.length - 1].item_open) {
        result.push('</li>');
        stack[stack.length - 1].item_open = false;
      }
    };

    const closeLevel = () => {
      closeItem();
      const level = stack.pop();
      result.push(level.tag === 'ol' ? '</ol>' : '</ul>');
    };

    for (const line of lines) {
      const parsed = this._parseListMarker(line);

      if (parsed === null) {
        while (stack.length > 0) {
          closeLevel();
        }
        result.push(line);
        continue;
      }

      const { indent, tag, style, start, content } = parsed;

      while (stack.length > 0 && indent < stack[stack.length - 1].indent) {
        closeLevel();
      }

      if (stack.length > 0 && indent === stack[stack.length - 1].indent) {
        if (stack[stack.length - 1].tag !== tag || stack[stack.length - 1].style !== style) {
          closeLevel();
        }
      }

      if (stack.length === 0 || indent > stack[stack.length - 1].indent) {
        if (stack.length > 0) {
          if (!stack[stack.length - 1].item_open) {
            result.push('<li>');
            stack[stack.length - 1].item_open = true;
          }
        }

        this._openList(result, tag, style, start);
        stack.push({ indent, tag, style, item_open: false });
      }

      closeItem();
      result.push(`<li>${content}`);
      stack[stack.length - 1].item_open = true;
    }

    while (stack.length > 0) {
      closeLevel();
    }

    return result.join('\n');
  }

  // ---------------------------------------------------------
  // Tables
  // ---------------------------------------------------------

  _renderTable(rawTable) {
    const lines = rawTable.split('\n');
    const headers = stripPipes(lines[0].trim())
      .split('|')
      .map((header) => header.trim());
    const rows = lines.slice(2).filter((line) => line.trim());

    const thead = '<thead><tr>'
      + headers.map((header) => `<th>${this._formatInline(header)}</th>`).join('')
      + '</tr></thead>';

    let tbody = '<tbody>';
    for (const row of rows) {
      const columns = stripPipes(row.trim())
        .split('|')
        .map((column) => column.trim());
      tbody += '<tr>'
        + columns.map((column) => `<td>${this._formatInline(column)}</td>`).join('')
        + '</tr>';
    }
    tbody += '</tbody>';

    return `<table>${thead}${tbody}</table>`;
  }

  _formatInline(text) {
    let result = text;
    result = result.replace(this.bold_pattern, '<strong>$1</strong>');
    result = result.replace(this.italic_pattern, '<em>$1</em>');
    result = result.replace(this.strikethrough_pattern, '<del>$1</del>');
    result = result.replace(this.image_pattern, '<img src="$2" alt="$1" />');
    result = result.replace(this.link_pattern, '<a href="$2">$1</a>');
    return result;
  }

  // ---------------------------------------------------------
  // Paragraphs and escaping
  // ---------------------------------------------------------

  _wrapParagraphs(html) {
    const lines = html.split('\n');
    let insideParagraph = false;
    const result = [];

    for (const line of lines) {
      if (!line.trim()) {
        if (insideParagraph) {
          result.push('</p>');
          insideParagraph = false;
        }
      } else {
        if (!insideParagraph) {
          result.push('<p>');
          insideParagraph = true;
        }
        result.push(line);
      }
    }

    if (insideParagraph) {
      result.push('</p>');
    }

    return result.join('\n');
  }

  _escapeHtml(text) {
    return text
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
}

export function convertMarkdown(markdown) {
  return new MarkdownToHtmlConverter().convert(markdown);
}
