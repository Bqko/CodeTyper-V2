/* ==========================================================
   HOME PAGE SNIPPET SLIDER (index.html)
   Every few seconds the preview snippet slides out to the left
   and the next one slides in from the right.

   To add or change a snippet, edit DEMO_SNIPPETS below. The
   first one is also written in index.html.
   "typed" is how many characters look already typed.
   Keep lines under about 36 characters so they fit the box.
   ========================================================== */

(function () {
  const SLIDE_EVERY_MS = 4000;

  const DEMO_SNIPPETS = [
    {
      language: 'python',
      code: 'def is_even(number):\n    return number % 2 == 0',
      typed: 27
    },
    {
      language: 'javascript',
      code: 'const double = (a) => {\n    return a.map(n => n * 2);\n};',
      typed: 31
    },
    {
      language: 'java',
      code: 'public int square(int x) {\n    return x * x;\n}',
      typed: 33
    },
    {
      language: 'sql',
      code: 'SELECT name, score\nFROM players\nWHERE score > 100\nORDER BY score DESC;',
      typed: 24
    },
    {
      language: 'python',
      code: 'for i in range(1, 6):\n    print("*" * i)',
      typed: 29
    },
    {
      language: 'javascript',
      code: 'function greet(name) {\n    return `Hello, ${name}!`;\n}',
      typed: 30
    }
  ];

  const slider = document.querySelector('.demo-slider');
  if (!slider) return;

  function span(className, text, type) {
    const element = document.createElement('span');

    element.className = className;
    element.textContent = text;
    if (type) element.dataset.t = type;

    return element;
  }

  // Same markup as the practice page: typed text, caret, pending text.
  function buildSlide(snippet) {
    const slide = document.createElement('pre');
    const types = tokenize(snippet.code, snippet.language);
    let start = snippet.typed;

    slide.className = 'code-display demo';
    slide.append(
      span('correct', snippet.code.slice(0, start)),
      span('typing-caret', '')
    );

    // One span for each run of characters with the same colour.
    for (let i = start + 1; i <= snippet.code.length; i++) {
      if (i === snippet.code.length || types[i] !== types[start]) {
        slide.append(span('pending', snippet.code.slice(start, i), types[start]));
        start = i;
      }
    }

    return slide;
  }

  const slides = DEMO_SNIPPETS.map(buildSlide);
  let current = 0;

  slides[current].classList.add('is-active');
  slider.replaceChildren(...slides);

  setInterval(() => {
    // Don't move on while the tab is in the background.
    if (document.hidden) return;

    slides.forEach(slide => slide.classList.remove('is-leaving'));
    slides[current].classList.replace('is-active', 'is-leaving');

    current = (current + 1) % slides.length;
    slides[current].classList.add('is-active');
  }, SLIDE_EVERY_MS);
})();