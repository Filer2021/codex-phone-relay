const assert = require('node:assert/strict');
const test = require('node:test');
const http = require('node:http');
const fs = require('node:fs/promises');
const path = require('node:path');
const { startRig, THREAD_ID } = require('./rig');

test('pairs, shows live IDE activity, sends messages and answers on the same Codex connection', async t => {
  const rig = await startRig();
  t.after(() => rig.close());
  const { origin } = rig.app;
  const call = (route, options) => fetch(origin + route, {
    ...options, headers: { ...options?.headers, connection: 'close' },
  });
  const chat = '/api/chat?id=' + THREAD_ID;
  const answer = '/api/answer?id=' + THREAD_ID;
  const message = '/api/message?id=' + THREAD_ID;
  const body = data => ({ method: 'POST', body: JSON.stringify(data), headers: { origin, 'content-type': 'application/json' } });
  assert.equal((await call(chat)).status, 401);
  const invalidHost = await new Promise((resolve, reject) => {
    http.get(origin + '/api/chats', { headers: { host: '127.0.0.1:19999' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(invalidHost, 403);
  assert.equal((await call('/api/pair', { ...body({}), headers: { origin: 'http://example.com' } })).status, 403);

  const { code } = rig.app.pairCode();
  assert.equal((await call('/api/pair', body({ code: 'bad' }))).status, 403);
  const pairing = await call('/api/pair', body({ code }));
  assert.equal(pairing.status, 200);
  const cookieHeader = pairing.headers.get('set-cookie');
  assert.match(cookieHeader, /HttpOnly; SameSite=Strict/);
  const cookie = cookieHeader.split(';')[0];
  assert.equal((await call('/api/pair', body({ code }))).status, 200);
  assert.equal(rig.app.pairCode().code, code);
  await rig.restart();
  assert.equal(rig.app.pairCode().code, code);

  const get = async path => call(path, { headers: { cookie } }).then(async response => {
    assert.equal(response.status, 200);
    return response.json();
  });
  const post = (path, data) => {
    const options = body(data);
    return call(path, { ...options, headers: { ...options.headers, cookie } });
  };
  const list = await get('/api/chats');
  assert.equal(list.chats.length, 2);
  assert.equal(list.chats[0].id, THREAD_ID);
  assert.equal((await get('/api/chats?search=Another')).chats.length, 1);
  assert.equal((await get(chat)).turns[0].items[0].text, 'First message from the desktop');

  const models = await get('/api/models?id=' + THREAD_ID);
  assert.deepEqual(models.models.map(model => model.id), ['fixture-sol', 'fixture-mini']);
  assert.deepEqual(models.models[0].efforts, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  assert.equal((await get('/api/session')).window, 'Fixture window');
  assert.deepEqual((await get('/api/workspaces')).map(folder => folder.path), ['/projects/demo', '/projects/other']);
  assert.equal((await get('/api/models?cwd=%2Fprojects%2Fother')).model, 'fixture-sol');
  assert.equal((await post('/api/chats', { cwd: '/outside', text: 'Outside the open workspace' })).status, 400);
  assert.equal((await post('/api/chats', { cwd: '/projects/other', text: 'Invalid effort', model: 'fixture-mini', effort: 'ultra' })).status, 400);

  const newOptions = await get('/api/access?cwd=%2Fprojects%2Fother');
  assert.equal(newOptions.preferred, ':workspace');
  assert.ok(newOptions.profiles.some(profile => profile.id === ':danger-full-access'));
  await rig.request('fixture/requirements', { allowedApprovalPolicies: ['on-request'] });
  assert.equal((await get('/api/access?cwd=%2Fprojects%2Fother')).profiles.some(profile => profile.id === ':danger-full-access'), false);
  assert.equal((await post('/api/chats', { cwd: '/projects/other', text: 'Managed rejection', access: ':danger-full-access' })).status, 400);
  await rig.request('fixture/requirements', null);
  assert.equal((await post('/api/access?id=' + THREAD_ID, { access: 'made-up-access' })).status, 400);

  const creation = await post('/api/chats', { cwd: '/projects/other', text: 'A chat from the phone', model: 'fixture-sol', effort: 'ultra', access: ':danger-full-access' });
  assert.equal(creation.status, 200);
  const newChat = (await creation.json()).chat;
  assert.notEqual(newChat.id, THREAD_ID);
  assert.equal(newChat.cwd, '/projects/other');
  const newSnapshot = await get('/api/chat?id=' + newChat.id);
  assert.equal(newSnapshot.chat.title, 'A chat from the phone');
  assert.equal(newSnapshot.chat.effort, 'ultra');
  assert.equal(newSnapshot.chat.access, 'Full access');
  assert.deepEqual((await rig.request('fixture/readAccess', { threadId: newChat.id })).result,
    { access: ':danger-full-access', approval: 'never' });
  const change = await post('/api/access?id=' + newChat.id, { access: ':workspace' });
  assert.equal(change.status, 200);
  assert.deepEqual((await rig.request('fixture/readAccess', { threadId: newChat.id })).result,
    { access: ':workspace', approval: 'on-request' });
  assert.equal((await get('/api/chat?id=' + newChat.id)).chat.access, 'Ask for approval');
  assert.ok((await get('/api/chats')).chats.some(chat => chat.id === newChat.id));

  const failure = await post('/api/chats', { cwd: '/projects/demo', text: 'Simulated admission failure' });
  const unsent = await failure.json();
  assert.match(unsent.error, /Temporarily unable/);
  assert.equal((await post('/api/message?id=' + unsent.chat.id, { action: 'send', text: 'Retry the same new chat' })).status, 200);

  const stream = await call('/api/events', { headers: { cookie } });
  const reader = stream.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: update/);

  assert.equal((await post(message, { action: 'send', text: 'Invalid combination', model: 'fixture-mini', effort: 'ultra' })).status, 400);
  assert.equal((await post(message, { action: 'send', text: 'Continue the desktop chat', model: 'fixture-mini', effort: 'low' })).status, 200);
  await rig.waitFor(() => rig.backend.state(THREAD_ID).activeId === 'turn-1');
  assert.match(new TextDecoder().decode((await reader.read()).value), new RegExp(THREAD_ID));
  const continued = await get(chat);
  assert.equal(continued.turns.at(-1).items[0].text, 'Checking this project…');
  assert.equal(continued.chat.model, 'fixture-mini');
  assert.equal(continued.chat.effort, 'low');
  const listStatus = async () => (await get('/api/chats')).chats.find(chat => chat.id === THREAD_ID);
  assert.equal((await listStatus()).status, 'active');
  assert.equal((await listStatus()).attention, null);
  assert.equal(rig.received.some(frame => typeof frame.id === 'string' && frame.id.startsWith('phone-')), false);
  assert.equal((await post(message, { action: 'steer', text: 'Wait a moment', turnId: 'stale' })).status, 409);
  assert.equal((await post(message, { action: 'steer', text: 'Continue carefully', turnId: 'turn-1' })).status, 200);

  await rig.request('fixture/question');
  assert.equal((await listStatus()).attention, 'reply');
  const prompt = (await get(chat)).prompts[0];
  assert.equal(prompt.questions[0].question, 'Pick a color');
  assert.equal((await post(answer, { key: prompt.key, answers: ['Invalid'] })).status, 400);
  assert.equal((await post(answer, { key: prompt.key, answers: ['Green'] })).status, 200);
  assert.equal((await post(answer, { key: prompt.key, answers: ['Green'] })).status, 409);
  assert.ok((await get(chat)).turns.at(-1).items.some(item => item.text === 'Selected Green'));
  assert.equal((await listStatus()).attention, null);

  const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['git', 'status'] } };
  await rig.request('fixture/approval', {
    decisions: ['accept', amendment, 'acceptForSession', 'decline'], proposed: ['git'],
  });
  assert.equal((await listStatus()).attention, 'approval');
  const approval = (await get(chat)).prompts[0];
  const similar = approval.decisions.find(decision => decision.label === 'Approve similar commands');
  assert.match(similar.scope, /\["git","status"\]/);
  assert.ok(approval.decisions.some(decision => decision.value === 'acceptForSession'));
  assert.equal((await post(answer, { key: approval.key, decision: { forged: ['git'] } })).status, 400);
  assert.equal((await post(answer, { key: approval.key, decision: similar.value })).status, 200);
  await rig.waitFor(() => rig.backend.state(THREAD_ID).overlays.get('turn-1').items.size >= 4);
  assert.ok((await get(chat)).turns.at(-1).items.some(item => item.text === JSON.stringify(amendment)));

  await rig.request('fixture/approval', { decisions: ['accept', 'decline'], proposed: ['git'] });
  const onceOnly = (await get(chat)).prompts[0];
  assert.equal(onceOnly.decisions.some(decision => decision.value.startsWith('similar-')), false);
  assert.equal((await post(answer, { key: onceOnly.key, decision: 'similar-1' })).status, 400);
  assert.equal((await post(answer, { key: onceOnly.key, decision: 'accept' })).status, 200);

  await rig.request('fixture/asyncQuestion');
  assert.equal((await listStatus()).attention, 'reply');
  const data = await get(chat);
  const item = data.turns.at(-1).items.find(item => item.id === 'async-message');
  assert.equal(item.questions[0].question, 'How should I continue?');
  assert.equal((await post(answer, { key: item.id, async: true, turnId: data.activeId, answers: ['Finish'] })).status, 200);
  const update = (await get(chat)).turns.at(-1);
  assert.ok(update.answered.includes(item.questions[0].id));
  assert.ok(update.items.some(item => item.text === 'Finish'));
  assert.equal((await listStatus()).attention, null);

  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAwAAAAMCAIAAADZF8uwAAAAE0lEQVR4nGNQcplJEDGMKhqMigApMI9xIT6veQAAAABJRU5ErkJggg==', 'base64');
  const upload = async (name, payload) => {
    const response = await call('/api/upload?name=' + encodeURIComponent(name), {
      method: 'POST', headers: { cookie, origin, 'content-type': 'application/octet-stream' }, body: payload,
    });
    assert.equal(response.status, 201);
    return (await response.json()).id;
  };
  const imageId = await upload('photo.png', png);
  const documentId = await upload('Phone notes.txt', 'A message in the attached document.');
  assert.equal((await post(message, { action: 'steer', turnId: 'turn-1', text: '', uploads: [imageId, '../secrets'] })).status, 400);
  assert.equal((await post(message, { action: 'steer', turnId: 'turn-1', text: '', uploads: [imageId, documentId] })).status, 200);
  const uploadedChat = await get(chat);
  const uploaded = uploadedChat.turns.at(-1).items.find(item => item.attachments?.length === 2).attachments;
  assert.deepEqual(uploaded.map(file => file.name), ['Phone notes.txt', 'photo.png']);
  const uploadRoutes = uploaded.map(file => '/api/file?asset=' + file.id);
  assert.equal(await (await call(uploadRoutes[0], { headers: { cookie } })).text(), 'A message in the attached document.');
  assert.equal((await call(uploadRoutes[1], { headers: { cookie } })).headers.get('content-type'), 'image/png');

  const report = path.join(rig.generatedDirectory, 'Phone report.txt');
  const image = path.join(rig.generatedDirectory, 'Generated preview.png');
  const outside = path.join(rig.root, 'private-note.txt');
  const redirect = path.join(rig.generatedDirectory, 'fake-export.txt');
  await fs.writeFile(report, 'The reply document.');
  await fs.writeFile(image, png);
  await fs.writeFile(outside, 'This must stay private.');
  await fs.symlink(outside, redirect);
  await rig.request('fixture/share', { image, text: '[Report](<' + report + '>) [Symlink](<' + redirect + '>) [Private](<' + outside + '>)' });
  const items = (await get(chat)).turns.at(-1).items;
  const reportFiles = items.find(item => item.id === 'shared-files').attachments;
  assert.equal(reportFiles.length, 1);
  assert.equal(reportFiles[0].name, 'Phone report.txt');
  const reportUrl = '/api/file?asset=' + reportFiles[0].id;
  const download = await call(reportUrl, { headers: { cookie } });
  assert.match(download.headers.get('content-disposition'), /^attachment; filename\*=UTF-8''Phone%20report.txt$/);
  assert.equal(await download.text(), 'The reply document.');
  const imageFile = items.find(item => item.id === 'generated-preview').attachments[0];
  const imageUrl = '/api/file?asset=' + imageFile.id;
  assert.equal((await call(imageUrl)).status, 401);
  const portrait = await call(imageUrl, { headers: { cookie } });
  assert.equal(portrait.headers.get('content-type'), 'image/png');
  assert.deepEqual(Buffer.from(await portrait.arrayBuffer()), png);
  const saving = await call(imageUrl + '&download=1', { headers: { cookie } });
  assert.match(saving.headers.get('content-disposition'), /^attachment;/);
  assert.equal((await call('/api/file?asset=../private-note.txt', { headers: { cookie } })).status, 404);

  assert.equal((await post('/api/logout', {})).status, 200);
  assert.equal((await call(chat, { headers: { cookie } })).status, 401);
  await reader.cancel();

  const oldBrowser = (await call('/api/pair', body({ code }))).headers.get('set-cookie').split(';')[0];
  rig.app.pairing.rotate();
  const updatedCode = rig.app.pairCode().code;
  assert.notEqual(updatedCode, code);
  assert.equal((await call('/api/pair', body({ code }))).status, 403);
  assert.equal((await call(chat, { headers: { cookie: oldBrowser } })).status, 401);
  await rig.restart();
  assert.equal(rig.app.pairCode().code, updatedCode);
  const newBrowser = (await call('/api/pair', body({ code: updatedCode }))).headers.get('set-cookie').split(';')[0];
  assert.equal((await call(chat, { headers: { cookie: newBrowser } })).status, 200);
  rig.app.pairing.signOutAll();
  assert.equal((await call(chat, { headers: { cookie: newBrowser } })).status, 401);
  assert.equal(rig.app.pairCode().code, updatedCode);
});
