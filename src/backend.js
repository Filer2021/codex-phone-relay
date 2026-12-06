const { EventEmitter } = require('node:events');
const { randomUUID } = require('node:crypto');
const { LineTap, parse, send, promptKey, effectiveAccess } = require('./wire');
const { allowedAccess, requestedAccess, configuredAccess, accessLabel } = require('./access');

const REPLY_START = '<send_user_message_question_reply>';
const REPLY_END = '</send_user_message_question_reply>';
const UPLOAD_NOTE = 'Attached files on this computer:\n';
const CATALOG_TTL = 60_000;
const decisionLabels = {
  accept: 'Approve once', acceptForSession: 'Approve for this session', decline: 'Decline', cancel: 'Cancel',
};

function approvalChoices(method, params) {
  const command = method === 'item/commandExecution/requestApproval';
  if (!command && method !== 'item/fileChange/requestApproval') return [];
  if (params.kind === 'stdin' || (params.networkApprovalContext && !params.command)) return [];
  const allowed = ['accept', 'decline', 'cancel'];
  if (!command && params.grantRoot) allowed.splice(1, 0, 'acceptForSession');
  if (command && params.proposedExecpolicyAmendment) {
    allowed.splice(1, 0, { acceptWithExecpolicyAmendment: { execpolicy_amendment: params.proposedExecpolicyAmendment } });
  }
  return (params.availableDecisions ?? allowed).flatMap((decision, index) => {
    if (typeof decision === 'string' && Object.hasOwn(decisionLabels, decision)) {
      return [{ value: decision, label: decisionLabels[decision], decision }];
    }
    const prefix = decision?.acceptWithExecpolicyAmendment?.execpolicy_amendment;
    if (command && Array.isArray(prefix) && prefix.length && prefix.every(word => typeof word === 'string')) {
      return [{ value: 'similar-' + index, label: 'Approve similar commands',
        scope: 'Matching command prefix: ' + JSON.stringify(prefix), decision }];
    }
    return [];
  });
}

class RelayError extends Error {
  constructor(message, status = 400, rpcCode) {
    super(message);
    this.status = status;
    this.rpcCode = rpcCode;
  }
}

function short(value, size = 24000) {
  return typeof value === 'string' ? value.slice(0, size) : '';
}

function messageInput(text, files = []) {
  if (typeof text !== 'string' || text.length > 30000 || (!text.trim() && !files.length)) {
    throw new RelayError('Enter a message up to 30,000 characters, or attach a file.');
  }
  const notes = files.filter(file => !file.image).map(file => '- ' + JSON.stringify(file.path));
  const message = text.trim() ? text : 'Please review the attachments.';
  const input = notes.length ? message + '\n\n' + UPLOAD_NOTE + notes.join('\n') : message;
  return [...textInput(input), ...files.filter(file => file.image).map(file => ({ type: 'localImage', path: file.path }))];
}

function textInput(text) {
  return [{ type: 'text', text, text_elements: [] }];
}

function threadSummary(thread) {
  return {
    id: thread.id, title: short(thread.name || thread.preview || 'New chat', 180),
    cwd: short(thread.cwd, 600), updatedAt: thread.updatedAt, status: thread.status?.type,
    model: thread.model ?? null, effort: thread.reasoningEffort ?? null,
  };
}

function splitReply(text) {
  const start = text.lastIndexOf(REPLY_START);
  if (start === -1 || !text.trimEnd().endsWith(REPLY_END)) return null;
  try {
    const replies = JSON.parse(text.trimEnd().slice(start + REPLY_START.length, -REPLY_END.length));
    return (Array.isArray(replies) ? replies : [replies])
      .filter(reply => typeof reply.questionItemId === 'string' && typeof reply.answer === 'string');
  } catch { return null; }
}

function answeredQuestionIds(items) {
  return [...items].filter(item => ['userMessage', 'steeringUserMessage'].includes(item.type))
    .flatMap(item => (item.content ?? item.input ?? []).flatMap(value =>
      value.type === 'text' ? (splitReply(value.text) ?? []).map(reply => reply.questionItemId) : []));
}

function asyncQuestionId(itemId, index) {
  return JSON.stringify(['request_user_input_async', itemId, index]);
}

function itemView(item) {
  const { id, type } = item;
  const base = { id, type, status: item.status };
  switch (type) {
    case 'userMessage':
    case 'steeringUserMessage': {
      const text = (item.content ?? item.input ?? []).filter(value => value.type === 'text').map(value => value.text).join('\n');
      const replies = splitReply(text);
      return { ...base, text: short(replies ? replies.map(reply => reply.answer).join('\n') : text || 'Attachment') };
    }
    case 'agentMessage':
      return { ...base, text: short(item.text, 150000), phase: item.phase,
        questions: item.questions?.map((question, index) => ({
          id: asyncQuestionId(id, index),
          question: short(question.title, 3000),
          options: question.options?.map(label => ({ label: short(label, 450) })),
          other: true,
        })) };
    case 'imageGeneration':
      return { ...base, text: item.status === 'completed' ? '' : 'Image generation ' + short(item.status, 40) };
    case 'plan':
      return { ...base, text: short(item.text) };
    case 'commandExecution':
      return { ...base, text: short(item.command, 400) };
    case 'fileChange':
      return { ...base, text: (item.changes ?? []).slice(0, 15).map(change => short(change.path, 300)).join('\n') };
    case 'webSearch':
      return { ...base, text: short(item.query, 300) };
    case 'dynamicToolCall':
    case 'mcpToolCall':
      return { ...base, text: short(item.tool, 200) };
    case 'collabAgentToolCall':
      return { ...base, text: short(item.prompt || item.tool, 300) };
    default:
      return null;
  }
}

function promptView(message, secure) {
  const { method, params, id } = message;
  const base = { key: promptKey(id) };
  if (method === 'item/tool/requestUserInput') {
    if (!secure && params.questions.some(question => question.isSecret)) {
      return { ...base, desktop: 'A private answer is needed. Open Codex on the desktop or use HTTPS.' };
    }
    return {
      ...base,
      questions: params.questions.map(question => ({
        id: question.id, question: short(question.question, 3000), secret: question.isSecret,
        other: question.isOther, options: question.options?.map(option => ({
          label: short(option.label, 450), description: short(option.description, 1000),
        })),
      })),
    };
  }
  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    const decisions = approvalChoices(method, params).map(({ value, label, scope }) => ({ value, label, scope }));
    if (!decisions.length) return { ...base, desktop: 'Codex needs a desktop approval for this action.' };
    return { ...base, question: method.includes('commandExecution') ? 'Approve this command?' : 'Approve file changes?',
      details: [short(params.command, 4000), short(params.cwd || params.grantRoot, 600), short(params.reason, 2000)].filter(Boolean),
      decisions,
    };
  }
  return { ...base, desktop: 'Codex needs a permission or verification response on the desktop.' };
}

function validatedAnswers(questions, values) {
  if (!Array.isArray(values) || values.length !== questions.length) throw new RelayError('Answer each question.');
  return questions.map((question, index) => {
    const value = values[index];
    if (typeof value !== 'string' || !value.trim() || value.length > 4000) {
      throw new RelayError('Enter an answer of 1 to 4,000 characters.');
    }
    if (question.options?.length && !question.other && !question.options.some(option => option.label === value)) {
      throw new RelayError('Choose one of the offered answers.');
    }
    return value;
  });
}

class Backend extends EventEmitter {
  constructor() {
    super();
    this.calls = new Map();
    this.catalogs = new Map();
    this.newThreads = new Map();
    this.prompts = new Map();
    this.live = new Map();
    this.writes = new Set();
    this.sequence = 0;
    this.preferred = null;
    this.ready = false;
  }

  attach(socket) {
    if (this.socket && !this.socket.destroyed) return socket.destroy();
    this.socket = socket;
    socket.on('error', () => {});
    socket.on('close', () => {
      if (this.socket !== socket) return;
      this.ready = false;
      this.prompts.clear();
      for (const call of this.calls.values()) call.finish(new RelayError('Waiting for Codex to reconnect.', 503));
      this.emit('update', {});
    });
    socket.pipe(new LineTap(line => {
      const frame = parse(line);
      if (frame) this.receive(frame);
    }, false));
  }

  receive(frame) {
    const { kind, message } = frame;
    if (kind === 'hello') {
      if (this.backendId !== frame.backendId) {
        this.live.clear();
        this.catalogs.clear();
        this.newThreads.clear();
        this.preferred = frame.preferred ?? null;
      }
      this.backendId = frame.backendId;
      this.idPrefix = frame.idPrefix;
      this.ready = frame.initialized;
      this.prompts = new Map(frame.prompts.map(prompt => [promptKey(prompt.id), prompt]));
      for (const state of frame.states) {
        Object.assign(this.state(state.threadId), { activeId: state.turnId, status: state.status, activeFlags: state.activeFlags, access: state.access });
      }
      this.emit('update', {});
    } else if (kind === 'initialized') {
      this.ready = true;
      this.emit('update', {});
    } else if (kind === 'response') {
      const call = this.calls.get(message.id);
      call?.finish(message.error
        ? new RelayError(short(message.error.message, 900), 409, message.error.code)
        : null, message.result);
    } else if (kind === 'answerResult') {
      this.calls.get(frame.id)?.finish(frame.pending ? null : new RelayError('This question has already closed.', 409));
    } else if (kind === 'event') {
      this.event(message);
    } else if (kind === 'prompt') {
      this.prompts.set(promptKey(message.id), message);
      this.emit('update', { threadId: message.params.threadId, immediate: true, list: true });
    } else if (kind === 'answered') {
      const prompt = this.prompts.get(promptKey(frame.id));
      this.prompts.delete(promptKey(frame.id));
      if (prompt) this.emit('update', { threadId: prompt.params.threadId, immediate: true, list: true });
    } else if (kind === 'access' && frame.threadId) {
      this.state(frame.threadId).access = frame.access;
      this.emit('update', { threadId: frame.threadId, immediate: true });
    } else if (kind === 'desktopRequest' && frame.threadId) {
      this.preferred = frame.threadId;
    }
  }

  state(id) {
    if (!this.live.has(id)) {
      this.live.set(id, { overlays: new Map(), plans: new Map(), updateVersion: 0 });
      if (this.live.size > 200) this.live.delete(this.live.keys().next().value);
    }
    return this.live.get(id);
  }

  event({ method, params }) {
    const { threadId, turnId } = params;
    if (!threadId) return;
    const state = this.state(threadId);
    state.updateVersion += 1;
    const immediate = ['turn/started', 'turn/completed', 'thread/status/changed', 'thread/settings/updated', 'serverRequest/resolved'].includes(method);

    if (method === 'thread/status/changed') {
      state.status = params.status.type;
      state.activeFlags = params.status.activeFlags ?? [];
    }
    if (method === 'thread/settings/updated') state.access = effectiveAccess(params.threadSettings);
    if (method === 'turn/started') this.newThreads.delete(threadId);
    if (method === 'turn/started' || method === 'turn/completed') {
      const turn = params.turn;
      state.activeId = method === 'turn/started' ? turn.id : null;
      state.status = method === 'turn/started' ? 'active' : 'idle';
      const overlay = this.overlay(state, turn.id);
      overlay.status = turn.status;
      for (const item of turn.items ?? []) overlay.items.set(item.id, item);
      if (method === 'turn/completed') {
        state.asyncAnswers = undefined;
        state.activeFlags = [];
        for (const [key, message] of this.prompts) {
          if (message.params.threadId === threadId && message.params.turnId === turn.id) this.prompts.delete(key);
        }
      }
    }
    if (method === 'serverRequest/resolved') this.prompts.delete(promptKey(params.requestId));
    if (method === 'turn/plan/updated') state.plans.set(turnId, params.plan);
    if (method === 'item/started' || method === 'item/completed') {
      const item = params.item;
      if (itemView(item)) this.overlay(state, turnId).items.set(item.id, item);
    }
    if (method === 'item/agentMessage/delta' || method === 'item/plan/delta') {
      const { items } = this.overlay(state, turnId);
      const item = items.get(params.itemId) ?? { id: params.itemId,
        type: method === 'item/plan/delta' ? 'plan' : 'agentMessage', text: '' };
      items.set(item.id, { ...item, text: short(item.text + params.delta, 150000) });
    }
    const questionChanged = method === 'item/completed' && (
      params.item.questions?.length || answeredQuestionIds([params.item]).length
    );
    this.emit('update', {
      threadId, immediate,
      list: method.startsWith('thread/') || immediate || Boolean(questionChanged),
    });
  }

  overlay(state, turnId) {
    if (!state.overlays.has(turnId)) {
      state.overlays.set(turnId, { id: turnId, items: new Map() });
      if (state.overlays.size > 5) {
        const earliest = state.overlays.keys().next().value;
        state.plans.delete(earliest);
        state.overlays.delete(earliest);
      }
    }
    return state.overlays.get(turnId);
  }

  rpc(method, params) {
    if (!this.ready) return Promise.reject(new RelayError('Waiting for the Codex window.', 503));
    if (this.calls.size >= 32) return Promise.reject(new RelayError('The relay is busy. Try again in a moment.', 429));
    const id = this.idPrefix + ++this.sequence;
    return new Promise((resolve, reject) => {
      const finish = (error, result) => {
        clearTimeout(timer);
        this.calls.delete(id);
        if (error) reject(error);
        else resolve(result);
      };
      const timer = setTimeout(() => finish(new RelayError('Codex took too long to respond. Check the chat before retrying.', 504)), 20000);
      this.calls.set(id, { finish });
      if (!send(this.socket, { kind: 'rpc', message: { id, method, params } })) {
        finish(new RelayError('Waiting for Codex to reconnect.', 503));
      }
    });
  }

  attention(thread, visibleTurn) {
    const state = this.live.get(thread.id);
    const flags = state?.activeFlags ?? thread.status?.activeFlags ?? [];
    const prompts = [...this.prompts.values()].filter(message => message.params.threadId === thread.id);
    if (flags.includes('waitingOnApproval') || prompts.some(message =>
      message.method === 'item/commandExecution/requestApproval' ||
      message.method === 'item/fileChange/requestApproval' || message.method === 'item/permissions/requestApproval')) return 'approval';
    if (flags.includes('waitingOnUserInput') || prompts.length) return 'reply';
    if (visibleTurn?.items.some(item => item.questions?.some(question => !visibleTurn.answered.includes(question.id)))) return 'reply';

    const activeItems = state?.overlays.get(state.activeId)?.items;
    if (!activeItems) return null;
    const answered = new Set([...answeredQuestionIds(activeItems.values()),
      ...[...(state.asyncAnswers?.values() ?? [])].flat()]);
    for (const item of activeItems.values()) {
      if (item.questions?.some((_, index) => !answered.has(asyncQuestionId(item.id, index)))) return 'reply';
    }
    return null;
  }

  presentThread(thread, visibleTurn) {
    const state = this.live.get(thread.id);
    return {
      ...threadSummary(thread), status: state?.status ?? thread.status?.type,
      access: accessLabel(state?.access), attention: this.attention(thread, visibleTurn),
    };
  }

  async list(cursor, searchTerm) {
    const { data, nextCursor } = await this.rpc('thread/list', {
      cursor, limit: 30, sortKey: 'updated_at', currentAccountOnly: true, searchTerm,
    });
    return { chats: data.map(thread => this.presentThread(thread)), cursor: nextCursor, preferred: this.preferred };
  }

  catalog(provider) {
    const key = provider ?? '';
    const saved = this.catalogs.get(key);
    if (saved?.until > Date.now()) return saved.promise;
    const promise = this.readCatalog(provider).catch(error => {
      if (this.catalogs.get(key)?.promise === promise) this.catalogs.delete(key);
      throw error;
    });
    this.catalogs.set(key, { promise, until: Date.now() + CATALOG_TTL });
    return promise;
  }

  async readCatalog(provider) {
    const models = new Map();
    const cursors = new Set();
    let cursor;
    do {
      const page = await this.rpc('model/list', { modelProvider: provider, includeHidden: false, limit: 50, cursor });
      for (const model of page.data) {
        if (model.hidden || typeof model.model !== 'string') continue;
        models.set(model.model, {
          id: model.model, label: short(model.displayName || model.model, 100),
          defaultEffort: model.defaultReasoningEffort,
          efforts: (model.supportedReasoningEfforts ?? []).map(option => option.reasoningEffort),
          default: model.isDefault,
        });
      }
      cursors.add(cursor);
      cursor = page.nextCursor;
    } while (cursor && !cursors.has(cursor));
    return [...models.values()];
  }

  async modelOptions(threadId, cwd) {
    if (threadId) {
      const { thread } = await this.readThread(threadId);
      const models = await this.catalog(thread.modelProvider);
      return { models, model: thread.model ?? null, effort: thread.reasoningEffort ?? null };
    }
    const { config } = await this.rpc('config/read', { cwd, includeLayers: false });
    const models = await this.catalog(config.model_provider);
    return {
      models, model: config.model ?? models.find(model => model.default)?.id ?? null,
      effort: config.model_reasoning_effort ?? null,
    };
  }

  async accessOptions(cwd) {
    const [requirementsResult, first] = await Promise.all([
      this.rpc('configRequirements/read', {}),
      this.rpc('permissionProfile/list', { cwd }),
    ]);
    const profiles = first.data.slice();
    const cursors = new Set();
    let cursor = first.nextCursor;
    while (cursor && !cursors.has(cursor)) {
      cursors.add(cursor);
      const page = await this.rpc('permissionProfile/list', { cwd, cursor });
      profiles.push(...page.data);
      cursor = page.nextCursor;
    }
    const requirements = requirementsResult.requirements;
    return { profiles: allowedAccess(profiles, requirements), requirements };
  }

  async accessChoices(threadId, cwd, newChatDefault) {
    const { thread } = threadId ? await this.readThread(threadId) : {};
    const folder = thread?.cwd ?? cwd;
    const { profiles, requirements } = await this.accessOptions(folder);
    if (threadId) {
      const current = this.state(threadId).access;
      return { profiles, current: accessLabel(current) };
    }
    const { config } = await this.rpc('config/read', { cwd, includeLayers: false });
    return {
      profiles, current: accessLabel(configuredAccess(config, requirements)),
      preferred: profiles.some(profile => profile.id === newChatDefault) ? newChatDefault : '',
    };
  }

  async validatedAccess(id, cwd) {
    if (typeof id !== 'string' || !id) throw new RelayError('Choose an available access level.');
    const { profiles } = await this.accessOptions(cwd);
    if (!profiles.some(profile => profile.id === id)) throw new RelayError('This access level is unavailable for the chat.');
    return requestedAccess(id);
  }

  async setAccess(threadId, id) {
    return this.write(threadId, async () => {
      const { thread } = await this.readThread(threadId);
      if (thread.canAcceptDirectInput === false) throw new RelayError('Manage access from the chat’s owner window.', 409);
      const requested = await this.validatedAccess(id, thread.cwd);
      if (thread.status?.type === 'notLoaded') await this.rpc('thread/resume', { threadId, excludeTurns: true });
      await this.rpc('thread/settings/update', { threadId, ...requested });
      return { current: accessLabel(this.state(threadId).access) };
    });
  }

  async validatedModel({ model, effort }, provider) {
    if (model === undefined && effort === undefined) return {};
    const models = await this.catalog(provider);
    const selected = models.find(option => option.id === model);
    if (!selected) throw new RelayError('Choose a model available for this chat.');
    if (effort !== undefined && !selected.efforts.includes(effort)) {
      throw new RelayError('Choose a reasoning effort supported by this model.');
    }
    return { model, effort };
  }

  async readThread(threadId) {
    try {
      return await this.rpc('thread/read', { threadId });
    } catch (error) {
      const draft = this.newThreads.get(threadId);
      if (!draft || !/not materialized|not found/i.test(error.message)) throw error;
      return { thread: draft };
    }
  }

  async create(cwd, body) {
    const input = messageInput(body.text, body.inputFiles);
    let choice = {};
    if (body.model !== undefined || body.effort !== undefined) {
      const { config } = await this.rpc('config/read', { cwd, includeLayers: false });
      choice = await this.validatedModel(body, config.model_provider);
    }
    const access = body.access ? await this.validatedAccess(body.access, cwd) : {};
    const started = await this.rpc('thread/start', { cwd, model: choice.model, ...access });
    const { thread } = started;
    this.state(thread.id).access = effectiveAccess(started);
    this.newThreads.set(thread.id, thread);
    if (this.newThreads.size > 32) this.newThreads.delete(this.newThreads.keys().next().value);

    try {
      await this.write(thread.id, () => this.startTurn(thread.id, input, choice));
      return { chat: threadSummary(thread) };
    } catch (error) {
      // The native thread already exists. Keep it selected so a retry uses the same chat.
      if (!(error instanceof RelayError)) throw error;
      return { chat: threadSummary(thread), error: error.message };
    }
  }

  startTurn(threadId, input, choice) {
    return this.rpc('turn/start', { threadId, input, clientUserMessageId: randomUUID(), ...choice });
  }

  async history(threadId, cursor, limit = 12) {
    try {
      return await this.rpc('thread/turns/list', { threadId, cursor, limit, itemsView: 'full', sortDirection: 'desc' });
    } catch (error) {
      if (!cursor && this.newThreads.has(threadId) && /not materialized|not found/i.test(error.message)) {
        return { data: [], nextCursor: null };
      }
      if (error.rpcCode !== -32601 || cursor) throw error;
      const { thread } = await this.rpc('thread/read', { threadId, includeTurns: true });
      return { data: thread.turns.slice(-limit).reverse(), nextCursor: null };
    }
  }

  async chat(threadId, cursor, secure, presentFiles) {
    const state = this.state(threadId);
    const [metadata, page] = await Promise.all([
      this.readThread(threadId),
      this.history(threadId, cursor),
    ]);
    const thread = metadata.thread;
    const turns = new Map();
    for (const turn of page.data.slice().reverse()) turns.set(turn.id, { ...turn, items: new Map(turn.items.map(item => [item.id, item])) });
    if (!cursor) {
      for (const overlay of state.overlays.values()) {
        let turn = turns.get(overlay.id);
        if (!turn) {
          if (overlay.id !== state.activeId && page.data.length >= 12) continue;
          turn = { id: overlay.id, status: overlay.status, items: new Map() };
          turns.set(turn.id, turn);
        }
        if (overlay.status) turn.status = overlay.status;
        for (const [id, item] of overlay.items) {
          const saved = turn.items.get(id);
          if (!saved || !saved.completedAtMs || item.completedAtMs) turn.items.set(id, item);
        }
      }
    }
    const view = [...turns.values()].map(turn => {
      const items = [...turn.items.values()];
      return { id: turn.id, status: turn.status, error: short(turn.error?.message, 600),
        items: items.flatMap(item => {
          const view = itemView(item);
          if (!view) return [];
          const attachments = presentFiles?.(item, thread.cwd);
          if (attachments?.length) {
            view.attachments = attachments;
            if (item.type === 'userMessage' || item.type === 'steeringUserMessage') {
              const marker = view.text.lastIndexOf('\n\n' + UPLOAD_NOTE);
              if (marker !== -1) view.text = view.text.slice(0, marker);
            }
          }
          return [view];
        }),
        answered: [...answeredQuestionIds(items),
          ...(turn.id === state.activeId ? [...(state.asyncAnswers?.values() ?? [])].flat() : [])],
        plan: state.plans.get(turn.id) };
    });
    const activeId = state.activeId || view.findLast(turn => turn.status === 'inProgress')?.id;
    return {
      chat: this.presentThread(thread, view.find(turn => turn.id === activeId)), turns: view, cursor: page.nextCursor,
      activeId: activeId ?? null, canSend: thread.canAcceptDirectInput !== false,
      prompts: [...this.prompts.values()].filter(message => message.params.threadId === threadId)
        .map(message => promptView(message, secure)),
    };
  }

  async write(threadId, action) {
    if (this.writes.has(threadId)) throw new RelayError('The previous action is still being sent.', 409);
    this.writes.add(threadId);
    try { return await action(); }
    finally { this.writes.delete(threadId); }
  }

  async message(threadId, { text, turnId, action, model, effort, inputFiles }) {
    const input = messageInput(text, inputFiles);
    if (action !== 'send' && action !== 'steer') throw new RelayError('Unknown message action.');
    await this.write(threadId, async () => {
      const { thread } = await this.readThread(threadId);
      if (thread.canAcceptDirectInput === false) throw new RelayError('This chat accepts messages from its owner window.', 409);
      if (action === 'steer') {
        if (!turnId || thread.status?.type !== 'active') throw new RelayError('The selected turn has ended. Your draft is still here.', 409);
        await this.steer(threadId, turnId, input);
        return;
      }
      if (thread.status?.type === 'active') throw new RelayError('This chat started a turn. Check its progress before sending.', 409);
      const choice = await this.validatedModel({ model, effort }, thread.modelProvider);
      if (thread.status?.type === 'notLoaded') await this.rpc('thread/resume', { threadId, excludeTurns: true });
      await this.startTurn(threadId, input, choice);
    });
  }

  steer(threadId, turnId, input) {
    return this.rpc('turn/steer', { threadId, expectedTurnId: turnId, input, clientUserMessageId: randomUUID() });
  }

  async answer(threadId, body, secure) {
    return this.write(threadId, async () => {
      if (body.async === true) {
        const snapshot = await this.chat(threadId, null, secure);
        const turn = snapshot.turns.find(candidate => candidate.id === snapshot.activeId);
        const item = turn?.items.find(candidate => candidate.id === body.key);
        const questions = item?.questions?.filter(question => !turn.answered.includes(question.id));
        if (!questions?.length || turn.id !== body.turnId) throw new RelayError('This question has already closed.', 409);
        const state = this.state(threadId);
        if (state.asyncAnswers?.has(item.id)) throw new RelayError('This question has already been answered.', 409);
        const answers = validatedAnswers(questions, body.answers);
        const reply = questions.map((question, index) => ({
          questionItemId: question.id, question: question.question, answer: answers[index],
        }));
        await this.steer(threadId, turn.id, textInput(REPLY_START + '\n' + JSON.stringify(reply) + '\n' + REPLY_END));
        if (state.activeId) {
          state.asyncAnswers ??= new Map();
          state.asyncAnswers.set(item.id, questions.map(question => question.id));
          this.emit('update', { threadId, immediate: true, list: true });
        }
        return;
      }
      const message = this.prompts.get(body.key);
      if (!message || message.params.threadId !== threadId) throw new RelayError('This question has already closed.', 409);
      const view = promptView(message, secure);
      let result;
      if (view.questions) {
        const answers = validatedAnswers(view.questions, body.answers);
        result = { answers: Object.fromEntries(view.questions.map((question, index) => [question.id, { answers: [answers[index]] }])) };
      } else {
        const decision = approvalChoices(message.method, message.params).find(choice => choice.value === body.decision);
        if (!decision) throw new RelayError(view.desktop || 'Choose one of the displayed responses.');
        result = { decision: decision.decision };
      }
      const key = this.idPrefix + ++this.sequence;
      await new Promise((resolve, reject) => {
        const finish = error => {
          clearTimeout(timer);
          this.calls.delete(key);
          if (error) reject(error);
          else resolve();
        };
        const timer = setTimeout(() => finish(new RelayError('The reply was not confirmed. Check the chat before retrying.', 504)), 5000);
        this.calls.set(key, { finish });
        if (!send(this.socket, { kind: 'answer', key, message: { id: message.id, result } })) {
          finish(new RelayError('Waiting for Codex to reconnect.', 503));
        }
      });
    });
  }
}

module.exports = { Backend, RelayError, UPLOAD_NOTE };
