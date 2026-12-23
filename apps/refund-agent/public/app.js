// Plain browser code. Text from the server is only ever set with textContent, never as HTML.
const log = document.getElementById('log');
const form = document.getElementById('form');
const input = document.getElementById('input');
const send = document.getElementById('send');
const intro = document.getElementById('intro');
let conversationId = null;

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text) node.textContent = text;
  return node;
}

function append(node) {
  log.append(node);
  log.scrollTop = log.scrollHeight;
  return node;
}

function addUserMessage(text) {
  const row = el('div', 'msg user');
  row.append(el('div', 'bubble', text));
  append(row);
}

/** An empty answer that fills up while events arrive. */
function addAnswer() {
  const row = el('div', 'msg');
  const tools = el('ul', 'tools');
  const bubble = el('div', 'bubble waiting');
  row.append(tools, bubble);
  append(row);
  return { row, tools, bubble };
}

function addMeta(row, e) {
  const parts = [`Provider: ${e.provider ?? 'unknown'}${e.fallback ? ' (fallback)' : ''}`];
  if (e.prompt_version !== null) parts.push(`Prompt version: ${e.prompt_version}`);
  const meta = el('div', 'meta', `${parts.join(' · ')} · `);
  const link = el('a', '', 'View trace');
  link.href = e.trace_url;
  link.target = '_blank';
  link.rel = 'noopener';
  meta.append(link);
  row.append(meta);
}

/** Reads the event stream of one answer. EventSource cannot send a POST, so this uses fetch. */
async function* events(response) {
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buffer += value;
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) if (block.startsWith('data: ')) yield JSON.parse(block.slice(6));
  }
}

async function ask(text) {
  intro.hidden = true;
  addUserMessage(text);
  let answer = addAnswer();
  let finished = false;
  const response = await fetch('api/chat', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ conversation_id: conversationId, message: text }),
  });
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    answer.row.remove();
    append(el('div', 'notice', body?.error?.message ?? 'The assistant is not available right now.'));
    return;
  }
  for await (const e of events(response)) {
    if (e.type === 'start') conversationId = e.conversation_id;
    else if (e.type === 'delta') {
      answer.bubble.classList.remove('waiting');
      // Blank lines before the first word come from steps that only called a tool.
      answer.bubble.textContent = (answer.bubble.textContent + e.text).trimStart();
    } else if (e.type === 'tool') answer.tools.append(el('li', '', `${e.name}: ${e.outcome}`));
    else if (e.type === 'restart') {
      conversationId = e.conversation_id;
      answer.row.remove();
      append(el('div', 'notice', e.message));
      answer = addAnswer();
    } else if (e.type === 'done') {
      finished = true;
      addMeta(answer.row, e);
    } else if (e.type === 'error') {
      finished = true;
      append(el('div', 'notice', e.trace_id ? `${e.message} Reference: ${e.trace_id}` : e.message));
    }
    log.scrollTop = log.scrollHeight;
  }
  answer.bubble.classList.remove('waiting');
  if (!finished) append(el('div', 'notice', 'The connection was lost before the answer was complete.'));
}

form.addEventListener('submit', async (event) => {
  event.preventDefault();
  const text = input.value.trim();
  if (!text || send.disabled) return;
  input.value = '';
  resize();
  send.disabled = true;
  try {
    await ask(text);
  } catch {
    for (const node of log.querySelectorAll('.waiting')) node.classList.remove('waiting');
    append(el('div', 'notice', 'The assistant could not be reached. Please try again.'));
  } finally {
    send.disabled = false;
    input.focus();
  }
});

input.addEventListener('keydown', (event) => {
  // Enter sends, Shift+Enter makes a new line. isComposing: Enter also confirms Hindi or Japanese input.
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    form.requestSubmit();
  }
});

function resize() {
  input.style.height = 'auto';
  input.style.height = `${input.scrollHeight + 2}px`;
}
input.addEventListener('input', resize);

for (const button of document.querySelectorAll('.sample')) {
  button.addEventListener('click', () => {
    input.value = button.dataset.text;
    form.requestSubmit();
  });
}

document.getElementById('new').addEventListener('click', () => {
  if (send.disabled) return;
  conversationId = null;
  log.replaceChildren(intro);
  intro.hidden = false;
  input.focus();
});
