import { fs } from '/libs/flare/fs.js';
import { MarkdownToHtmlConverter } from '/apps/urnal/markdown.js';

const JOURNAL_ROOT = '/home/journal';
const POSTS_DIR = {
  private: JOURNAL_ROOT + '/private',
  public: JOURNAL_ROOT + '/public'
};
const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December'
];
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SHORT_MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

let renderToken = 0;
let scrollToFooterAfterRender = false;

window.addEventListener('hashchange', () => {
  void handleRouteChange();
});

if (document.readyState === 'loading') {
  window.addEventListener('DOMContentLoaded', () => {
    void handleRouteChange();
  }, { once: true });
} else {
  void handleRouteChange();
}

function parseRoute() {
  let routeString;
  if (location.hash.startsWith('#/')) {
    routeString = location.hash.slice(1);
  } else {
    routeString = '/' + location.search;
  }

  const queryIndex = routeString.indexOf('?');
  let path = queryIndex === -1 ? routeString : routeString.slice(0, queryIndex);
  const queryString = queryIndex === -1 ? '' : routeString.slice(queryIndex + 1);
  if (!path.startsWith('/')) {
    path = '/' + path;
  }
  if (path.length > 1) {
    path = path.replace(/\/+$/, '');
  }

  const segments = path
    .split('/')
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch (_error) {
        return segment;
      }
    });
  const params = new URLSearchParams(queryString);

  if (segments.length === 0) {
    return { view: 'index', params };
  }
  if (segments.length === 1 && segments[0] === 'new') {
    return { view: 'editor', params };
  }
  if (segments.length === 3 && segments[0] === 'p') {
    return { view: 'month', year: segments[1], month: segments[2], params };
  }
  return { view: 'notfound', params };
}

function resolveBlogId(params) {
  const raw = params.get('blog_id');
  if (!raw) {
    return 'private';
  }
  if (Object.prototype.hasOwnProperty.call(POSTS_DIR, raw)) {
    return raw;
  }
  return null;
}

async function handleRouteChange() {
  const token = ++renderToken;
  const route = parseRoute();

  try {
    if (route.view === 'index') {
      await renderIndex(route, token);
    } else if (route.view === 'month') {
      await renderMonth(route, token);
    } else if (route.view === 'editor') {
      renderEditor(route, token);
    } else {
      renderMessage('Not found');
    }
  } catch (error) {
    if (token !== renderToken) {
      return;
    }
    renderMessage(describeError(error));
  }
}

function describeError(error) {
  if (!error) {
    return 'Unknown error';
  }
  return error.message || String(error);
}

function renderMessage(message) {
  document.body.textContent = message;
}

function normalizeNewlines(text) {
  return text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

function buildIndexLink(blogId) {
  return `#/?blog_id=${encodeURIComponent(blogId)}`;
}

function buildMonthLink(blogId, year, month) {
  return `#/p/${encodeURIComponent(year)}/${encodeURIComponent(month)}?blog_id=${encodeURIComponent(blogId)}`;
}

function buildNav() {
  return `<nav>
  Nav: <a href="${buildIndexLink('private')}">[home private]</a> | <a href="${buildIndexLink('public')}">[home PUBLIC]</a>
</nav>`;
}

async function renderIndex(route, token) {
  const blogId = resolveBlogId(route.params);
  if (!blogId) {
    renderMessage('Missing blog_id parameter');
    return;
  }

  const names = await fs.promises.readdir(POSTS_DIR[blogId]);
  if (token !== renderToken) {
    return;
  }

  const paths = names
    .filter((name) => name.endsWith('.txt'))
    .map((name) => name.replaceAll('.txt', '').split(' '));

  const yearsSet = new Set();
  const exactKeys = new Set();
  for (const path of paths) {
    if (path.length > 1) {
      yearsSet.add(path[1]);
      if (path.length === 2) {
        exactKeys.add(path[0] + '\n' + path[1]);
      }
    }
  }

  const years = Array.from(yearsSet).sort().reverse();

  let content = "<div id='dates'>\n";
  for (const year of years) {
    content += `<h4>${year}</h4>\n`;
    const links = [];
    for (const month of MONTHS) {
      if (exactKeys.has(month + '\n' + year)) {
        links.push(`<li><a href="${buildMonthLink(blogId, year, month)}">${month}</a></li>`);
      }
    }
    content += '<ul>\n' + links.join('\n') + '</ul>';
  }
  content += '\n</div>';

  document.body.innerHTML = buildNav()
    + '\n' + content
    + '\n<a href="#/new"><div id="newPostFloatingLink">[+]</div></a>';
}

async function readPosts(filePath) {
  let text;
  try {
    text = await fs.promises.readFile(filePath, { encoding: 'utf8' });
  } catch (error) {
    if (error && error.code === 'ENOENT') {
      return null;
    }
    if (/no such file/i.test(String(error && error.message ? error.message : ''))) {
      return null;
    }
    throw error;
  }

  return normalizeNewlines(text).split('\n--\n');
}

async function renderMonth(route, token) {
  const blogId = resolveBlogId(route.params);
  if (!blogId) {
    renderMessage('Missing blog_id parameter');
    return;
  }

  const convertMarkdown = (route.params.get('convert_markdown') ?? 'true').toLowerCase() === 'true';
  const filePath = POSTS_DIR[blogId] + '/' + route.month + ' ' + route.year + '.txt';
  const posts = await readPosts(filePath);
  if (token !== renderToken) {
    return;
  }

  if (!posts) {
    renderMessage('No posts found for this month!');
    return;
  }

  const renderedPosts = posts.map((post) => {
    const content = convertMarkdown ? new MarkdownToHtmlConverter().convert(post) : post;
    return `<article>${content}</article>`;
  });

  document.body.innerHTML = buildNav()
    + '\n<div id="posts">\n'
    + renderedPosts.join('\n\n')
    + '\n</div>\n'
    + '<a href="#/new"><div id="newPostFloatingLink">[+]</div></a>\n'
    + '<a id="footer">&nbsp;</a>';

  if (scrollToFooterAfterRender) {
    scrollToFooterAfterRender = false;
    const footer = document.getElementById('footer');
    const postsElement = document.getElementById('posts');
    if (postsElement) {
      postsElement.scrollTop = postsElement.scrollHeight;
    }
    if (footer) {
      footer.scrollIntoView();
    }
  }
}

function renderEditor(_route, token) {
  if (token !== renderToken) {
    return;
  }

  document.body.innerHTML = buildNav()
    + `
<form id="editorWrapper" method="post" action="/new">
    <div>
        Blog:
        <select name="blog_id">
            <option value="private" selected>private</option>
            <option value="public">PUBLIC</option>
        </select>
    </div>
    <br/>
    <textarea id="editor" name="post_body" autofocus></textarea>
    <br/>
    <button id="createPostBtn" type="submit">Post</button>
</form>`;

  const editor = document.getElementById('editor');
  const form = document.getElementById('editorWrapper');

  // restore draft on load
  editor.value = localStorage.getItem('urnal-draft') || '';

  // save draft on input
  editor.addEventListener('input', () => {
    localStorage.setItem('urnal-draft', editor.value);
  });

  editor.focus();

  // clear draft on submit
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    localStorage.removeItem('urnal-draft');
    void submitPost(form, editor);
  });
}

async function submitPost(form, editor) {
  const blogId = form.querySelector('select[name="blog_id"]').value;
  const postBody = editor.value;

  if (!blogId || !postBody) {
    renderMessage('Missing required form fields');
    return;
  }

  try {
    const now = new Date();
    const postFile = getMonthlyFileName(now);
    const postTime = formatTimestamp(now);
    const postUrl = buildMonthLink(blogId, String(now.getFullYear()), MONTHS[now.getMonth()]);

    let content = postTime + '\n\n' + normalizeNewlines(postBody);
    const dirPath = POSTS_DIR[blogId];
    const filePath = dirPath + '/' + postFile;

    let exists = false;
    try {
      await fs.promises.stat(filePath);
      exists = true;
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        throw error;
      }
    }

    if (exists) {
      content = '\n\n--\n' + content;
    }

    await fs.promises.mkdir(dirPath, { recursive: true });
    if (exists) {
      await fs.promises.appendFile(filePath, content, { encoding: 'utf8' });
    } else {
      await fs.promises.writeFile(filePath, content, { encoding: 'utf8' });
    }

    scrollToFooterAfterRender = true;
    if (location.hash === postUrl) {
      await handleRouteChange();
    } else {
      location.hash = postUrl;
    }
  } catch (error) {
    renderMessage('Post failed: ' + describeError(error));
  }
}

function getMonthlyFileName(date) {
  return MONTHS[date.getMonth()] + ' ' + formatYear(date.getFullYear()) + '.txt';
}

function formatTimestamp(date) {
  return [
    WEEKDAYS[date.getDay()],
    SHORT_MONTHS[date.getMonth()],
    pad2(date.getDate()),
    pad2(date.getHours()) + ':' + pad2(date.getMinutes()) + ':' + pad2(date.getSeconds()),
    formatYear(date.getFullYear())
  ].join(' ');
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function formatYear(value) {
  return String(value).padStart(4, '0');
}
