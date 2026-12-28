/**
 * Serverless Telegram Daily Assistant (Starter / Architectural Reference)
 *
 * Runtime: Google Apps Script (V8)
 * Integrations: Telegram Bot API, Google Calendar, Google Tasks, Gmail, Open-Meteo,
 * and a multi-provider free-tier LLM failover chain (Gemini -> Groq -> Cerebras).
 *
 * Security model:
 * - All secrets and user-specific coordinates live exclusively in ScriptProperties.
 * - Incoming webhook messages are strictly gated by ALLOWED_CHAT_ID (fail-closed).
 */

var DEFAULT_TIMEZONE = 'UTC';
var DEFAULT_GEMINI_MODEL = 'gemini-2.5-flash';
var DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
var DEFAULT_CEREBRAS_MODEL = 'llama3.1-8b';

/**
 * Loads runtime configuration from GAS ScriptProperties.
 * Never hardcode API keys, emails, or personal coordinates in source code.
 */
function getConfig_() {
  var props = PropertiesService.getScriptProperties().getProperties();
  return {
    telegramToken: (props.TELEGRAM_BOT_TOKEN || '').trim(),
    allowedChatId: (props.ALLOWED_CHAT_ID || '').trim(),
    geminiKeyPrimary: (props.GEMINI_API_KEY || '').trim(),
    geminiKeyBackup: (props.GEMINI_API_KEY_2 || '').trim(),
    groqKey: (props.GROQ_API_KEY || '').trim(),
    cerebrasKey: (props.CEREBRAS_API_KEY || '').trim(),
    geminiModel: (props.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim(),
    groqModel: (props.GROQ_MODEL || DEFAULT_GROQ_MODEL).trim(),
    cerebrasModel: (props.CEREBRAS_MODEL || DEFAULT_CEREBRAS_MODEL).trim(),
    timezone: (props.TIMEZONE || DEFAULT_TIMEZONE).trim(),
    homeLat: (props.HOME_LAT || '').trim(),
    homeLon: (props.HOME_LON || '').trim(),
    primaryTaskList: (props.PRIMARY_TASK_LIST || 'Tasks').trim(),
    notesTaskList: (props.NOTES_TASK_LIST || 'Quick Notes').trim()
  };
}

/**
 * Strict allowlist gate for Telegram chat IDs. Fails closed if unconfigured.
 */
function isAuthorizedChat_(chatId, cfg) {
  if (!cfg.allowedChatId) return false;
  return String(chatId) === String(cfg.allowedChatId);
}

/**
 * Telegram webhook entry point (deployed as a GAS Web App).
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return ContentService.createTextOutput('OK');
    }
    var update = JSON.parse(e.postData.contents);
    var message = update.message || update.edited_message;
    if (!message || !message.chat || !message.text) {
      return ContentService.createTextOutput('OK');
    }

    var cfg = getConfig_();
    var chatId = String(message.chat.id);
    if (!isAuthorizedChat_(chatId, cfg)) {
      return ContentService.createTextOutput('UNAUTHORIZED');
    }

    var reply = routeTelegramMessage(message.text, cfg);
    if (reply) {
      sendTelegramMessage_(chatId, reply, cfg);
    }
  } catch (err) {
    Logger.log('doPost error: ' + err);
  }
  return ContentService.createTextOutput('OK');
}

/**
 * Deterministic command router first (zero LLM tokens), falling back to LLM
 * only for natural-language requests.
 */
function routeTelegramMessage(rawText, cfg) {
  cfg = cfg || getConfig_();
  var text = String(rawText || '').trim();
  if (!text) return '';

  if (text === '/start' || text === '/help') {
    return [
      'Available commands:',
      '/today - Show today calendar events',
      '/weather - Fetch local forecast via Open-Meteo',
      '/inbox - Summarize unread Gmail threads',
      '/task <title> - Add a task to your primary Google Tasks list',
      '/note <text> - Save a quick note to your notes list',
      '/status - Check configured providers',
      '',
      'Any other message is answered by the LLM failover chain.'
    ].join('\n');
  }

  if (text === '/today') {
    return formatTodaySchedule_(getTodaySchedule(new Date(), cfg), cfg);
  }

  if (text === '/weather') {
    return fetchWeatherSummary(cfg);
  }

  if (text === '/inbox') {
    return formatInboxDigest_(getUnreadEmailDigest(5));
  }

  if (text === '/status') {
    var providers = buildProviderChain_(cfg).map(function (p) { return p.name; });
    return 'Configured LLM chain: ' + (providers.length ? providers.join(' -> ') : 'none');
  }

  if (text.indexOf('/task ') === 0) {
    var taskTitle = text.slice(6).trim();
    if (!taskTitle) return 'Usage: /task <task title>';
    var createdTask = addTaskToList(cfg.primaryTaskList, taskTitle, '');
    return 'Added to "' + cfg.primaryTaskList + '": ' + createdTask.title;
  }

  if (text.indexOf('/note ') === 0) {
    var noteText = text.slice(6).trim();
    if (!noteText) return 'Usage: /note <note text>';
    var createdNote = addTaskToList(cfg.notesTaskList, noteText, 'Captured via Telegram');
    return 'Saved note to "' + cfg.notesTaskList + '": ' + createdNote.title;
  }

  // Natural language path: inject lightweight calendar context and invoke failover chain
  var events = getTodaySchedule(new Date(), cfg);
  var contextBlock = events.length
    ? 'Today schedule:\n' + events.map(function (ev) { return '- ' + ev.time + ' ' + ev.title; }).join('\n')
    : 'Today schedule: no events.';

  var systemPrompt = [
    'You are a concise personal productivity assistant.',
    'Answer directly in plain text without fluff or emojis.',
    contextBlock
  ].join('\n');

  var llmResult = callLlmWithFailover(systemPrompt, text, cfg);
  if (!llmResult.ok) {
    return 'All configured LLM providers failed or hit rate limits. Try a slash command (/today, /task, /inbox).';
  }
  return llmResult.text;
}

/**
 * Builds the ordered zero-cost LLM failover chain from available ScriptProperties keys.
 */
function buildProviderChain_(cfg) {
  var chain = [];
  if (cfg.geminiKeyPrimary) {
    chain.push({ name: 'gemini-primary', type: 'gemini', apiKey: cfg.geminiKeyPrimary, model: cfg.geminiModel });
  }
  if (cfg.geminiKeyBackup) {
    chain.push({ name: 'gemini-backup', type: 'gemini', apiKey: cfg.geminiKeyBackup, model: cfg.geminiModel });
  }
  if (cfg.groqKey) {
    chain.push({
      name: 'groq',
      type: 'openai-compat',
      apiKey: cfg.groqKey,
      model: cfg.groqModel,
      url: 'https://api.groq.com/openai/v1/chat/completions'
    });
  }
  if (cfg.cerebrasKey) {
    chain.push({
      name: 'cerebras',
      type: 'openai-compat',
      apiKey: cfg.cerebrasKey,
      model: cfg.cerebrasModel,
      url: 'https://api.cerebras.ai/v1/chat/completions'
    });
  }
  return chain;
}

/**
 * Executes a prompt across the configured failover chain, skipping rate-limited
 * (HTTP 429) or failing (HTTP 5xx) providers automatically.
 */
function callLlmWithFailover(systemPrompt, userPrompt, cfg) {
  cfg = cfg || getConfig_();
  var chain = buildProviderChain_(cfg);
  var errors = [];

  for (var i = 0; i < chain.length; i++) {
    var provider = chain[i];
    try {
      var res = provider.type === 'gemini'
        ? invokeGemini_(provider, systemPrompt, userPrompt)
        : invokeOpenAiCompat_(provider, systemPrompt, userPrompt);

      if (res.ok && res.text) {
        return { ok: true, provider: provider.name, text: res.text.trim(), errors: errors };
      }
      errors.push(provider.name + ': ' + (res.error || 'empty response'));
    } catch (err) {
      errors.push(provider.name + ': ' + String(err));
    }
  }

  return { ok: false, provider: null, text: '', errors: errors };
}

function invokeGemini_(provider, systemPrompt, userPrompt) {
  var url = 'https://generativelanguage.googleapis.com/v1beta/models/' +
    encodeURIComponent(provider.model) + ':generateContent?key=' + encodeURIComponent(provider.apiKey);

  var payload = {
    system_instruction: { parts: [{ text: systemPrompt }] },
    contents: [{ role: 'user', parts: [{ text: userPrompt }] }],
    generationConfig: { temperature: 0.3, maxOutputTokens: 600 }
  };

  var resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var code = resp.getResponseCode();
  if (code !== 200) {
    return { ok: false, error: 'HTTP ' + code };
  }

  var data = JSON.parse(resp.getContentText());
  var text = data && data.candidates && data.candidates[0] &&
    data.candidates[0].content && data.candidates[0].content.parts &&
    data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;

  return text ? { ok: true, text: text } : { ok: false, error: 'malformed payload' };
}

function invokeOpenAiCompat_(provider, systemPrompt, userPrompt) {
  var payload = {
    model: provider.model,
    temperature: 0.3,
    max_tokens: 600,
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  };

  var resp = UrlFetchApp.fetch(provider.url, {
    method: 'post',
    contentType: 'application/json',
    headers: { Authorization: 'Bearer ' + provider.apiKey },
    payload: JSON.stringify(payload),
    muteHttpExceptions: true
  });

  var code = resp.getResponseCode();
  if (code !== 200) {
    return { ok: false, error: 'HTTP ' + code };
  }

  var data = JSON.parse(resp.getContentText());
  var text = data && data.choices && data.choices[0] &&
    data.choices[0].message && data.choices[0].message.content;

  return text ? { ok: true, text: text } : { ok: false, error: 'malformed payload' };
}

/**
 * Reads today's events from the user's default Google Calendar.
 */
function getTodaySchedule(referenceDate, cfg) {
  cfg = cfg || getConfig_();
  var day = referenceDate || new Date();
  var cal = CalendarApp.getDefaultCalendar();
  var events = cal.getEventsForDay(day) || [];

  return events.map(function (ev) {
    var timeLabel = ev.isAllDayEvent()
      ? 'All-day'
      : Utilities.formatDate(ev.getStartTime(), cfg.timezone, 'HH:mm') +
        '-' +
        Utilities.formatDate(ev.getEndTime(), cfg.timezone, 'HH:mm');
    return {
      title: ev.getTitle(),
      time: timeLabel,
      location: ev.getLocation ? (ev.getLocation() || '') : ''
    };
  });
}

function formatTodaySchedule_(events, cfg) {
  if (!events.length) return 'No calendar events scheduled for today (' + cfg.timezone + ').';
  var lines = ['Today (' + cfg.timezone + '):'];
  for (var i = 0; i < events.length; i++) {
    var suffix = events[i].location ? ' [' + events[i].location + ']' : '';
    lines.push('- ' + events[i].time + ' | ' + events[i].title + suffix);
  }
  return lines.join('\n');
}

/**
 * Adds a task to a named Google Tasks list (creates the list if missing).
 */
function addTaskToList(listTitle, taskTitle, notes) {
  var listsResp = Tasks.Tasklists.list();
  var items = (listsResp && listsResp.items) ? listsResp.items : [];
  var targetId = null;

  for (var i = 0; i < items.length; i++) {
    if (String(items[i].title).toLowerCase() === String(listTitle).toLowerCase()) {
      targetId = items[i].id;
      break;
    }
  }

  if (!targetId) {
    var createdList = Tasks.Tasklists.insert({ title: listTitle });
    targetId = createdList.id;
  }

  return Tasks.Tasks.insert({ title: taskTitle, notes: notes || '' }, targetId);
}

/**
 * Fetches metadata (sender + subject only) for recent unread Gmail threads.
 */
function getUnreadEmailDigest(limit) {
  var maxItems = limit || 5;
  var threads = GmailApp.search('is:unread in:inbox', 0, maxItems) || [];
  return threads.map(function (thread) {
    var msgs = thread.getMessages();
    var latest = msgs[msgs.length - 1];
    return {
      from: latest.getFrom(),
      subject: thread.getFirstMessageSubject() || '(no subject)'
    };
  });
}

function formatInboxDigest_(items) {
  if (!items.length) return 'Inbox zero: no unread threads.';
  var lines = ['Unread inbox (' + items.length + '):'];
  for (var i = 0; i < items.length; i++) {
    lines.push('- ' + items[i].subject + ' | ' + items[i].from);
  }
  return lines.join('\n');
}

/**
 * Fetches current weather and daily min/max from Open-Meteo (no API key needed).
 */
function fetchWeatherSummary(cfg) {
  cfg = cfg || getConfig_();
  if (!cfg.homeLat || !cfg.homeLon) {
    return 'Weather not configured. Set HOME_LAT and HOME_LON in ScriptProperties.';
  }

  var url = 'https://api.open-meteo.com/v1/forecast' +
    '?latitude=' + encodeURIComponent(cfg.homeLat) +
    '&longitude=' + encodeURIComponent(cfg.homeLon) +
    '&current=temperature_2m,precipitation' +
    '&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max' +
    '&timezone=' + encodeURIComponent(cfg.timezone);

  var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (resp.getResponseCode() !== 200) {
    return 'Weather lookup failed (HTTP ' + resp.getResponseCode() + ').';
  }

  var data = JSON.parse(resp.getContentText());
  var curTemp = data.current ? data.current.temperature_2m : '?';
  var minT = data.daily && data.daily.temperature_2m_min ? data.daily.temperature_2m_min[0] : '?';
  var maxT = data.daily && data.daily.temperature_2m_max ? data.daily.temperature_2m_max[0] : '?';
  var rainProb = data.daily && data.daily.precipitation_probability_max ? data.daily.precipitation_probability_max[0] : '?';

  return 'Weather: ' + curTemp + ' C now (min ' + minT + ' C / max ' + maxT + ' C, rain chance ' + rainProb + '%).';
}

/**
 * Scheduled daily briefing (attach to a GAS time-driven trigger).
 */
function sendMorningBriefing(cfg) {
  cfg = cfg || getConfig_();
  if (!cfg.telegramToken || !cfg.allowedChatId) {
    throw new Error('TELEGRAM_BOT_TOKEN and ALLOWED_CHAT_ID must be set in ScriptProperties.');
  }

  var sections = [
    'Morning Briefing',
    '',
    fetchWeatherSummary(cfg),
    '',
    formatTodaySchedule_(getTodaySchedule(new Date(), cfg), cfg),
    '',
    formatInboxDigest_(getUnreadEmailDigest(5))
  ];
  var message = sections.join('\n');
  sendTelegramMessage_(cfg.allowedChatId, message, cfg);
  return message;
}

function sendTelegramMessage_(chatId, text, cfg) {
  if (!cfg.telegramToken) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing from ScriptProperties.');
  }
  var url = 'https://api.telegram.org/bot' + encodeURIComponent(cfg.telegramToken) + '/sendMessage';
  return UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify({ chat_id: String(chatId), text: String(text) }),
    muteHttpExceptions: true
  });
}

/**
 * One-time helper: register your deployed GAS Web App URL as Telegram webhook.
 */
function setTelegramWebhook(webAppUrl) {
  var cfg = getConfig_();
  var url = 'https://api.telegram.org/bot' + encodeURIComponent(cfg.telegramToken) +
    '/setWebhook?url=' + encodeURIComponent(webAppUrl);
  var resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  Logger.log(resp.getContentText());
  return resp.getContentText();
}

/**
 * One-time helper: install an 08:00 daily briefing trigger.
 */
function setupDailyTrigger() {
  ScriptApp.newTrigger('sendMorningBriefing')
    .timeBased()
    .everyDays(1)
    .atHour(8)
    .create();
}
