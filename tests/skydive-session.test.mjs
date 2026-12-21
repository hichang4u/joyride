import {test} from 'node:test';
import assert from 'node:assert/strict';
import timing from '../kernel/runtime/skydive/timing.json' with {type:'json'};
import {channelOptions, offerBody, typedSession} from '../kernel/runtime/skydive/session.mjs';

const session = {id:'one'};
const transport = {type:'webrtc', sdp:'test'};
const created = {type:'session.created', session};
const batch = {type:'computer.commands'};
const instruction = 'Open Display';
function setup(commands = (_, report) => report({command_id:'one',status:'succeeded'})) {
  const sent = [], calls = [];
  const client = typedSession({instruction, send:event => sent.push(event),
    linkChanged:up => calls.push(up ? 'resume' : 'pause'),
    redirect:() => calls.push('redirect'), ready:() => calls.push('ready'), close:() => calls.push('close'),
    commands:(event, report, skip) => { calls.push(event.type); return commands(event, report, skip); }});
  const receive = event => client.receive(JSON.stringify(event));
  const accept = overrides => receive({type:'input.accepted', delivery:'inference_transport',
    client_event_id:sent[0]?.event_id, submission_id:sent[0]?.submission_id, ...overrides});
  return {client, receive, accept, sent, calls};
}

test('fresh offer has a pre-negotiated channel and carries no instruction, account or history', () => {
  assert.deepEqual(channelOptions, {id:0, negotiated:true});
  assert.deepEqual(offerBody({type:'offer', sdp:'test', instruction}), {
    session:{type:'skydive',computer:{platform:'macos'}}, transport:{...transport,dcid:0}});
  assert.throws(() => typedSession({instruction:'   '}), /instruction/);
  assert.throws(() => offerBody({type:'answer', sdp:'test'}), /offer/);
  for (const bad of [null, {session, transport:{...transport, dcid:1}},
    {session, transport:{...transport,type:'answer'}}, {session:{id:''},transport},
    {session,transport:{...transport,sdp:''}}]) {
    const {client} = setup();
    assert.throws(() => client.answer(bad));
    client.stop();
  }
});

test('live mic starts only on the matching session, without a synthetic text turn', async () => {
  const sent = [];
  const client = typedSession({voice:true, send:e => sent.push(e), ready:() => sent.push('ready')});
  client.answer({session,transport});
  assert.deepEqual(sent, []);
  await client.receive(JSON.stringify(created));
  assert.deepEqual(sent, ['ready']);
  client.disconnect();
  assert.equal(sent[1].type,'session.close');
  assert.throws(() => typedSession({voice:true,instruction:'fake'}),/empty/);
});

test('a startup error reports only known categories and cannot activate a session', async () => {
  const {client, receive, sent, calls} = setup();
  client.answer({session, transport});
  await assert.rejects(receive({type:'error', error:{code:'invalid_session',message:'private platform detail'}}),
    {code:'SKYDIVE_PLATFORM', message:'Skydive service error (platform,session,invalid)'});
  await receive(created);
  assert.deepEqual(sent, []);
  assert.deepEqual(calls, []);
});

test('only a startup access refusal triggers the account screen', async () => {
  for (const [code, started, denied] of [
    ['skydive_not_enabled', false, true], ['permission_denied', false, true],
    ["You don't have access to Skydive", false, true],
    ['access_denied', true, false], ['invalid_access_token', false, false],
    ['quota_exceeded', false, false],
  ]) {
    const {client, receive} = setup();
    client.answer({session,transport});
    if (started) await receive(created);
    await assert.rejects(receive({type:'error', error:{code}}),
      e => (e.code === 'SKYDIVE_ACCESS') === denied);
  }
});

test('only structured usage limits are named before and during a voice session', async () => {
  for (const started of [false, true]) {
    for (const [error, limited] of [
      [{code:'rate_limit_exceeded'}, true],
      [{type:'usage_limit_reached'}, true],
      [{code:'usage_limit_reached'}, true],
      [{code:'quota_exceeded'}, false],
      [{code:'input_size_limit_exceeded'}, false],
      [{message:'Video exceeds size limit'}, false],
      [{message:'rate_limit_exceeded'}, false],
      [{code:'invalid_access_token'}, false],
    ]) {
      const client = typedSession({voice:true, ready:() => {}});
      client.answer({session,transport});
      if (started) await client.receive(JSON.stringify(created));
      await assert.rejects(client.receive(JSON.stringify({type:'error', error})),
        e => (e.code === 'SKYDIVE_LIMIT') === limited);
    }
  }
});

test('errors after submission cannot imply that an instruction was never delivered', async () => {
  for (const active of [false, true]) {
    const {client, receive, accept} = setup();
    client.answer({session, transport});
    await receive(created);
    if (active) await accept();
    await assert.rejects(receive({type:'error', error:{message:'platform'}}),
      error => !error.code && error.message === 'Skydive service error (platform)');
  }
});

test('a mismatched session or premature event cannot release the instruction or begin capture', async () => {
  for (const event of [{...created, session:{id:'two'}}, batch, {type:'tool.call', call_id:'early'},
    {type:'input.accepted'}, {type:'closed'}]) {
    const {client, receive, sent, calls} = setup();
    client.answer({session,transport});
    await assert.rejects(receive(event));
    await receive(created);
    assert.deepEqual(sent, []);
    assert.deepEqual(calls, []);
  }
});

test('input must be acknowledged by the inference transport for this exact event', async () => {
  for (const bad of [{delivery:'queued'}, {client_event_id:'other'}, {submission_id:'other'}, {type:'session.created'}]) {
    const {client, receive, accept, calls, sent} = setup();
    client.answer({session,transport});
    await receive(created);
    await assert.rejects(accept(bad));
    await accept();
    await receive(batch);
    assert.equal(sent.length, 1);
    assert.deepEqual(calls, []);
  }
});

test('acknowledgement starts capture once and command results have independent event IDs', async () => {
  const {client, receive, accept, sent, calls} = setup();
  assert.deepEqual(client.answer({session,transport}), {type:'answer',sdp:'test'});
  await receive(created);
  assert.equal(sent[0].type, 'input.text.append');
  assert.equal(sent[0].source, 'typed');
  assert.equal(sent[0].text, instruction);
  assert.ok(sent[0].event_id && sent[0].submission_id);
  assert.deepEqual(calls, []);
  await accept({submission_id:undefined});
  await receive({type:'telemetry.frame'});
  await receive({type:'computer.label.updated'});
  await receive(batch);
  assert.ok(sent[1].event_id && sent[1].event_id !== sent[0].event_id);
  await assert.rejects(accept(), /receipt/);
  await receive(batch);
  assert.deepEqual(calls, ['ready','computer.commands']);
});

test('undeclared calls get a fixed failure without dispatching or interrupting typed steering', async () => {
  const {client, receive, accept, sent, calls} = setup();
  client.answer({session,transport});
  await receive(created);
  await accept();
  const delivery = client.append('Go back');
  await receive({type:'tool.call', call_id:'test', name:'js', arguments:{code:'private'}});
  const event_id = sent[2].event_id;
  assert.ok(event_id && event_id !== sent[1].event_id);
  assert.deepEqual(sent[2], {type:'tool.result.submit', event_id, call_id:'test',
    status:'failed', output:'Tool not declared by Skydive.'});
  await accept({client_event_id:event_id, submission_id:undefined});
  await assert.rejects(client.append('still pending'), /pending/);
  await accept({client_event_id:sent[1].event_id, submission_id:sent[1].submission_id});
  await delivery;
  await receive(batch);
  assert.deepEqual(calls, ['ready','redirect','computer.commands']);
  assert.equal(sent[3].type,'computer.command.results');
  client.stop();
});

test('malformed tool calls cannot dispatch or cause a reply', async () => {
  for (const call_id of [undefined, 3, ' ', 'x'.repeat(257)]) {
    const {client, receive, accept, sent, calls} = setup();
    client.answer({session,transport});
    await receive(created);
    await accept();
    await assert.rejects(receive({type:'tool.call', call_id}), /Invalid Skydive call ID/);
    await receive(batch);
    assert.equal(sent.length, 1);
    assert.deepEqual(calls, ['ready']);
  }
});

test('result receipts neither start capture nor satisfy a typed follow-up', async () => {
  const {client, receive, accept, sent, calls} = setup();
  client.answer({session,transport});
  await receive(created);
  await accept();
  await receive(batch);
  const delivery = client.append('Go back');
  const result = {type:'input.accepted', delivery:'inference_transport', client_event_id:sent[1].event_id};
  await receive(result);
  await assert.rejects(client.append('still pending'), /pending/);
  await accept({client_event_id:sent[2].event_id, submission_id:sent[2].submission_id});
  await delivery;
  assert.deepEqual(calls, ['ready','computer.commands','redirect']);
  await assert.rejects(receive(result), /receipt/);
});

test('a result ID with wrong delivery or a submission cannot acknowledge an instruction', async () => {
  for (const extra of [{delivery:'queued'}, {submission_id:'wrong'}]) {
    const {client, receive, accept, sent} = setup();
    client.answer({session,transport});
    await receive(created);
    await accept();
    await receive(batch);
    await assert.rejects(accept({client_event_id:sent[1].event_id, submission_id:undefined, ...extra}), /receipt/);
  }
});

test('a terminal update gets its own result before one close, then no more input', async () => {
  const {client, receive, accept, sent, calls} = setup((_, report) => {
    report({command_id:'move',status:'succeeded'});
    report({command_id:'click',status:'skipped',code:'stale_context'});
    report({command_id:'stop',status:'succeeded'},true);
  });
  client.answer({session,transport});
  await receive(created);
  await accept();
  await receive(batch);
  await receive(batch);
  client.disconnect();
  assert.deepEqual(calls, ['ready','computer.commands','close']);
  assert.deepEqual(sent.map(e => e.type), ['input.text.append',
    'computer.command.results','computer.command.results','computer.command.results','session.close']);
  assert.equal(new Set(sent.map(e => e.event_id)).size, sent.length);
  assert.deepEqual(sent.slice(1,4).map(e => e.results), [
    [{command_id:'move',status:'succeeded'}],
    [{command_id:'click',status:'skipped',code:'stale_context'}],
    [{command_id:'stop',status:'succeeded'}],
  ]);
});

test('a close during input cannot publish a late result or start another gesture', async () => {
  const pending = Promise.withResolvers();
  const {client, receive, accept, sent, calls} = setup((_, report) => pending.promise.then(report));
  client.answer({session,transport});
  await receive(created);
  await accept();
  const result = receive(batch);
  await receive({type:'closed',reason:'server_closed'});
  pending.resolve({command_id:'late',status:'succeeded'});
  await result;
  await receive(batch);
  assert.equal(sent.length, 1);
  assert.deepEqual(calls, ['ready','computer.commands','close']);
});

test('malformed or unsupported messages stop the session without reflecting payloads', async () => {
  for (const data of ['private sample', Buffer.alloc(2), 'α'.repeat(32769),
    '{"type":"error","message":"private sample"}','{"type":"unsupported"}']) {
    const {client, receive, accept, calls} = setup();
    client.answer({session,transport});
    await receive(created);
    await accept();
    await assert.rejects(client.receive(data), error => !error.message.includes('private sample'));
    await receive(batch);
    assert.deepEqual(calls, ['ready']);
  }
});

test('startup expires while waiting for a receipt, never after acknowledgement', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const limit = timing.transport.skydiveHandshakeMs;
  for (const approved of [false,true]) {
    const {client, receive, accept, calls} = setup();
    client.answer({session,transport});
    await receive(created);
    t.mock.timers.tick(limit - 1);
    assert.deepEqual(calls, []);
    if (approved) await accept();
    t.mock.timers.tick(1);
    if (!approved) await accept();
    assert.deepEqual(calls, [approved ? 'ready' : 'close']);
    client.stop();
  }
});

test('local Stop sends one close and drops late messages even before a receipt', async () => {
  const {client, receive, accept, sent, calls} = setup();
  client.answer({session,transport});
  await receive(created);
  client.disconnect();
  client.disconnect();
  await accept();
  await receive(batch);
  assert.deepEqual(sent.map(item => item.type), ['input.text.append', 'session.close']);
  assert.ok(sent[1].event_id);
  assert.deepEqual(calls, []);
});

test('steering reuses the session and correlates a fresh receipt without restarting capture', async () => {
  const {client, receive, accept, sent, calls} = setup();
  await assert.rejects(client.append('early'), /active/);
  client.answer({session, transport});
  await receive(created);
  await accept();
  await assert.rejects(client.append('  '), /instruction/);
  const delivered = client.append('Go back');
  await assert.rejects(client.append('again'), /pending/);
  assert.deepEqual(calls, ['ready','redirect']);
  assert.equal(sent.length, 2);
  assert.equal(sent[1].text, 'Go back');
  assert.notEqual(sent[0].event_id, sent[1].event_id);
  assert.notEqual(sent[0].submission_id, sent[1].submission_id);
  await accept({client_event_id:sent[1].event_id, submission_id:sent[1].submission_id});
  await delivered;
  await receive(batch);
  assert.deepEqual(calls, ['ready','redirect','computer.commands']);
  client.disconnect();
  await assert.rejects(client.append('late'), /active/);
});

test('a brief ICE disconnect pauses once and recovers without replay or a lingering timer', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {client, receive, accept, sent, calls} = setup();
  client.answer({session,transport});
  await receive(created);
  await accept();
  client.connection('disconnected');
  client.connection('disconnected');
  const queued = client.append('wait');
  t.mock.timers.tick(timing.transport.skydiveHandshakeMs - 1);
  client.connection('connected');
  client.connection('connected');
  t.mock.timers.tick(timing.transport.skydiveHandshakeMs);
  assert.deepEqual(calls,['ready','pause','resume']);
  assert.equal(sent.length,1);
  await Promise.resolve();
  assert.equal(sent.length,2);
  await accept({client_event_id:sent[1].event_id,submission_id:sent[1].submission_id});
  await queued;
  client.disconnect();
});

test('an outage has a fixed deadline, failed links and Stop are immediate and final', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const action of ['timeout','failed','closed','stop']) {
    const {client, receive, accept, sent, calls} = setup();
    client.answer({session,transport});
    await receive(created);
    await accept();
    client.connection('disconnected');
    if (action === 'timeout') {
      t.mock.timers.tick(timing.transport.skydiveHandshakeMs - 1);
      client.connection('disconnected');
      assert.deepEqual(calls,['ready','pause']);
      t.mock.timers.tick(1);
    } else if (action === 'stop') client.disconnect();
    else client.connection(action);
    const expected = action === 'stop' ? ['ready','pause'] : ['ready','pause','close'];
    assert.deepEqual(calls,expected);
    client.connection('connected');
    t.mock.timers.tick(timing.transport.skydiveHandshakeMs);
    await receive(batch);
    assert.deepEqual(calls,expected);
    assert.equal(sent.filter(e => e.type === 'session.close').length, action === 'stop' ? 1 : 0);
  }
});

test('steering skips in-flight commands and a full batch can acknowledge all results', async () => {
  const {client, receive, accept, sent} = setup((_, report, skip) => {
    assert.equal(skip,true);
    for (let i = 0; i < 128; i++) report({command_id:String(i),status:'skipped'});
  });
  client.answer({session,transport});
  await receive(created);
  await accept();
  const follow = client.append('Go back');
  await receive(batch);
  assert.equal(sent.length,130);
  for (const result of sent.slice(2))
    await accept({client_event_id:result.event_id,submission_id:null});
  await accept({client_event_id:sent[1].event_id,submission_id:sent[1].submission_id});
  await follow;
  client.disconnect();
});

test('a stale receipt, disconnect, Stop or timeout ends a pending instruction once', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const action of ['stale','disconnected','stop','timeout']) {
    const {client, receive, accept, sent, calls} = setup();
    client.answer({session,transport});
    await receive(created);
    await accept();
    const failed = assert.rejects(client.append('Go back'), /before input receipt/);
    if (action === 'stale') await assert.rejects(accept(), /receipt/);
    if (action === 'stop') client.disconnect();
    if (action === 'disconnected') client.connection('disconnected');
    if (action === 'timeout') t.mock.timers.tick(timing.transport.skydiveHandshakeMs);
    await failed;
    await receive(batch);
    assert.ok(!calls.includes('computer.commands'));
    assert.equal(sent.filter(event => event.type === 'input.text.append').length, 2);
  }
});
