'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CODE_PATH = path.join(__dirname, '..', 'src', 'Code.gs');
const SOURCE = fs.readFileSync(CODE_PATH, 'utf8');

function createSandbox(overrides = {}) {
  const sentMessages = [];
  const fetchCalls = [];
  const createdTasks = [];
  const taskLists = overrides.taskLists || [{ id: 'list-1', title: 'Tasks' }];
  const props = Object.assign(
    {
      TELEGRAM_BOT_TOKEN: 'test-bot-token',
      ALLOWED_CHAT_ID: '123456',
      GEMINI_API_KEY: 'gem-1',
      GEMINI_API_KEY_2: 'gem-2',
      GROQ_API_KEY: 'groq-1',
      CEREBRAS_API_KEY: 'cer-1',
      HOME_LAT: '41.0082',
      HOME_LON: '28.9784',
      TIMEZONE: 'UTC',
      PRIMARY_TASK_LIST: 'Tasks',
      NOTES_TASK_LIST: 'Quick Notes'
    },
    overrides.props || {}
  );

  const mockEvents = overrides.events || [
    {
      isAllDayEvent: () => false,
      getStartTime: () => new Date('2026-06-01T09:00:00Z'),
      getEndTime: () => new Date('2026-06-01T10:00:00Z'),
      getTitle: () => 'Design Review',
      getLocation: () => 'Room B'
    }
  ];

  const mockThreads = overrides.threads || [
    {
      getFirstMessageSubject: () => 'Weekly Metrics Report',
      getMessages: () => [{ getFrom: () => 'ops@example.com' }]
    }
  ];

  const sandbox = {
    console,
    Logger: { log: () => {} },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperties: () => props
      })
    },
    ContentService: {
      createTextOutput: (txt) => ({ text: txt })
    },
    Utilities: {
      formatDate: (date) => {
        const hh = String(date.getUTCHours()).padStart(2, '0');
        const mm = String(date.getUTCMinutes()).padStart(2, '0');
        return `${hh}:${mm}`;
      }
    },
    CalendarApp: {
      getDefaultCalendar: () => ({
        getEventsForDay: () => mockEvents
      })
    },
    GmailApp: {
      search: () => mockThreads
    },
    Tasks: {
      Tasklists: {
        list: () => ({ items: taskLists }),
        insert: (obj) => {
          const item = { id: 'list-' + (taskLists.length + 1), title: obj.title };
          taskLists.push(item);
          return item;
        }
      },
      Tasks: {
        insert: (task, listId) => {
          const record = { id: 't-' + (createdTasks.length + 1), listId, title: task.title, notes: task.notes };
          createdTasks.push(record);
          return record;
        }
      }
    },
    UrlFetchApp: {
      fetch: (url, opts) => {
        fetchCalls.push({ url, opts });
        if (url.includes('api.telegram.org')) {
          sentMessages.push(JSON.parse(opts.payload));
          return { getResponseCode: () => 200, getContentText: () => '{"ok":true}' };
        }
        if (overrides.fetchHandler) {
          return overrides.fetchHandler(url, opts);
        }
        if (url.includes('api.open-meteo.com')) {
          return {
            getResponseCode: () => 200,
            getContentText: () =>
              JSON.stringify({
                current: { temperature_2m: 21.5, precipitation: 0 },
                daily: {
                  temperature_2m_min: [15.2],
                  temperature_2m_max: [24.8],
                  precipitation_probability_max: [10]
                }
              })
          };
        }
        return { getResponseCode: () => 500, getContentText: () => '{}' };
      }
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(SOURCE, sandbox);

  return { sandbox, sentMessages, fetchCalls, createdTasks, taskLists };
}

let passed = 0;
function test(name, fn) {
  fn();
  passed++;
  console.log(`PASS: ${name}`);
}

test('rejects unauthorized chat_id in doPost (fail-closed)', () => {
  const { sandbox, sentMessages } = createSandbox();
  const out = sandbox.doPost({
    postData: {
      contents: JSON.stringify({ message: { chat: { id: 999999 }, text: '/today' } })
    }
  });
  assert.equal(out.text, 'UNAUTHORIZED');
  assert.equal(sentMessages.length, 0);
});

test('fails closed when ALLOWED_CHAT_ID is empty', () => {
  const { sandbox, sentMessages } = createSandbox({ props: { ALLOWED_CHAT_ID: '' } });
  const out = sandbox.doPost({
    postData: {
      contents: JSON.stringify({ message: { chat: { id: 123456 }, text: '/today' } })
    }
  });
  assert.equal(out.text, 'UNAUTHORIZED');
  assert.equal(sentMessages.length, 0);
});

test('routes /today deterministically with zero LLM calls', () => {
  const { sandbox, fetchCalls } = createSandbox();
  const reply = sandbox.routeTelegramMessage('/today');
  assert.match(reply, /09:00-10:00 \| Design Review \[Room B\]/);
  assert.equal(fetchCalls.length, 0);
});

test('routes /task and /note to Google Tasks lists and auto-creates missing list', () => {
  const { sandbox, createdTasks, taskLists } = createSandbox();
  const r1 = sandbox.routeTelegramMessage('/task Prepare release notes');
  const r2 = sandbox.routeTelegramMessage('/note Check SQL index plan');
  assert.match(r1, /Prepare release notes/);
  assert.match(r2, /Quick Notes/);
  assert.equal(createdTasks.length, 2);
  assert.equal(taskLists.length, 2);
});

test('routes /weather through Open-Meteo without an API key', () => {
  const { sandbox } = createSandbox();
  const reply = sandbox.routeTelegramMessage('/weather');
  assert.match(reply, /21\.5 C/);
  assert.match(reply, /rain chance 10%/);
});

test('routes /inbox and reads subject + sender metadata only', () => {
  const { sandbox } = createSandbox();
  const reply = sandbox.routeTelegramMessage('/inbox');
  assert.match(reply, /Weekly Metrics Report \| ops@example\.com/);
});

test('falls over from Gemini primary (429) -> Gemini backup (503) -> Groq (200)', () => {
  const { sandbox } = createSandbox({
    fetchHandler: (url) => {
      if (url.includes('key=gem-1')) {
        return { getResponseCode: () => 429, getContentText: () => '{"error":"quota"}' };
      }
      if (url.includes('key=gem-2')) {
        return { getResponseCode: () => 503, getContentText: () => '{"error":"unavailable"}' };
      }
      if (url.includes('api.groq.com')) {
        return {
          getResponseCode: () => 200,
          getContentText: () => JSON.stringify({ choices: [{ message: { content: 'Handled by Groq.' } }] })
        };
      }
      return { getResponseCode: () => 500, getContentText: () => '{}' };
    }
  });

  const res = sandbox.callLlmWithFailover('system', 'Summarize my day');
  assert.equal(res.ok, true);
  assert.equal(res.provider, 'groq');
  assert.equal(res.text, 'Handled by Groq.');
  assert.equal(res.errors.length, 2);
});

test('returns graceful fallback message when all LLM providers fail', () => {
  const { sandbox } = createSandbox({
    fetchHandler: () => ({ getResponseCode: () => 429, getContentText: () => '{}' })
  });
  const reply = sandbox.routeTelegramMessage('What should I prioritize first?');
  assert.match(reply, /All configured LLM providers failed/);
});

test('sends formatted morning briefing combining weather, calendar, and inbox', () => {
  const { sandbox, sentMessages } = createSandbox();
  const msg = sandbox.sendMorningBriefing();
  assert.match(msg, /Morning Briefing/);
  assert.match(msg, /Design Review/);
  assert.match(msg, /Weekly Metrics Report/);
  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].chat_id, '123456');
});

console.log(`\nAll ${passed} tests passed.`);
