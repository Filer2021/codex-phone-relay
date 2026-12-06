'use strict';

const $ = id => document.getElementById(id);
const NEW_CHAT = 'new';
const MAX_FILES = 4;
const MAX_UPLOAD = 20 * 1024 * 1024;
let approvalScopeId = 0;
const effortLabels = { none: 'None', minimal: 'Minimal', low: 'Low', medium: 'Medium', high: 'High', xhigh: 'Extra High', max: 'Max', ultra: 'Ultra' };
const state = {
  paired: false, connected: false, chats: [], listCursor: null,
  chatId: null, snapshot: null, older: [], drafts: new Map(), prompts: new Map(), openedTools: new Set(),
  files: new Map(), attachmentPreviews: new Map(),
  chatRevision: 0, listRevision: 0, optionRevision: 0, sending: new Set(), choices: new Map(), accessWrites: new Set(),
};

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text) element.textContent = text;
  return element;
}

function showError(id, message) {
  const element = $(id);
  element.textContent = message || '';
  element.hidden = !message;
}

function query(route, params) {
  const url = new URL(route, location.origin);
  for (const [name, value] of Object.entries(params ?? {})) if (value) url.searchParams.set(name, value);
  return url.pathname + url.search;
}

async function api(route, params, payload) {
  const response = await fetch(query(route, params), payload === undefined ? undefined : {
    method: 'POST', body: JSON.stringify(payload), headers: { 'Content-Type': 'application/json' },
  });
  if (response.status === 401 && state.paired) showPair();
  const result = await response.json();
  if (!response.ok) throw Object.assign(new Error(result.error), { status: response.status });
  return result;
}

function showPair() {
  state.stream?.close();
  state.stream = null;
  state.paired = false;
  state.chats = [];
  state.chatRevision++;
  state.listRevision++;
  state.optionRevision++;
  state.options = null;
  state.accessOptions = null;
  state.newAccess = undefined;
  state.windowName = null;
  state.choices.clear();
  state.chatId = null;
  state.snapshot = null;
  state.older = [];
  state.prompts.clear();
  state.drafts.clear();
  state.files.clear();
  state.attachmentPreviews.clear();
  $('pending-files').replaceChildren();
  $('pending-files').hidden = true;
  state.openedTools.clear();
  for (const id of ['chats', 'messages', 'prompts']) $(id).replaceChildren();
  $('draft').value = '';
  $('workspace').dataset.view = 'list';
  $('workspace').hidden = true;
  $('pair-screen').hidden = false;
}

function setConnection(connected, message) {
  state.connected = connected;
  $('connection').dataset.state = connected ? 'connected' : 'connecting';
  const window = state.windowName;
  $('connection').textContent = message || (connected ? (window ? 'Connected · ' + window : 'Connected') : 'Waiting for VS Code');
  $('connection').title = connected && window ? 'VS Code window: ' + window : '';
  updateComposer();
}

async function syncConnection() {
  try {
    const session = await api('/api/session');
    state.windowName = session.window;
    setConnection(session.connected);
    if (state.paired && !session.paired) showPair();
    return session;
  } catch {
    setConnection(false, 'Disconnected');
    return null;
  }
}

function scheduleChat(delay = 400) {
  if (state.chatTimer && delay > 0) return;
  clearTimeout(state.chatTimer);
  state.chatTimer = setTimeout(() => {
    state.chatTimer = null;
    loadChat(false);
  }, delay);
}

function scheduleList(delay = 400) {
  clearTimeout(state.listTimer);
  state.listTimer = setTimeout(() => loadList(false), delay);
}

function showWorkspace() {
  state.paired = true;
  $('pair-screen').hidden = true;
  $('workspace').hidden = false;
  state.stream?.close();
  state.stream = new EventSource('/api/events');
  state.stream.addEventListener('update', async event => {
    const data = JSON.parse(event.data);
    if (!data.threadId || !state.connected) {
      const session = await syncConnection();
      if (session?.connected && state.paired) {
        scheduleList();
        scheduleChat(0);
        if (state.chatId && (!state.options || !state.accessOptions)) refreshSelection();
      }
      return;
    }
    if (data.threadId === state.chatId) scheduleChat(data.immediate ? 0 : 400);
    if (data.list) scheduleList();
  });
  state.stream.addEventListener('error', () => {
    setConnection(false, 'Reconnecting');
    syncConnection();
  });
  if (state.connected) scheduleList(0);
}

function activity(chat, isActive = false) {
  if (chat?.attention === 'approval') return 'Waiting for approval';
  if (chat?.attention === 'reply') return 'Waiting for reply';
  return chat?.status === 'active' || isActive ? 'Working' : '';
}

function renderList() {
  const rows = state.chats.map(chat => {
    const button = node('button', 'chat-row');
    button.type = 'button';
    button.setAttribute('aria-current', String(chat.id === state.chatId));
    button.append(node('strong', null, chat.title));
    const status = activity(chat);
    if (status) button.append(node('span', chat.attention ? 'running attention' : 'running', status));
    if (chat.cwd) button.append(node('small', null, chat.cwd));
    button.addEventListener('click', () => selectChat(chat.id, true));
    return button;
  });
  if (!rows.length) rows.push(node('p', 'empty', $('search').value ? 'No matching chats.' : 'No chats yet.'));
  $('chats').replaceChildren(...rows);
  $('more-chats').hidden = !state.listCursor;
}

async function loadList(more) {
  if (!state.connected || !state.paired) return;
  const revision = ++state.listRevision;
  try {
    const data = await api('/api/chats', { cursor: more ? state.listCursor : null, search: $('search').value.trim() });
    if (revision !== state.listRevision || !state.paired) return;
    const combined = new Map((more ? state.chats : []).map(chat => [chat.id, chat]));
    for (const chat of data.chats) combined.set(chat.id, chat);
    state.chats = [...combined.values()];
    state.listCursor = data.cursor;
    showError('list-error', '');
    if (!state.chatId && !$('search').value) {
      const saved = localStorage.getItem('codex-phone-chat');
      const preferred = state.chats.find(chat => chat.id === saved) || state.chats.find(chat => chat.id === data.preferred);
      if (preferred) selectChat(preferred.id, false);
    }
    renderList();
  } catch (error) {
    if (revision === state.listRevision && state.paired) showError('list-error', error.message);
  }
}

function selectChat(id, show) {
  if (show) $('workspace').dataset.view = 'chat';
  if (state.chatId === id) {
    if (id === NEW_CHAT && !state.options) refreshSelection();
    else if (!state.snapshot) scheduleChat(0);
    return;
  }
  const isNew = id === NEW_CHAT;
  state.chatRevision++;
  state.chatId = id;
  state.snapshot = null;
  state.options = null;
  state.accessOptions = null;
  state.older = [];
  state.prompts.clear();
  state.openedTools.clear();
  state.attachmentPreviews.clear();
  $('prompts').replaceChildren();
  if (!isNew) localStorage.setItem('codex-phone-chat', id);
  $('draft').value = state.drafts.get(id) || '';
  renderPendingFiles();
  const chat = state.chats.find(candidate => candidate.id === id);
  $('chat-title').textContent = chat?.title ?? (isNew ? 'New chat' : 'Chat');
  $('chat-path').textContent = chat?.cwd ?? '';
  $('chat-path').hidden = !chat?.cwd;
  $('workspace-picker').hidden = !isNew;
  $('bottom').hidden = !isNew;
  $('messages').replaceChildren(...(isNew ? [] : [node('p', 'empty', 'Loading conversation…')]));
  showError('action-error', '');
  renderList();
  refreshSelection();
  if (!isNew) scheduleChat(0);
}

function replaceOptions(element, choices, selected) {
  element.replaceChildren(...choices.map(({ value, label }) => new Option(label, value)));
  element.value = selected;
}

function currentChoice() {
  const option = state.options;
  const saved = state.snapshot?.chat;
  const chosen = state.choices.get(state.chatId);
  const model = chosen?.model ?? saved?.model ?? option?.model ?? '';
  const catalogModel = option?.models.find(entry => entry.id === model);
  const effort = (chosen ? chosen.effort : saved?.effort ?? option?.effort) ?? catalogModel?.defaultEffort ?? '';
  return { model, effort, catalogModel };
}

function renderModelControls() {
  const { model, effort, catalogModel } = currentChoice();
  const models = (state.options?.models ?? []).map(entry => ({ value: entry.id, label: entry.label }));
  if (!catalogModel) models.unshift({ value: model, label: model || 'Codex default' });
  replaceOptions($('model'), models, model);
  const efforts = (catalogModel?.efforts ?? []).map(value => ({ value, label: effortLabels[value] ?? value }));
  if (!efforts.some(entry => entry.value === effort)) {
    efforts.unshift({ value: effort, label: effortLabels[effort] ?? (effort || 'Default') });
  }
  replaceOptions($('effort'), efforts, effort);
  updateComposer();
}

function renderAccessControl() {
  const isNew = state.chatId === NEW_CHAT;
  const options = state.accessOptions;
  const current = state.snapshot?.chat.access ?? options?.current;
  const fallback = isNew ? 'Codex default' : 'Keep current access';
  const defaultLabel = current ? (isNew ? 'Codex default · ' : 'Current · ') + current : fallback;
  const available = (options?.profiles ?? []).map(profile => ({ value: profile.id, label: profile.label }));
  const selected = isNew ? (state.newAccess ?? options?.preferred ?? '') : '';
  replaceOptions($('access'), [{ value: '', label: defaultLabel }, ...available],
    available.some(option => option.value === selected) ? selected : '');
  updateComposer();
}

async function refreshSelection() {
  const revision = ++state.optionRevision;
  const id = state.chatId;
  const isNew = id === NEW_CHAT;
  state.options = null;
  state.accessOptions = null;
  showError('model-status', '');
  showError('access-status', '');
  renderModelControls();
  renderAccessControl();
  if (!state.connected || !state.paired) return;

  if (isNew) {
    try {
      const folders = await api('/api/workspaces');
      if (state.optionRevision !== revision) return;
      const folder = folders.find(choice => choice.path === state.newWorkspace) ?? folders[0];
      state.newWorkspace = folder?.path ?? '';
      replaceOptions($('project'), folders.map(value => ({ value: value.path, label: value.name })), state.newWorkspace);
      updateComposer();
      if (!folder) return;
    } catch (error) {
      if (state.optionRevision === revision && state.paired) showError('action-error', error.message);
      return;
    }
  }

  const params = isNew ? { cwd: state.newWorkspace } : { id };
  await Promise.all([
    api('/api/models', params).then(options => {
      if (state.optionRevision !== revision) return;
      state.options = options;
      const choice = state.choices.get(id);
      const model = options.models.find(entry => entry.id === choice?.model);
      if (choice && (!model || (choice.effort && !model.efforts.includes(choice.effort)))) state.choices.delete(id);
      renderModelControls();
    }).catch(error => {
      if (state.optionRevision === revision && state.paired) showError('model-status', error.message);
    }),
    api('/api/access', params).then(options => {
      if (state.optionRevision !== revision) return;
      state.accessOptions = options;
      renderAccessControl();
    }).catch(error => {
      if (state.optionRevision === revision && state.paired) showError('access-status', error.message);
    }),
  ]);
}

const toolLabels = {
  commandExecution: 'Command', fileChange: 'Files', webSearch: 'Web search',
  mcpToolCall: 'Tool', dynamicToolCall: 'Tool', collabAgentToolCall: 'Agent',
};
const toolStatuses = { inProgress: 'Running', completed: 'Finished', failed: 'Failed', declined: 'Declined' };

function renderFiles(item) {
  const container = node('div', 'shared-files');
  for (const file of item.attachments ?? []) {
    const key = item.id + ':' + file.id;
    let entry = state.attachmentPreviews.get(key);
    if (!entry) {
      entry = node('div', 'shared-file');
      if (file.image) {
        const image = node('img');
        image.src = query('/api/file', { asset: file.id });
        image.alt = file.name;
        image.loading = 'lazy';
        entry.append(image);
      }
      const download = node('a', null, file.name);
      download.href = query('/api/file', { asset: file.id, download: '1' });
      download.download = file.name;
      download.setAttribute('aria-label', 'Download ' + file.name);
      entry.append(download);
      state.attachmentPreviews.set(key, entry);
      if (state.attachmentPreviews.size > 200) state.attachmentPreviews.delete(state.attachmentPreviews.keys().next().value);
    }
    container.append(entry);
  }
  return container;
}

function renderItem(item) {
  if (item.type in toolLabels) {
    const element = node('details', 'tool');
    element.open = state.openedTools.has(item.id);
    element.addEventListener('toggle', () => {
      // A detached element can emit a final toggle while the next snapshot is rendering.
      if (!element.isConnected) return;
      if (element.open) state.openedTools.add(item.id);
      else state.openedTools.delete(item.id);
    });
    const status = toolStatuses[item.status];
    element.append(node('summary', null, toolLabels[item.type] + (status ? ' · ' + status : '')));
    if (item.text) element.append(node('p', null, item.text));
    return element;
  }
  if (!item.text && !item.attachments?.length) return null;
  const user = ['userMessage', 'steeringUserMessage'].includes(item.type);
  const message = node('div', 'message ' + (user ? 'user' : 'agent'));
  const label = user ? 'You' : item.type === 'plan' ? 'Plan' : item.phase === 'commentary' ? 'Progress' : 'Codex';
  message.append(node('strong', null, label));
  if (item.text) message.append(node('div', 'content', item.text));
  if (item.attachments?.length) message.append(renderFiles(item));
  return message;
}

function renderTimeline(snapshot, olderPage) {
  const el = $('timeline');
  const scrollHeight = el.scrollHeight;
  const scrollTop = el.scrollTop;
  const atEnd = scrollHeight - el.clientHeight - scrollTop < 120;
  const turns = new Map(state.older.map(turn => [turn.id, turn]));
  for (const turn of snapshot.turns) turns.set(turn.id, turn);
  const rendered = [];
  if (state.olderCursor) {
    const more = node('button', 'subtle load', 'Older messages');
    more.type = 'button';
    more.onclick = () => { more.disabled = true; loadChat(true); };
    rendered.push(more);
  }
  for (const turn of turns.values()) {
    const group = node('article', 'turn');
    for (const item of turn.items) {
      const renderedItem = renderItem(item);
      if (renderedItem) group.append(renderedItem);
    }
    if (turn.plan?.length && turn.status === 'inProgress') {
      const plan = node('ol', 'plan');
      for (const step of turn.plan) {
        const entry = node('li', null, step.step);
        entry.dataset.status = step.status;
        plan.append(entry);
      }
      group.append(plan);
    }
    if (turn.error) group.append(node('p', 'error', turn.error));
    if (group.childElementCount) rendered.push(group);
  }
  if (!rendered.length) rendered.push(node('p', 'empty', snapshot.activeId ? 'Codex is working…' : 'No messages in this chat.'));
  $('messages').replaceChildren(...rendered);
  if (olderPage) el.scrollTop = scrollTop + el.scrollHeight - scrollHeight;
  else if (atEnd || !state.didRender) el.scrollTop = el.scrollHeight;
  state.didRender = true;
}

function questionForm(prompt, key) {
  const form = node('form', 'prompt');
  const heading = prompt.desktop ? 'Desktop response required' : prompt.decisions ? 'Approval required' : 'Codex needs a reply';
  form.append(node('h3', null, heading));
  const error = node('p', 'error');
  error.hidden = true;

  async function answer(body) {
    error.hidden = true;
    const controls = Array.from(form.elements);
    controls.forEach(el => { el.disabled = true; });
    try {
      await api('/api/answer', { id: state.chatId }, { ...body, key: prompt.key, async: prompt.async, turnId: prompt.turnId });
      scheduleChat(0);
    } catch (failure) {
      error.hidden = false;
      error.textContent = failure.message;
      controls.forEach(el => { el.disabled = false; });
    }
  }

  if (prompt.desktop) {
    form.append(node('p', null, prompt.desktop));
    return form;
  }
  if (prompt.decisions) {
    form.append(node('p', null, prompt.question), node('p', 'prompt-details', prompt.details.join('\n')));
    const controls = node('div', 'prompt-actions');
    for (const decision of prompt.decisions) {
      const scopeId = 'approval-scope-' + ++approvalScopeId;
      if (decision.scope) {
        const scope = node('p', 'prompt-details', decision.scope);
        scope.id = scopeId;
        form.append(scope);
      }
      const button = node('button', decision.value === 'accept' ? 'primary' : 'subtle', decision.label);
      button.type = 'button';
      if (decision.scope) button.setAttribute('aria-describedby', scopeId);
      button.onclick = () => answer({ decision: decision.value });
      controls.append(button);
    }
    form.append(controls, error);
    return form;
  }
  const readers = prompt.questions.map((question, index) => {
    const wrapper = node('fieldset');
    wrapper.append(node('legend', null, question.question));
    const options = question.options ?? [];
    const radios = [];
    for (const option of options) {
      const label = node('label', 'option');
      const radio = node('input');
      radio.type = 'radio';
      radio.name = key + '-' + index;
      radio.value = option.label;
      radios.push(radio);
      const content = node('span', null, option.label);
      if (option.description) content.append(node('small', null, option.description));
      label.append(radio, content);
      wrapper.append(label);
    }
    let input;
    if (question.other || !options.length) {
      input = node('input');
      input.type = question.secret ? 'password' : 'text';
      input.maxLength = 4000;
      input.autocomplete = 'off';
      input.placeholder = options.length ? 'Or type your own answer' : 'Your answer';
      input.setAttribute('aria-label', 'Your answer to ' + question.question);
      input.oninput = () => radios.forEach(radio => { radio.checked = false; });
      radios.forEach(radio => { radio.onchange = () => { if (radio.checked) input.value = ''; }; });
      wrapper.append(input);
    }
    form.append(wrapper);
    return () => radios.find(radio => radio.checked)?.value || input?.value || '';
  });
  const submit = node('button', 'primary', 'Send answer');
  submit.type = 'submit';
  form.append(error, submit);
  form.addEventListener('submit', event => {
    event.preventDefault();
    const answers = readers.map(read => read());
    if (answers.some(value => !value.trim())) {
      error.textContent = 'Answer each question.';
      error.hidden = false;
      return;
    }
    answer({ answers });
  });
  return form;
}

function renderPrompts(snapshot) {
  const active = snapshot.turns.find(turn => turn.id === snapshot.activeId);
  const async = (active?.items ?? []).filter(item => item.questions?.length).map(item => ({
    key: item.id, async: true, turnId: active.id,
    questions: item.questions.filter(question => !active.answered.includes(question.id)),
  })).filter(prompt => prompt.questions.length);
  const prompts = [...snapshot.prompts, ...async];
  const next = new Map();
  const container = $('prompts');
  for (const prompt of prompts) {
    const key = String(prompt.async) + prompt.key + JSON.stringify(prompt.questions?.map(question => question.id));
    const form = state.prompts.get(key) ?? questionForm(prompt, key);
    next.set(key, form);
    if (!container.contains(form)) container.append(form);
  }
  for (const [key, form] of state.prompts) if (!next.has(key)) form.remove();
  state.prompts = next;
}

function renderPendingFiles() {
  const list = $('pending-files');
  const id = state.chatId;
  const files = state.files.get(id) ?? [];
  list.replaceChildren(...files.map(entry => {
    const row = node('li');
    const remove = node('button', 'subtle', 'Remove');
    remove.type = 'button';
    remove.setAttribute('aria-label', 'Remove ' + entry.file.name);
    remove.onclick = () => {
      state.files.set(id, (state.files.get(id) ?? []).filter(file => file !== entry));
      renderPendingFiles();
      updateComposer();
    };
    row.append(node('span', null, entry.file.name), remove);
    return row;
  }));
  list.hidden = !files.length;
}

async function uploadFiles(files, chatId) {
  const ids = [];
  for (const entry of files) {
    if (!entry.id) {
      if (state.chatId === chatId) showError('action-error', 'Uploading ' + entry.file.name + '…');
      const response = await fetch(query('/api/upload', { name: entry.file.name }), {
        method: 'POST', body: entry.file, headers: { 'Content-Type': 'application/octet-stream' },
      });
      if (response.status === 401 && state.paired) showPair();
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      entry.id = result.id;
    }
    ids.push(entry.id);
  }
  if (files.length && state.chatId === chatId) showError('action-error', '');
  return ids;
}

function updateComposer() {
  const snapshot = state.snapshot;
  const isActive = Boolean(snapshot?.activeId || snapshot?.chat.status === 'active');
  const status = activity(snapshot?.chat, isActive);
  const isNew = state.chatId === NEW_CHAT;
  const isSending = state.sending.has(state.chatId);
  const accessSaving = state.accessWrites.has(state.chatId);
  $('turn-status').textContent = status;
  $('turn-status').hidden = !status;
  $('turn-status').classList.toggle('attention', Boolean(snapshot?.chat.attention));
  $('send').textContent = isActive ? 'Steer' : 'Send';
  $('new-chat').disabled = !state.connected;
  const pending = state.files.get(state.chatId)?.length ?? 0;
  $('attach').disabled = !state.connected || !(isNew ? state.newWorkspace : snapshot?.canSend) || isSending || pending >= MAX_FILES;
  $('pending-files').querySelectorAll('button').forEach(button => { button.disabled = isSending; });
  $('send').disabled = !state.connected || !(isNew ? state.newWorkspace : snapshot?.canSend) || (!pending && !$('draft').value.trim()) ||
    isSending || accessSaving || (isActive && !snapshot.activeId);
  $('project').disabled = !state.connected || isSending;
  $('model').disabled = !state.connected || isActive || isSending || !state.options?.models.length;
  const { catalogModel } = currentChoice();
  $('effort').disabled = $('model').disabled || !catalogModel?.efforts.length;
  $('access').disabled = !state.connected || isSending || accessSaving || !state.accessOptions?.profiles.length ||
    (!isNew && !snapshot?.canSend);
}

async function loadChat(more) {
  if (!state.chatId || state.chatId === NEW_CHAT || !state.connected || !state.paired) return;
  if (state.loadingChat === state.chatId) {
    if (more) state.queuedOlder = state.chatId;
    state.needsRefresh = true;
    return;
  }
  const id = state.chatId;
  state.loadingChat = id;
  const revision = state.chatRevision;
  try {
    const data = await api('/api/chat', { id, cursor: more ? state.olderCursor : null });
    if (revision !== state.chatRevision || !state.paired) return;
    if (more) {
      state.older = [...data.turns, ...state.older];
      state.olderCursor = data.cursor;
    } else {
      const changedModel = !state.snapshot || data.chat.model !== state.snapshot.chat.model || data.chat.effort !== state.snapshot.chat.effort;
      const changedAccess = data.chat.access !== state.snapshot?.chat.access;
      if (!state.snapshot) state.didRender = false;
      if (!state.older.length) state.olderCursor = data.cursor;
      state.snapshot = data;
      $('chat-title').textContent = data.chat.title;
      $('chat-path').textContent = data.chat.cwd;
      $('chat-path').hidden = !data.chat.cwd;
      $('bottom').hidden = false;
      renderPrompts(data);
      if (changedModel) renderModelControls();
      if (changedAccess) renderAccessControl();
      updateComposer();
    }
    renderTimeline(state.snapshot, more);
  } catch (error) {
    if (revision !== state.chatRevision || !state.paired) return;
    const retry = node('button', 'subtle load', 'Retry');
    retry.onclick = () => loadChat(more);
    if (!state.snapshot) $('messages').replaceChildren(node('p', 'error', error.message), retry);
    else showError('action-error', error.message);
  } finally {
    if (state.loadingChat === id) {
      state.loadingChat = null;
      if (state.queuedOlder === id) {
        state.queuedOlder = null;
        loadChat(true);
      } else if (state.needsRefresh) {
        state.needsRefresh = false;
        scheduleChat();
      }
    }
  }
}

$('back').onclick = () => { $('workspace').dataset.view = 'list'; };
$('new-chat').onclick = () => selectChat(NEW_CHAT, true);
$('project').onchange = () => {
  state.newWorkspace = $('project').value;
  state.newAccess = undefined;
  state.choices.delete(NEW_CHAT);
  refreshSelection();
};
$('model').onchange = () => {
  const model = state.options?.models.find(entry => entry.id === $('model').value);
  if (model) state.choices.set(state.chatId, { model: model.id,
    effort: model.efforts.includes(model.defaultEffort) ? model.defaultEffort : undefined });
  else state.choices.delete(state.chatId);
  renderModelControls();
};
$('effort').onchange = () => {
  const choice = { model: $('model').value, effort: $('effort').value };
  if (currentChoice().catalogModel?.efforts.includes(choice.effort)) state.choices.set(state.chatId, choice);
};
$('more-chats').onclick = () => loadList(true);
$('search').oninput = () => scheduleList(220);
$('draft').oninput = () => {
  state.drafts.set(state.chatId, $('draft').value);
  updateComposer();
};
$('access').onchange = async () => {
  const id = state.chatId;
  const access = $('access').value;
  showError('access-status', '');
  if (id === NEW_CHAT) {
    state.newAccess = access;
    return;
  }
  if (!access) return;
  const revision = state.chatRevision;
  state.accessWrites.add(id);
  updateComposer();
  try {
    const result = await api('/api/access', { id }, { access });
    if (state.chatRevision !== revision) return;
    if (result.current && state.snapshot) state.snapshot.chat.access = result.current;
    const active = Boolean(state.snapshot?.activeId);
    showError('access-status', active ? 'Access updated for the next turn.' : 'Access updated.');
    scheduleChat(0);
  } catch (error) {
    if (state.chatRevision === revision && state.paired) showError('access-status', error.message);
  } finally {
    state.accessWrites.delete(id);
    if (state.chatRevision === revision) renderAccessControl();
  }
};

$('attach').onclick = () => $('file-input').click();
$('file-input').onchange = () => {
  const input = $('file-input');
  const selected = Array.from(input.files);
  input.value = '';
  if (!selected.length) return;
  const files = state.files.get(state.chatId) ?? [];
  if (files.length + selected.length > MAX_FILES) {
    showError('action-error', 'Attach up to four files per message.');
    return;
  }
  if (selected.some(file => !file.size || file.size > MAX_UPLOAD)) {
    showError('action-error', 'Choose files between 1 byte and 20 MB each.');
    return;
  }
  state.files.set(state.chatId, [...files, ...selected.map(file => ({ file }))]);
  showError('action-error', '');
  renderPendingFiles();
  updateComposer();
};

$('compose').onsubmit = async event => {
  event.preventDefault();
  if ($('send').disabled) return;
  const id = state.chatId;
  const text = $('draft').value;
  const turnId = state.snapshot?.activeId;
  const choice = turnId ? undefined : state.choices.get(id);
  const files = state.files.get(id) ?? [];
  const cwd = state.newWorkspace;
  const access = state.accessOptions ? $('access').value : undefined;
  state.sending.add(id);
  updateComposer();
  showError('action-error', '');
  try {
    const uploads = await uploadFiles(files, id);
    if (id === NEW_CHAT) {
      const result = await api('/api/chats', null, { cwd, text, access, uploads, ...choice });
      if (!state.paired) return;
      if (result.error) {
        state.drafts.set(result.chat.id, text);
        state.files.set(result.chat.id, files);
        if (choice) state.choices.set(result.chat.id, choice);
      }
      state.drafts.delete(id);
      state.files.delete(id);
      state.choices.delete(id);
      state.newAccess = undefined;
      state.chats.unshift(result.chat);
      if (state.chatId === id) {
        selectChat(result.chat.id, true);
        showError('action-error', result.error);
      }
      scheduleList(0);
    } else {
      await api('/api/message', { id }, { text, turnId, action: turnId ? 'steer' : 'send', uploads, ...choice });
      state.files.delete(id);
      if (id === state.chatId) renderPendingFiles();
      if (choice && choice === state.choices.get(id)) state.choices.delete(id);
      if (state.drafts.get(id) === text) {
        state.drafts.delete(id);
        if (id === state.chatId) $('draft').value = '';
      }
    }
    scheduleChat(0);
  } catch (error) {
    if (error.status === 400 && /uploaded again/.test(error.message)) {
      for (const entry of files) delete entry.id;
    }
    if (id === state.chatId) showError('action-error', error.message);
  } finally {
    state.sending.delete(id);
    updateComposer();
  }
};
$('logout').onclick = async () => {
  try { await api('/api/logout', null, {}); showPair(); }
  catch (error) { showError('list-error', error.message); }
};

async function pair(code) {
  showError('pair-error', '');
  const button = $('pair-form').querySelector('button');
  button.disabled = true;
  try {
    await api('/api/pair', null, { code });
    $('pair-code').value = '';
    await syncConnection();
    showWorkspace();
  } catch (error) {
    showPair();
    showError('pair-error', error.message);
  } finally {
    button.disabled = false;
  }
}
$('pair-form').onsubmit = event => {
  event.preventDefault();
  pair($('pair-code').value);
};
document.addEventListener('visibilitychange', async () => {
  if (document.visibilityState === 'visible' && state.paired) {
    const session = await syncConnection();
    if (session?.connected && state.paired) {
      scheduleList(0);
      scheduleChat(0);
    }
  }
});

(async () => {
  const link = new URLSearchParams(location.hash.slice(1)).get('pair');
  if (link) {
    history.replaceState(null, '', location.pathname);
    await pair(link);
    return;
  }
  const session = await syncConnection();
  if (session?.paired) showWorkspace();
  else showPair();
})();
