(function () {
  var script = document.currentScript;
  if (!script || !script.getAttribute) {
    return;
  }
  var tenantId = script.getAttribute('data-tenant');
  if (!tenantId) {
    return;
  }
  var origin = '';
  try {
    origin = new URL(script.src, window.location.href).origin;
  } catch (error) {
    return;
  }
  if (!origin) {
    return;
  }

  var STORAGE_KEY = 'crm.webchat.visitor.' + tenantId;
  var POLL_MS = 3500;
  var DEFAULT_GREETING = 'Hola, ¿en qué podemos ayudarte?';
  var DEFAULT_ACCENT = '#4f46e5';

  var visitorToken = readToken();
  var after = '';
  var seen = Object.create(null);
  var sessionReady = false;
  var open = false;
  var starting = null;
  var pollTimer = 0;
  var polling = false;
  var pollAgain = false;

  var host = document.createElement('div');
  host.id = 'crm-webchat';
  var root = host.attachShadow({ mode: 'open' });
  var style = document.createElement('style');
  style.textContent = [
    ':host{all:initial;position:fixed;right:16px;bottom:16px;z-index:2147483000;display:block;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#111827;line-height:1.4;}',
    '*,*::before,*::after{box-sizing:border-box;}',
    '.launcher{width:56px;height:56px;border:0;border-radius:999px;background:var(--accent,' + DEFAULT_ACCENT + ');color:#fff;cursor:pointer;box-shadow:0 10px 24px rgba(15,23,42,.22);display:flex;align-items:center;justify-content:center;}',
    '.launcher:focus-visible,.send:focus-visible,.close:focus-visible,.composer input:focus-visible{outline:3px solid #fff;outline-offset:2px;}',
    '.panel{display:none;position:absolute;right:0;bottom:68px;width:min(340px,calc(100vw - 32px));height:min(480px,calc(100vh - 110px));background:#fff;border-radius:16px;box-shadow:0 16px 40px rgba(15,23,42,.24);overflow:hidden;flex-direction:column;}',
    '.panel.is-open{display:flex;}',
    '.header{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:12px 14px;background:var(--accent,' + DEFAULT_ACCENT + ');color:#fff;}',
    '.header strong{font-size:15px;font-weight:600;}',
    '.close{border:0;background:transparent;color:#fff;font-size:22px;line-height:1;cursor:pointer;padding:0 4px;}',
    '.log{flex:1;overflow:auto;padding:12px;display:flex;flex-direction:column;gap:8px;background:#f8fafc;}',
    '.bubble{max-width:85%;padding:8px 10px;border-radius:12px;white-space:pre-wrap;word-break:break-word;font-size:14px;}',
    '.theirs{align-self:flex-start;background:#e5e7eb;color:#111827;}',
    '.mine{align-self:flex-end;background:var(--accent,' + DEFAULT_ACCENT + ');color:#fff;}',
    '.status{margin:0;font-size:13px;color:#6b7280;}',
    '.composer{display:flex;gap:8px;padding:10px;border-top:1px solid #e5e7eb;background:#fff;}',
    '.composer input{flex:1;min-width:0;border:1px solid #d1d5db;border-radius:10px;padding:8px 10px;font:inherit;color:#111827;background:#fff;}',
    '.send{border:0;border-radius:10px;padding:8px 12px;background:var(--accent,' + DEFAULT_ACCENT + ');color:#fff;font:inherit;cursor:pointer;}',
    '.send:disabled{opacity:.6;cursor:default;}',
  ].join('');

  var panel = document.createElement('section');
  panel.className = 'panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Chat');

  var header = document.createElement('div');
  header.className = 'header';
  var title = document.createElement('strong');
  title.textContent = 'Chat';
  var close = document.createElement('button');
  close.type = 'button';
  close.className = 'close';
  close.setAttribute('aria-label', 'Cerrar chat');
  close.textContent = '×';
  header.appendChild(title);
  header.appendChild(close);

  var log = document.createElement('div');
  log.className = 'log';
  var greeting = document.createElement('div');
  greeting.className = 'bubble theirs';
  greeting.textContent = DEFAULT_GREETING;
  var status = document.createElement('p');
  status.className = 'status';
  status.hidden = true;
  log.appendChild(greeting);
  log.appendChild(status);

  var form = document.createElement('form');
  form.className = 'composer';
  var input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 4000;
  input.placeholder = 'Escribí tu mensaje';
  input.setAttribute('aria-label', 'Mensaje');
  input.autocomplete = 'off';
  var send = document.createElement('button');
  send.type = 'submit';
  send.className = 'send';
  send.textContent = 'Enviar';
  form.appendChild(input);
  form.appendChild(send);

  panel.appendChild(header);
  panel.appendChild(log);
  panel.appendChild(form);

  var launcher = document.createElement('button');
  launcher.type = 'button';
  launcher.className = 'launcher';
  launcher.setAttribute('aria-label', 'Abrir chat');
  launcher.setAttribute('aria-expanded', 'false');
  launcher.innerHTML =
    '<svg width="26" height="26" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2"><path d="M5 16.5V7.8A2.8 2.8 0 0 1 7.8 5h8.4A2.8 2.8 0 0 1 19 7.8v5.4a2.8 2.8 0 0 1-2.8 2.8H9l-4 3.3z"></path></svg>';

  root.appendChild(style);
  root.appendChild(panel);
  root.appendChild(launcher);
  document.documentElement.appendChild(host);

  launcher.addEventListener('click', function () {
    setOpen(!open);
  });
  close.addEventListener('click', function () {
    setOpen(false);
  });
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    submitMessage();
  });

  function readToken() {
    try {
      return localStorage.getItem(STORAGE_KEY) || '';
    } catch (error) {
      return '';
    }
  }

  function writeToken(value) {
    try {
      localStorage.setItem(STORAGE_KEY, value);
    } catch (error) {
      // El chat sigue en esta pestaña aunque el navegador bloquee localStorage.
    }
  }

  function setStatus(message) {
    status.hidden = !message;
    status.textContent = message || '';
  }

  function applyAccent(color) {
    if (!/^#[0-9a-fA-F]{3}([0-9a-fA-F]{3})?$/.test(color || '')) {
      return;
    }
    host.style.setProperty('--accent', color);
  }

  function setOpen(next) {
    open = next;
    panel.classList.toggle('is-open', open);
    launcher.setAttribute('aria-expanded', open ? 'true' : 'false');
    launcher.setAttribute('aria-label', open ? 'Cerrar chat' : 'Abrir chat');
    if (!open) {
      stopPolling();
      return;
    }
    ensureStarted()
      .then(function () {
        if (!open) {
          return;
        }
        poll();
        startPolling();
        input.focus();
      })
      .catch(function () {
        setStatus('El chat no está disponible en este momento.');
      });
  }

  function startPolling() {
    stopPolling();
    pollTimer = window.setInterval(function () {
      if (open) {
        poll();
      }
    }, POLL_MS);
  }

  function stopPolling() {
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = 0;
    }
  }

  function endpoint(pathAndQuery) {
    return origin + '/widget/' + encodeURIComponent(tenantId) + pathAndQuery;
  }

  function ensureStarted() {
    if (visitorToken && starting === null && sessionReady) {
      return Promise.resolve();
    }
    if (starting) {
      return starting;
    }
    setStatus('');
    var payload = visitorToken ? { visitorToken: visitorToken } : {};
    starting = fetch(endpoint('/start'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
      .then(function (response) {
        if (!response.ok) {
          throw new Error('start');
        }
        return response.json();
      })
      .then(function (data) {
        if (!data || typeof data.visitorToken !== 'string') {
          throw new Error('start');
        }
        visitorToken = data.visitorToken;
        writeToken(visitorToken);
        if (typeof data.greeting === 'string' && data.greeting.trim()) {
          greeting.textContent = data.greeting.trim();
        }
        applyAccent(typeof data.accentColor === 'string' ? data.accentColor : '');
        sessionReady = true;
        return poll();
      })
      .finally(function () {
        starting = null;
      });
    return starting;
  }

  function appendMessage(message) {
    if (!message || typeof message.id !== 'string' || seen[message.id]) {
      return;
    }
    seen[message.id] = true;
    if (typeof message.createdAt === 'string' && (!after || message.createdAt > after)) {
      after = message.createdAt;
    }
    var bubble = document.createElement('div');
    var mine = message.sender === 'contact' || message.direction === 'in';
    bubble.className = mine ? 'bubble mine' : 'bubble theirs';
    bubble.textContent = typeof message.content === 'string' ? message.content : '';
    log.insertBefore(bubble, status);
    log.scrollTop = log.scrollHeight;
  }

  function poll() {
    if (!visitorToken) {
      return Promise.resolve();
    }
    if (polling) {
      pollAgain = true;
      return Promise.resolve();
    }
    polling = true;
    var query = '?visitorToken=' + encodeURIComponent(visitorToken);
    if (after) {
      query += '&after=' + encodeURIComponent(after);
    }
    return fetch(endpoint('/messages' + query))
      .then(function (response) {
        if (!response.ok) {
          throw new Error('poll');
        }
        return response.json();
      })
      .then(function (data) {
        var messages = data && data.messages;
        if (!Array.isArray(messages)) {
          return;
        }
        messages.forEach(appendMessage);
        setStatus('');
      })
      .catch(function () {
        setStatus('No se pudieron cargar los mensajes.');
      })
      .finally(function () {
        polling = false;
        if (pollAgain && open) {
          pollAgain = false;
          return poll();
        }
        pollAgain = false;
      });
  }

  function submitMessage() {
    var content = input.value.trim();
    if (!content || send.disabled) {
      return;
    }
    send.disabled = true;
    setStatus('');
    ensureStarted()
      .then(function () {
        return fetch(endpoint('/messages'), {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ visitorToken: visitorToken, content: content }),
        });
      })
      .then(function (response) {
        if (!response.ok) {
          throw new Error('send');
        }
        input.value = '';
        return poll();
      })
      .catch(function () {
        setStatus('No se pudo enviar el mensaje.');
      })
      .finally(function () {
        send.disabled = false;
        if (open) {
          input.focus();
        }
      });
  }
})();
