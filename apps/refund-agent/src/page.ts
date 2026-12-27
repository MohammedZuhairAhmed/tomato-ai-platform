/** The chat page. Everything that is not a constant goes through `esc`. */
export interface Sample {
  label: string;
  text: string;
  /** What the rules say, so that a visitor can judge the answer. */
  expected: string;
}

export const esc = (s: string): string =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

// URLs are relative, so the page also works behind a path prefix.
/** `version` changes with the files, so that a browser never shows a new page with the style of the old one. */
export const renderPage = (samples: Sample[], maxLength: number, version = ''): string => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>Tomato refund assistant</title>
<link rel="icon" href="data:,">
<link rel="stylesheet" href="public/style.css?v=${esc(version)}">
</head>
<body>
<header>
  <div>
    <h1>Refund assistant</h1>
    <p>Reference agent of the Tomato AI Platform. All orders and customers are synthetic.</p>
  </div>
  <button id="new" type="button">New chat</button>
</header>
<main id="log" aria-live="polite">
  <section id="intro">
    <h2>Ask about an order</h2>
    <p>Every model call goes through the gateway. Under each answer you see who served it and its trace.</p>
    <div class="samples">
      ${samples.map((s) => `<button type="button" class="sample" data-text="${esc(s.text)}"><strong>${esc(s.label)}</strong><span>${esc(s.text)}</span><small><b>Right answer:</b> ${esc(s.expected)}</small></button>`).join('\n      ')}
    </div>
  </section>
</main>
<form id="form">
  <label class="sr" for="input">Your message</label>
  <textarea id="input" rows="1" maxlength="${maxLength}" placeholder="Write a message" required></textarea>
  <button id="send" type="submit">Send</button>
</form>
<script src="public/app.js?v=${esc(version)}" type="module"></script>
</body>
</html>`;
