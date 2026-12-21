import {typedSession} from '../kernel/runtime/skydive/session.mjs';
import {test} from 'node:test';
import timing from '../kernel/runtime/skydive/timing.json' with {type:'json'};
import assert from 'node:assert/strict';
import {openSkydive} from '../kernel/runtime/skydive/android.mjs';
import {desktopInk} from '../kernel/runtime/skydive/commands.mjs';

const frame = frame_id => ({frame_id, width:540, height:1212, mimeType:'image/jpeg', data:'AQ=='});
async function setup(overrides = {}, retainDisplay = false, onLabel) {
  const calls = [];
  let count = 0;
  const stream = await openSkydive('example', async (method, request, session) => {
    const op = request.method ?? method;
    calls.push({op, session, params:request.params});
    if (overrides[op]) return overrides[op]();
    if (op === 'skydive_open') return {app:'org.example', stream_id:'a'};
    if (op === 'skydive_frame') return frame(++count);
    return true;
  }, undefined, {sessionId:"test"}, undefined, retainDisplay, onLabel);
  const send = (command, command_id, frame_id = 1) => stream.execute({command, command_id, frame_id});
  return {stream, calls, send};
}

test('a static JPEG refresh can change focus without changing the display frame', async () => {
  let target = 1;
  const {stream} = await setup({skydive_frame:() => ({...frame(1),sync_requested:true,input_window:target})});
  await stream.next();
  target++;
  assert.equal((await stream.next()).input_window, 2);
  await assert.rejects(stream.next(), /Invalid frame/);
});

test('input belongs to the current picture, package and lease', async () => {
  const {stream, calls, send} = await setup();
  await assert.rejects(send('click', 0), /Stale/);
  await stream.next();
  await assert.rejects(send('click', 1), /Move/);
  await assert.rejects(send('move 540,0', 2), /outside/);
  await send('move 17,100', 3);
  await send('click', 4);
  assert.deepEqual(calls.at(-1).params, {app:'org.example', stream_id:'a', x:17, y:100, mouse_button:'left'});
  await assert.rejects(send('click', 4), /order/);
  await stream.next();
  assert.equal(calls.at(-1).params.after, 1);
  await assert.rejects(send('click', 5), /Stale/);
  await send('scroll-350', 6, 2);
  assert.deepEqual(calls.at(-1).params, {app:'org.example', stream_id:'a', from_x:17, from_y:350, to_x:17, to_y:0});
  await send('drag 50,16', 7, 2);
  assert.equal(calls.at(-1).params.to_x, 50);
  await send('key Back', 8, 2);
  assert.equal(calls.at(-1).op, 'press_key');
  await send('text ☀️', 9, 2);
  assert.equal(calls.at(-1).params.text, '☀️');
  await assert.rejects(send('text x\nclick', 10, 2), /Invalid/);
  await assert.rejects(send('display.release', 11, 2), /Unsupported/);
  await stream.stop();
  assert.equal(new Set(calls.map(c => c.session)).size, 1);
  assert.equal(calls.at(-1).op, 'skydive_stop');
});

test('a pending frame does not serialize input and stop drops its result', async () => {
  const pending = Promise.withResolvers();
  let first = true;
  const {stream, calls, send} = await setup({skydive_frame:() => {
    if (!first) return pending.promise;
    first = false;
    return frame(1);
  }});
  await stream.next();
  const read = stream.next();
  await assert.rejects(stream.next(), /pending/);
  await send('key Back', 1);
  await stream.stop();
  pending.resolve(frame(2));
  await assert.rejects(read, /closed/);
  await assert.rejects(send('key Back', 2), /closed/);
  assert.equal(calls.filter(c => c.op === 'skydive_stop').length, 1);
});

test('input failure never replays the command or falls back to the foreground', async () => {
  const {stream, calls, send} = await setup({press_key:() => {throw Error('lost lease');}});
  await stream.next();
  await assert.rejects(send('key Back', 1), /lost lease/);
  await assert.rejects(send('key Back', 2), /closed/);
  assert.equal(calls.filter(c => c.op === 'press_key').length, 1);
  await assert.rejects(setup({skydive_open:() => ({app:'org.example'})}), /live agent/);
});

test('geometry change and regressing ids end the stream', async () => {
  for (const bad of [frame(1), {...frame(2), width:1212}]) {
    const frames = [frame(1), bad];
    const {stream} = await setup({skydive_frame:() => frames.shift()});
    await stream.next();
    await assert.rejects(stream.next(), /Invalid|geometry/);
    await assert.rejects(stream.next(), /closed/);
  }
});

test('the local JPEG viewer can supply validated click coordinates', async () => {
  const {stream, calls} = await setup();
  await stream.next();
  const tap = {frame_id:1, command_id:1, command:'click', x:300, y:250};
  await assert.rejects(stream.execute({...tap, x:-1}), /outside/);
  await stream.execute(tap);
  assert.equal(calls.at(-1).params.x, 300);
  assert.equal(calls.at(-1).params.y, 250);
  await stream.stop();
});

const video = (n, window=7) => ({...frame(n), mimeType:'video/avc', input_window:window,
  input_video_capture_ntp_ms:4000000000000+n});
const commands = (batch_seq, ...updates) => ({type:'computer.commands', batch_seq, updates});
const move = (x,y) => ({type:'computer.move',x:{absolute:x},y:{absolute:y}});
const click = {type:'computer.click',button:'left'};
const ready = (command_id, command, n=1) => ({op:'ready', command_id, command,
  input_video_capture_ntp_ms:video(n).input_video_capture_ntp_ms});

function live(overrides = {}) {
  let n = 0;
  return setup({
    skydive_open:() => ({app:'org.example',stream_id:'voice',foreground:true,live_voice:true,ink:true}),
    skydive_frame:() => video(++n), ...overrides,
  });
}

test('live rotation retires portrait input and accepts landscape taps then portrait again', async () => {
  const frames = [video(1), {...video(2,8),width:1212,height:540}, video(3,9)];
  const {stream,calls} = await live({skydive_frame:() => frames.shift()});
  await stream.next({video:true});
  await stream.next({video:true});
  const stale = await stream.receive(commands(1,ready('old',move(41,52))));
  assert.equal(stale.results[0].code,'stale_context');
  await stream.receive(commands(2,ready('wide',move(1100,250),2),ready('tap',click,2)));
  await stream.next({video:true});
  await stream.receive(commands(3,ready('tall',move(250,1100),3),ready('tap2',click,3)));
  assert.deepEqual(calls.filter(c => c.op === 'click').map(({params:p}) => [p.x,p.y,p.input_window]),
    [[1100,250,8],[250,1100,9]]);
  assert.ok(!calls.some(c => c.op === 'skydive_stop'));
  await stream.stop();
});

test('live resize without a fresh input window still fails closed', async () => {
  const frames = [video(1), {...video(2),width:1212,height:540}];
  const {stream} = await live({skydive_frame:() => frames.shift()});
  await stream.next({video:true});
  await assert.rejects(stream.next({video:true}), /geometry/);
});

const stopTurn = {type:'computer.stop'}, hangup = {type:'computer.hangup'};
const press = {type:'computer.press',key:'Enter'};

test('Live Voice keeps the same channel across two stops, then hangup closes it once', async () => {
  const {stream,calls} = await live();
  const sent = [];
  const client = typedSession({voice:true,ready(){},close(){},send:event => sent.push(event),
    commands:stream.receive});
  const session = {id:'voice'};
  client.answer({session, transport:{type:'webrtc',sdp:'test'}});
  const receive = event => client.receive(JSON.stringify(event));
  await receive({type:'session.created',session});
  await stream.next({video:true});
  await receive(commands(1,ready('label',{type:'computer.label',text:'Which one?'}),
    ready('stop',stopTurn),ready('extra',press)));
  await receive(commands(2,{op:'ready',command_id:'again',command:stopTurn}));
  assert.equal(sent.some(e => e.type === 'session.close'),false);
  assert.equal(await stream.audio(),true);
  await receive(commands(3,ready('old',press)));
  await stream.next({video:true});
  assert.equal(calls.at(-1).params.key_frame,true);
  await receive(commands(4,ready('new',press,2),ready('end',hangup,2)));
  assert.deepEqual(sent.slice(0,-1).map(e => [e.results[0].command_id,e.results[0].status]),[
    ['label','succeeded'],['stop','succeeded'],['extra','skipped'],['again','succeeded'],
    ['old','skipped'],['new','succeeded'],['end','succeeded']]);
  assert.equal(sent.at(-1).type,'session.close');
  assert.deepEqual(calls.map(c => c.op), ['skydive_open','skydive_frame','skydive_label','skydive_audio',
    'skydive_frame','press_key','skydive_stop']);
  await assert.rejects(stream.next(),/closed/);
});

test('a live stop retires an in-flight picture and cancels any uncommitted preview', async () => {
  const pending = Promise.withResolvers();
  let reads = 0;
  const {stream,calls} = await live({skydive_frame:() => ++reads===2 ? pending.promise : video(reads)});
  await stream.next({video:true});
  const late = stream.next({video:true});
  await stream.receive(commands(0,{op:'begin',command_id:'pending',command_type:'computer.ink'},
    ready('end',stopTurn)));
  pending.resolve(video(2));
  assert.deepEqual(await late,{unchanged:true});
  await stream.next({video:true});
  const {results} = await stream.receive(commands(1,ready('pending',inkText,3),ready('late',press,2)));
  assert.deepEqual(results.map(r => r.status),['skipped','skipped']);
  await stream.stop();
  assert.deepEqual(calls.map(c => c.op),['skydive_open','skydive_frame','skydive_frame','skydive_frame','skydive_stop']);
});

test('stopping during a gesture suppresses the rest of its batch without replay', async () => {
  const done = Promise.withResolvers();
  const {stream,calls} = await live({press_key:() => done.promise});
  await stream.next({video:true});
  const first = stream.receive(commands(1,ready('a',press),ready('b',press)));
  await stream.receive(commands(2,ready('stop',stopTurn)));
  done.resolve(true);
  assert.deepEqual((await first).results.map(r => r.status),['succeeded','skipped']);
  assert.equal(calls.filter(c => c.op === 'press_key').length,1);
  await stream.stop();
});

const inkText = {type:'computer.ink',tool:'text1',points:['150,240'],color:'blue',size:28,text:'391'};
const stroke = {type:'computer.ink',tool:'pen',points:['105,90','100,95','105,100'],color:'blue',size:4};
const clearInk = {type:'computer.annotations.clear'};

test('pens and captions pass color names and hex values through to the renderer', () => {
  for (const mark of [stroke, inkText]) {
    for (const color of ['orange', 'Orange', 'PINK', '#FFA500']) {
      assert.equal(desktopInk({...mark, color}, frame(1)).color, color);
    }
  }
});

test('uncolored captions use white while explicit colors, sizes and pen defaults survive', () => {
  const text = {...inkText, color:undefined, size:50};
  assert.deepEqual(desktopInk(text, frame(1)), {xy:[150,240],color:'white',size:50,text:'391'});
  assert.equal(desktopInk({...text,color:'red'}, frame(1)).color, 'red');
  assert.equal(desktopInk({...stroke,color:undefined}, frame(1)).color, 'blue');
});

test('typed foreground drawing requires an offer and keeps marks and clear in order', async () => {
  for (const ink of [true,false]) {
    const {stream,calls} = await live({
      skydive_open:() => ({app:'org.example',stream_id:'typed',foreground:true,ink}),
    });
    await stream.next({video:true});
    const results = await Promise.all([stroke,inkText,clearInk].map((command,i) =>
      stream.receive(commands(i+1,ready(String(i),command)))));
    if (ink) {
      assert.deepEqual(results.map(reply => reply.results[0].status),Array(3).fill('succeeded'));
      assert.deepEqual(calls.slice(2).map(c => c.params.text ?? c.params.clear ?? 'stroke'),['stroke','391',true]);
    } else assert.equal(calls.length,2);
    await stream.stop();
  }
});

test('status updates only display on an eligible live picture', async () => {
  const {stream,calls} = await live();
  const client = typedSession({voice:true,ready(){},close(){},send(){},commands:stream.receive,onLabel:stream.announce});
  const session = {id:'voice'};
  client.answer({session,transport:{type:'webrtc',sdp:'test'}});
  const receive = event => client.receive(JSON.stringify(event));
  const update = (label,stamp) => receive({type:'computer.label.updated',label,input_video_capture_ntp_ms:stamp});
  await receive({type:'session.created',session});
  await update('early');
  await stream.next({video:true});
  await update({text:'Hello'});
  await update(' ');
  await update('x'.repeat(8193));
  await update('stale',video(2).input_video_capture_ntp_ms);
  await stream.receive({type:'computer.safety.started',check_id:'hold'});
  await update('paused');
  await stream.receive({type:'computer.safety.finished',check_id:'hold',outcome:'allowed'});
  stream.redirect({forgetPictures:true});
  await update('gone');
  await stream.next({video:true});
  await update('Here',video(2).input_video_capture_ntp_ms);
  assert.deepEqual(calls.filter(c => c.op === 'skydive_label').map(c => [c.params.text,c.params.input_window]),
    [['Hello',7],['Here',7]]);
  await stream.stop();
});

test('only ready ink draws, clearing it leaves the app untouched and the next voice turn live', async () => {
  const {stream,calls} = await live();
  await stream.next({video:true});
  const begin = command_id => ({op:'begin',command_id,command_type:'computer.ink',preview:stroke});
  await stream.receive(commands(1,begin('no'),{op:'cancelled',command_id:'no'},begin('circle'),
    {op:'delta',command_id:'circle',field:'points',append:['100,95']}));
  assert.equal(calls.length,2);
  const drawn = await stream.receive(commands(2,ready('circle',stroke),ready('answer',inkText),ready('s',stopTurn)));
  assert.deepEqual(drawn.results.map(r => r.status),['succeeded','succeeded','succeeded']);
  assert.deepEqual(calls[2].params.xy,[105,90,100,95,105,100]);
  assert.equal(calls[3].params.text,'391');
  await stream.next({video:true});
  const cleared = await stream.receive(commands(3,ready('clear',clearInk,2)));
  assert.equal(cleared.results[0].status,'succeeded');
  assert.deepEqual(calls.at(-1).params,{clear:true,stream_id:'voice',app:'org.example',input_window:7});
  await stream.stop();
  assert.deepEqual(calls.map(c => c.op),['skydive_open','skydive_frame','skydive_ink','skydive_ink',
    'skydive_frame','skydive_ink','skydive_stop']);
});

test('overlapping Live Voice marks and clears stay ordered without queuing a gesture', async () => {
  const attaching = Promise.withResolvers();
  const {stream,calls} = await live({skydive_ink:() => attaching.promise});
  await stream.next({video:true});
  const first = stream.receive(commands(1,ready('circle',stroke)));
  const caption = stream.receive(commands(2,ready('text',inkText)));
  const clear = stream.receive(commands(3,ready('clear',clearInk)));
  const gesture = await stream.receive(commands(4,ready('enter',press)));
  assert.equal(gesture.results[0].status,'skipped');
  assert.equal(calls.filter(c => c.op === 'skydive_ink').length,1);
  attaching.resolve(true);
  const replies = await Promise.all([first,caption,clear]);
  assert.deepEqual(replies.map(r => r.results[0].status),['succeeded','succeeded','succeeded']);
  assert.deepEqual(calls.slice(2).map(c => c.params.text ?? c.params.clear ?? 'stroke'),['stroke','391',true]);
  await stream.stop();
});

test('preview deltas see a begin even when it follows a queued mark in the previous batch', async () => {
  const attaching = Promise.withResolvers();
  const {stream,calls} = await live({skydive_ink:() => attaching.promise});
  await stream.next({video:true});
  const first = stream.receive(commands(1,ready('circle',stroke)));
  const second = stream.receive(commands(2,ready('text',inkText),
    {op:'begin',command_id:'line',command_type:'computer.ink'}));
  const preview = await stream.receive(commands(3,
    {op:'delta',command_id:'line',field:'points',append:['100,95']}));
  assert.deepEqual(preview.results,[]);
  const line = stream.receive(commands(4,ready('line',stroke)));
  attaching.resolve(true);
  const replies = await Promise.all([first,second,line]);
  assert.deepEqual(replies.map(r => r.results[0].status),['succeeded','succeeded','succeeded']);
  assert.equal(calls.filter(c => c.op === 'skydive_ink').length,3);
  await stream.stop();
});

test('abandoned previews keep their receipts without dropping new marks or clears', async () => {
  const attaching = Promise.withResolvers();
  const {stream,calls} = await live({skydive_ink:() => attaching.promise});
  await stream.next({video:true});
  const begin = command_id => ({op:'begin',command_id,command_type:'computer.ink'});
  await stream.receive(commands(1,begin('old1'),begin('old2'),ready('stop',stopTurn)));
  await stream.next({video:true});
  const first = stream.receive(commands(2,ready('circle',stroke,2)));
  const caption = stream.receive(commands(3,ready('old1',stroke),ready('text',inkText,2)));
  const clear = stream.receive(commands(4,ready('clear',clearInk,2),ready('old2',stroke)));
  attaching.resolve(true);
  const replies = await Promise.all([first,caption,clear]);
  assert.deepEqual(replies.flatMap(r => r.results.map(x => [x.command_id,x.status])),[
    ['circle','succeeded'],['old1','skipped'],['text','succeeded'],['clear','succeeded'],['old2','skipped']]);
  assert.deepEqual(calls.filter(c => c.op === 'skydive_ink').map(c => c.params.text ?? c.params.clear ?? 'stroke'),
    ['stroke','391',true]);
  await stream.stop();
});

test('a live stop interrupts queued ink immediately', async () => {
  const attaching = Promise.withResolvers();
  const {stream,calls} = await live({skydive_ink:() => attaching.promise});
  await stream.next({video:true});
  const first = stream.receive(commands(1,ready('circle',stroke)));
  const late = stream.receive(commands(2,ready('text',inkText)));
  await stream.receive(commands(3,ready('stop',stopTurn)));
  attaching.resolve(true);
  await first;
  assert.equal((await late).results[0].status,'skipped');
  assert.equal(calls.filter(c => c.op === 'skydive_ink').length,1);
  await stream.stop();
});

test('a rejected Home overlay never acknowledges a mark as shown or retries it', async () => {
  const {stream,calls} = await live({skydive_ink:() => false});
  await stream.next({video:true});
  const {results} = await stream.receive(commands(1,ready('mark',stroke)));
  assert.deepEqual(results,[{command_id:'mark',status:'skipped',code:'stale_context'}]);
  await stream.next({video:true});
  assert.equal(calls.filter(c => c.op === 'skydive_ink').length,1);
  await stream.stop();
});

test('ink is bounded to its picture and unavailable to background calls', async () => {
  for (const command of [{...stroke,points:['540,0']},{...stroke,points:['0,0 click']},
    {...stroke,tool:'selection'},{...inkText,text:' '},{...stroke,points:Array(4097).fill('0,0')}]) {
    const {stream,calls} = await live();
    await stream.next({video:true});
    assert.equal((await stream.receive(commands(0,ready('bad',command)))).results[0].status,'failed');
    assert.equal(calls.length,2);
    await stream.stop();
  }
  const {stream,calls} = await setup({skydive_frame:() => video(1)});
  await stream.next({video:true});
  assert.equal((await stream.receive(commands(1,ready('bad',inkText)))).results[0].status,'failed');
  assert.equal(calls.length,2);
  await stream.stop();
});

test('only a final background label yields, stopping before later input and retaining the display', async () => {
  const labels = [];
  const {stream,calls} = await setup({skydive_frame:() => video(1)},true,text => labels.push(text));
  const {input_video_capture_ntp_ms} = await stream.next({video:true});
  const begin = command_id => ({op:'begin',command_id,command_type:'computer.label',input_video_capture_ntp_ms});
  await stream.receive(commands(1,begin('old'),{op:'cancelled',command_id:'old'},begin('ask'),
    {op:'delta',command_id:'ask',field:'text',append:'preview'}));
  assert.deepEqual(labels,[]);
  const replies = [];
  await stream.receive(commands(2,ready('ask',{type:'computer.label',at:{x:1,y:1},text:'Which button?'}),
    ready('next',{type:'computer.press',key:'Enter'})),(result,terminal) => replies.push([result,terminal]));
  assert.deepEqual(labels,['Which button?']);
  assert.deepEqual(replies,[[{command_id:'ask',status:'succeeded'},true]]);
  assert.deepEqual(calls.map(c => c.op),['skydive_open','skydive_frame','skydive_stop']);
  assert.equal(calls.at(-1).params.retain_display,true);
  await assert.rejects(stream.receive(commands(3,ready('late',click))),/closed/);
});

test('foreground labels go to the current window without typing or yielding', async () => {
  const {stream,calls} = await setup({skydive_open:() => ({app:'org.example',stream_id:'a',foreground:true}),
    skydive_frame:() => video(1)},false,() => assert.fail('foreground yielded'));
  await stream.next({video:true});
  const label = text => ({type:'computer.label',text});
  const outcome = await stream.receive(commands(1,ready('blank',label(' ')),ready('long',label('x'.repeat(8193))),
    ready('ask',label('Which button?')),ready('position',move(10,10)),ready('tap',click)));
  assert.deepEqual(outcome.results.map(r => r.status),['failed','failed','succeeded','succeeded','succeeded']);
  assert.deepEqual(calls.map(c => c.op),['skydive_open','skydive_frame','skydive_label','click']);
  assert.deepEqual(calls[2].params,{app:'org.example',stream_id:'a',input_window:7,text:'Which button?'});
  await stream.stop();
});

test('a recovered link requires a freshly published frame, including across an outstanding read', async () => {
  const pending = Promise.withResolvers();
  let n = 0;
  const {stream,calls} = await setup({skydive_frame:() => ++n === 2 ? pending.promise : video(n)});
  await stream.next({video:true});
  await stream.receive(commands(0,ready('position',move(10,10))));
  const reading = stream.next({video:true,publish:() => false});
  stream.redirect({forgetPictures:true});
  pending.resolve(video(2));
  assert.deepEqual(await reading,{unchanged:true});
  await stream.next({video:true,keyFrame:true});
  assert.equal(calls.at(-1).params.after,2);
  for (const stamp of [1,2]) {
    const stale = await stream.receive(commands(stamp,ready('old'+stamp,{type:'computer.press',key:'Tab'},stamp)));
    assert.equal(stale.results[0].code,'stale_context');
  }
  assert.ok(!calls.some(c => c.op === 'press_key'));
  const result = await stream.receive(commands(3,ready('new',{type:'computer.press',key:'Tab'},3)));
  assert.equal(result.results[0].status,'succeeded');
  assert.equal(calls.at(-1).op,'press_key');
  await stream.stop();
});

test('a preview crossing an outage is skipped once even when its completion names a fresh picture', async () => {
  let n = 0;
  const {stream,calls} = await setup({skydive_frame:() => video(++n,n)});
  const {input_video_capture_ntp_ms} = await stream.next({video:true});
  await stream.receive(commands(0,{op:'begin',command_id:'edit',command_type:'computer.text',input_video_capture_ntp_ms}));
  stream.redirect({forgetPictures:true});
  await stream.next({video:true,keyFrame:true});
  const result = await stream.receive(commands(1,{op:'delta',command_id:'edit',field:'text',append:'late'},
    ready('edit',{type:'computer.text',text:'late'},2), ready('fresh',move(8,9),2)));
  assert.deepEqual(result.results.map(r => r.status), ['skipped','succeeded']);
  await assert.rejects(stream.receive(commands(2,ready('edit',{type:'computer.text',text:'again'},2))),/ended/);
  assert.ok(!calls.some(c => c.op === 'type_text'));
});

test('an animated picture stays usable until its window changes or input consumes it', async () => {
  let n = 0;
  const {stream, calls} = await setup({skydive_frame:() => video(++n)});
  await stream.next({video:true});
  await stream.next({video:true});
  const result = await stream.receive(commands(12, ready('position',move(41,52)),
      ready('tap',click)));
  assert.equal(result.type, 'computer.command.results');
  assert.deepEqual(result.results.map(c => c.command_id), ['position','tap']);
  assert.deepEqual(calls.at(-1).params, {x:41, y:52, mouse_button:'left', app:'org.example', input_window:7, stream_id:'a'});
  const stale = await stream.receive(commands(13,ready('repeat',click)));
  assert.deepEqual(stale.results,[{command_id:'repeat',status:'skipped',code:'stale_context'}]);
  assert.equal(calls.filter(c => c.op === 'click').length, 1);
  assert.ok(!calls.some(c => c.op === 'skydive_stop'));
  await stream.next({video:true});
  await stream.receive(commands(14,ready('back',{type:'computer.press',key:'Escape'},3)));
  assert.equal(calls.at(-1).op,'press_key');
  await stream.stop();
});

test('individual movement axes can be absolute or relative to the current window cursor', async () => {
  const {stream, calls} = await setup({skydive_frame:() => video(1)});
  await stream.next({video:true});
  await stream.receive(commands(0, ready('anchor',move(20,30)),
    ready('offset',{type:'computer.move',x:{relative:-7},y:{absolute:60}}),
    ready('second',{type:'computer.move',x:{relative:1},y:{relative:2}}),
    ready('tap',{type:'computer.click',button:'right'})));
  assert.deepEqual(calls.at(-1).params, {app:'org.example',stream_id:'a',input_window:7,
    x:14,y:62,mouse_button:'right'});
  await stream.stop();
});

test('the desktop decoder rejects unprefixed commands and ambiguous or unanchored input', async () => {
  for (const invalid of [
    {type:'press',key:'Tab'}, {type:'computer.move',x:12,y:25},
    {type:'computer.move',x:{relative:7},y:{absolute:1}},
    {type:'computer.move',x:{absolute:1,relative:2},y:{absolute:1}},
    move(1.5,20), move(-1,0), move(540,0),
    {type:'computer.click',button:'left',x:10,y:9}, {type:'computer.click'},
    {type:'computer.press',key:'Tab',character:'x'}, {type:'computer.scroll',dy:5},
    {type:'computer.scroll',dx:null,dy:5}, {type:'computer.scroll',dx:0,dy:2.5},
    {type:'computer.scroll',dx:Number.MAX_SAFE_INTEGER+1,dy:0},
  ]) {
    const {stream, calls} = await setup({skydive_frame:() => video(1)});
    await stream.next({video:true});
    const invalidResult = await stream.receive(commands(0,ready('invalid',invalid)));
    assert.equal(invalidResult.results[0].code,'invalid_command');
    await stream.stop();
    assert.deepEqual(calls.map(c => c.op), ['skydive_open','skydive_frame','skydive_stop']);
  }
});

test('offscreen scroll sends both axes once at the pointer when Android advertises wheel input', async () => {
  let n = 0;
  const {stream,calls} = await setup({
    skydive_open:() => ({app:'org.example',stream_id:'a',wheel:true}),
    skydive_frame:() => video(++n),
  });
  await stream.next({video:true});
  await stream.receive(commands(0, ready('anchor',move(8,13)),
    ready('wheel',{type:'computer.scroll',dy:-301,dx:50})));
  assert.equal(calls.at(-1).op,'skydive_scroll');
  assert.deepEqual(calls.at(-1).params,{app:'org.example',stream_id:'a',input_window:7,
    x:8,y:13,dx:50,dy:-301});
  await stream.next({video:true});
  await stream.receive(commands(1,ready('fine',{type:'computer.scroll',dx:0,dy:1},2)));
  assert.equal(calls.at(-1).params.dy,1);
  assert.ok(!calls.some(call => ['click','drag'].includes(call.op)));
  await stream.stop();
});

test('desktop scroll uses the pointer, ignores zero motion and fits large deltas to a single wheel event', async () => {
  const {stream,calls} = await setup({
    skydive_open:() => ({app:'org.example',stream_id:'a',wheel:true}),
    skydive_frame:() => video(1),
  });
  await stream.next({video:true});
  const batch = await stream.receive(commands(0, ready('aim',move(8,13)),
    ready('idle',{type:'computer.scroll',dx:0,dy:0}),
    ready('long',{type:'computer.scroll',dx:1600,dy:-3200,x:70,y:300}),
    ready('again',{type:'computer.scroll',dx:0,dy:-50})));
  assert.deepEqual(batch.results.map(r => r.status),['succeeded','succeeded','succeeded','skipped']);
  assert.deepEqual(calls.filter(c => c.op === 'skydive_scroll').map(c => c.params),
    [{app:'org.example',stream_id:'a',input_window:7,x:8,y:13,dx:539,dy:-1078}]);
  await stream.stop();
});

test('full-height desktop scroll becomes one in-bounds swipe without a prior pointer', async () => {
  const {stream,calls} = await setup({skydive_frame:() => video(1)});
  await stream.next({video:true});
  await stream.receive(commands(0,ready('page',{type:'computer.scroll',dx:0,dy:-1212})));
  assert.deepEqual(calls.filter(c => c.op === 'drag').map(c => c.params),
    [{app:'org.example',stream_id:'a',input_window:7,from_x:270,from_y:1211,to_x:270,to_y:0}]);
  await stream.stop();
});

test('computer.scroll reads both wheel deltas and computer.press accepts a character', async () => {
  let n = 0;
  const {stream, calls} = await setup({skydive_frame:() => video(++n)});
  await stream.next({video:true});
  await stream.receive(commands(0, ready('anchor',move(100,200)),
    ready('wheel',{type:'computer.scroll',dy:-70,dx:30})));
  assert.deepEqual(calls.at(-1).params, {app:'org.example',stream_id:'a', input_window:7,
    from_x:100,from_y:200,to_x:130,to_y:130});
  await stream.next({video:true});
  await stream.receive(commands(1, ready('char',{type:'computer.press',character:'K'},2)));
  assert.equal(calls.at(-1).op, 'press_key');
  assert.equal(calls.at(-1).params.key, 'K');
  await stream.stop();
});

test('structured text preserves newlines and Unicode in one literal insertion', async () => {
  for (const text of ['notes\nclick\r\n☀️', 'a'.repeat(8192)]) {
    const {stream, calls} = await setup({skydive_frame:() => video(1)});
    await stream.next({video:true});
    await stream.receive(commands(0, ready('write',{type:'computer.text',text})));
    assert.deepEqual(calls.map(c => c.op), ['skydive_open','skydive_frame','type_text']);
    assert.equal(calls.at(-1).params.text,text);
    await stream.stop();
  }
  for (const text of ['',null,42,'a'.repeat(8193)]) {
    const {stream, calls} = await setup({skydive_frame:() => video(1)});
    await stream.next({video:true});
    const invalid = await stream.receive(commands(0,ready('write',{type:'computer.text',text})));
    assert.equal(invalid.results[0].code,'invalid_command');
    await stream.stop();
    assert.ok(!calls.some(c => c.op === 'type_text'));
  }
});

test('a typing preview cannot become input without a matching ready command', async () => {
  for (const command of [undefined, {type:'computer.press',key:'Return'}]) {
    const {stream, calls} = await setup({skydive_frame:() => video(1)});
    const {input_video_capture_ntp_ms} = await stream.next({video:true});
    await stream.receive(commands(0, {op:'begin',command_type:'computer.text',command_id:'t',input_video_capture_ntp_ms},
      {op:'delta',command_id:'t',field:'text',append:'incomplete'}));
    await assert.rejects(stream.receive(commands(1,{op:'ready',command_id:'t',command})), /Missing or conflicting/);
    assert.deepEqual(calls.map(c => c.op), ['skydive_open','skydive_frame','skydive_stop']);
  }
});

test('a change of Android input window invalidates earlier video timestamps', async () => {
  let n = 0;
  const {stream, calls} = await setup({skydive_frame:() => video(++n,n)});
  await stream.next({video:true});
  await stream.next({video:true});
  const stale = await stream.receive(commands(1,ready('type',{type:'computer.text',text:'never'})));
  assert.equal(stale.results[0].code,'stale_context');
  assert.ok(!calls.some(c => c.op === 'type_text'));
  await stream.stop();
});

test('typing previews do not commit until ready and a cancellation cannot be replayed', async () => {
  const {stream, calls} = await setup({skydive_frame:() => video(1)});
  const {input_video_capture_ntp_ms} = await stream.next({video:true});
  const begin = command_id => ({op:'begin', command_id, command_type:'computer.text', input_video_capture_ntp_ms});
  const delta = (command_id,append) => ({op:'delta', command_id, field:'text', append});
  await stream.receive(commands(0,begin('discard'),delta('discard','discard'),{op:'cancelled',command_id:'discard'}));
  await stream.receive(commands(1,begin('write'),delta('write','hel'),delta('write','p')));
  assert.ok(!calls.some(c => c.op === 'type_text'));
  await stream.receive(commands(2,{op:'ready',command_id:'write',command:{type:'computer.text',text:'hello'}}));
  assert.equal(calls.at(-1).params.text, 'hello');
  await assert.rejects(stream.receive(commands(3,ready('discard',{type:'computer.text',text:'no'}))),/ended/);
  assert.equal(calls.filter(c => c.op === 'type_text').length, 1);
});

test('a safety hold blocks actions, and a denied outcome ends the lease', async () => {
  for (const outcome of ['blocked','cancelled','unavailable']) {
    const {stream, calls} = await setup({skydive_frame:() => video(1)});
    await stream.next({video:true});
    await stream.receive({type:'computer.safety.started',check_id:'review'});
    await assert.rejects(stream.receive({type:'computer.safety.finished',check_id:'review',outcome}), /allow/);
    await assert.rejects(stream.receive(commands(1,ready('key',{type:'computer.press',key:'Return'}))), /closed/);
    assert.equal(calls.at(-1).op,'skydive_stop');
    assert.ok(!calls.some(c => c.op === 'press_key'));
  }
});

test('missing batch and duplicate delivery cannot repeat a gesture', async () => {
  for (const batch of [9,11]) {
    const {stream, calls} = await setup({skydive_frame:() => video(1)});
    await stream.next({video:true});
    await stream.receive(commands(9,ready('move',move(3,4))));
    await assert.rejects(stream.receive(commands(batch,ready('tap',click))), /batch/);
    assert.ok(!calls.some(c => c.op === 'click'));
  }
});

test('cold activation gets one bounded read retry, permission failures get none', async () => {
  let reads = 0;
  const {stream} = await setup({skydive_open:() => {
    if (++reads === 1) throw Error('Android opened or resumed the app task, but its window is not accessible yet.');
    return {app:'org.example',stream_id:'recovered'};
  }});
  assert.equal(reads, 2);
  await stream.stop();
  for (const [message, attempts] of [['App control is starting.', 2], ['App disabled', 1]]) {
    reads = 0;
    await assert.rejects(setup({skydive_open:() => { reads++; throw Error(message); }}));
    assert.equal(reads, attempts);
  }
});

test('steering discards typing previews and invalidates the old pointer', async () => {
  for (const stale of [ready('edit',{type:'computer.text',text:'old'}), ready('tap',click)]) {
    const {stream, calls} = await setup({skydive_frame:() => video(1)});
    const {input_video_capture_ntp_ms} = await stream.next({video:true});
    await stream.receive(commands(0, ready('point',move(4,5)),
      {op:'begin', command_id:'edit', input_video_capture_ntp_ms},
      {op:'delta', command_id:'edit', field:'text', append:'old'}));
    stream.redirect();
    if (stale.command_id === 'edit') assert.equal((await stream.receive(commands(1,stale))).results[0].code,'stale_context');
    else assert.equal((await stream.receive(commands(1,stale))).results[0].code,'invalid_command');
    await stream.stop();
    assert.ok(!calls.some(c => c.op === 'click' || c.op === 'type_text'));
  }
});

test('an in-flight gesture cannot restore a discarded cursor or continue the old batch', async () => {
  for (const safety of [false,true]) {
    const done = Promise.withResolvers();
    let n = 0;
    const {stream, calls} = await setup({skydive_frame:() => video(++n), click:() => done.promise});
    await stream.next({video:true});
    await stream.receive(commands(0, ready('point',move(2,4))));
    const batch = stream.receive(commands(1, ready('started',click),
      ready('queued',move(10,10),2)));
    assert.equal(calls.at(-1).op,'click');
    if (safety) {
      await stream.receive({type:'computer.safety.started',check_id:'review'});
      await stream.receive({type:'computer.safety.finished',check_id:'review',outcome:'allowed'});
    } else stream.redirect();
    await stream.next({video:true});
    done.resolve(true);
    assert.deepEqual((await batch).results, [
      {command_id:'started',status:'succeeded'},
      {command_id:'queued',status:'skipped',code:'stale_context'},
    ]);
    assert.equal((await stream.receive(commands(2,ready('tap',click,2)))).results[0].code,'stale_context');
    await stream.stop();
    assert.equal(calls.filter(c => c.op === 'click').length,1);
  }
});

test('cursor feedback moves the overlay without consuming a click or overriding a takeover', async () => {
  let n = 0;
  const {stream, calls} = await setup({
    skydive_open:() => ({app:'org.example',stream_id:'a',cursor:true}),
    skydive_frame:() => video(++n),
    skydive_cursor:() => n !== 2,
  });
  await stream.next({video:true});
  await stream.receive(commands(0,ready('move',move(10,20)),ready('tap',click)));
  assert.deepEqual(calls.slice(-2).map(c => c.op),['skydive_cursor','click']);
  assert.deepEqual(calls.at(-2).params, {x:10,y:20,app:'org.example',input_window:7,stream_id:'a'});
  await stream.next({video:true});
  const rejected = await stream.receive(commands(1,ready('discard',move(22,33),2),ready('skip',click,2)));
  assert.deepEqual(rejected.results.map(r => r.status), ['skipped','skipped']);
  assert.equal(calls.filter(c => c.op === 'click').length, 1);
  await stream.stop();
});

test('an unsupported desktop action does not hang up the phone or allow its dependent tap', async () => {
  let n = 0;
  const {stream,calls} = await setup({
    skydive_open:() => ({app:'org.example',stream_id:'a',foreground:true}),
    skydive_frame:() => video(++n),
    skydive_audio:() => ({opus:'AQ=='}),
  });
  await stream.next({video:true});
  const result = await stream.receive(commands(0,ready('aim',move(5,10)),
    ready('unavailable',{type:'computer.inspect'}),ready('dependent',click)));
  assert.deepEqual(result.results.slice(1),[
    {command_id:'unavailable',status:'failed',code:'invalid_command'},
    {command_id:'dependent',status:'skipped',code:'stale_context'},
  ]);
  assert.equal((await stream.audio()).opus,'AQ==');
  await stream.next({video:true});
  await stream.receive(commands(1,ready('goBack',{type:'computer.press',key:'Escape'},2)));
  assert.deepEqual(calls.map(c => c.op),['skydive_open','skydive_frame','skydive_audio','skydive_frame','press_key']);
  await stream.receive(commands(2,ready('bad',{type:'computer.move'},2),ready('end',{type:'computer.hangup'})));
  assert.equal(calls.at(-1).op,'skydive_stop');
});

test('foreground Back drops late input and keeps voice and the next window usable', async () => {
  let n = 0;
  const {stream,calls} = await setup({
    skydive_open:() => ({app:'org.example',stream_id:'a',foreground:true,cursor:true}),
    skydive_frame:() => video(++n,n),
    skydive_audio:() => ({opus:'AQ=='}),
  });
  await stream.next({video:true});
  await stream.receive(commands(0,ready('back',{type:'computer.press',key:'Back'})));
  assert.equal(calls.at(-1).params.key,'Back');
  await stream.next({video:true});
  const late = await stream.receive(commands(1,ready('stale',move(10,10)),ready('skip',click)));
  assert.deepEqual(late.results.map(r => r.status),['skipped','skipped']);
  assert.equal((await stream.audio()).opus,'AQ==');
  await stream.receive(commands(2,ready('aim',move(24,34),2),ready('close',click,2)));
  assert.equal(calls.filter(c => c.op === 'click').length,1);
  assert.equal(calls.at(-1).params.input_window,2);
  await stream.stop();
});

test('only a pointer drag can ask for Android edge navigation', async () => {
  let n = 0;
  const {stream,calls} = await setup({
    skydive_open:() => ({app:'org.example',stream_id:'a',foreground:true}),
    skydive_frame:() => video(++n),
  });
  await stream.next({video:true});
  await stream.receive(commands(0, ready('start',move(3,510)),
    ready('hold',{type:'computer.drag',button:'left'}),ready('end',move(300,510)),
    ready('lift',{type:'computer.release'})));
  assert.equal(calls.at(-1).params.pointer_drag,true);
  await stream.next({video:true});
  await stream.receive(commands(1,ready('wheel',{type:'computer.scroll',dx:-300,dy:0},2)));
  assert.equal(calls.at(-1).params.pointer_drag,undefined);
  await stream.stop();
});

test('overlapping batches cannot replay input or release an in-flight gesture', async () => {
  const action = Promise.withResolvers();
  let n = 0;
  const {stream,calls} = await setup({skydive_frame:() => video(++n),drag:() => action.promise});
  await stream.next({video:true});
  const wheel = {type:'computer.scroll',dy:-300,dx:0};
  const started = stream.receive(commands(0,ready('start',wheel)));
  for (const i of [1,2]) {
    const skipped = await stream.receive(commands(i,ready('duplicate'+i,wheel)));
    assert.equal(skipped.results[0].status,'skipped');
  }
  assert.equal(calls.filter(c => c.op === 'drag').length,1);
  action.resolve(true);
  await started;
  await stream.next({video:true});
  await stream.receive(commands(3,ready('next',wheel,2)));
  assert.equal(calls.filter(c => c.op === 'drag').length,2);
  await stream.stop();
});

test('a skipped move invalidates the pointer even when an earlier move is still in flight', async () => {
  const pending = Promise.withResolvers();
  const {stream,calls} = await setup({
    skydive_open:() => ({app:'org.example',stream_id:'a',cursor:true}),
    skydive_frame:() => video(1), skydive_cursor:() => pending.promise,
  });
  await stream.next({video:true});
  const first = stream.receive(commands(0,ready('first',move(12,32))));
  const later = await stream.receive(commands(1,ready('later',move(92,100))));
  assert.equal(later.results[0].status,'skipped');
  pending.resolve(true);
  await first;
  assert.equal((await stream.receive(commands(2,ready('tap',click)))).results[0].code,'invalid_command');
  await stream.stop();
  assert.ok(!calls.some(c => c.op === 'click'));
});

test('an overlapping command reports stale context after the in-flight action', async () => {
  const action = Promise.withResolvers(), reports = [];
  const {stream,calls} = await setup({skydive_frame:() => video(1),drag:() => action.promise});
  await stream.next({video:true});
  const report = result => reports.push(result);
  const moving = stream.receive(commands(0,ready('swipe',{type:'computer.scroll',dy:300,dx:0})),report);
  await stream.receive(commands(1,ready('stale',{type:'computer.press',key:'Back'})),report);
  assert.deepEqual(reports,[]);
  action.resolve(true);
  await moving;
  assert.deepEqual(reports,[
    {command_id:'swipe',status:'succeeded'},
    {command_id:'stale',status:'skipped',code:'stale_context'},
  ]);
  assert.ok(!calls.some(c => c.op === 'press_key'));
  await stream.stop();
});

const down = {type:'computer.drag',button:'left'};
const lift = {type:'computer.release'};
test('a fresh voice turn can right-click the visible pointer in the same window', async () => {
  for (const mode of ['same','changed','oldFrame','drag','redirect']) {
    let n = 0;
    const {stream,calls} = await live({
      skydive_open:() => ({app:'org.example',stream_id:'a',foreground:true,live_voice:true,cursor:true}),
      skydive_frame:() => video(++n, mode === 'changed' ? n : 7),
    });
    await stream.next({video:true});
    await stream.receive(commands(0,ready('point',move(400,640)),
      ...(mode === 'drag' ? [ready('down',down)] : []),ready('stop',stopTurn)));
    if (mode === 'redirect') stream.redirect();
    await stream.next({video:true});
    const result = await stream.receive(commands(1,ready('hold',
      {type:'computer.click',button:'right'},mode === 'oldFrame' ? 1 : 2)));
    const holds = calls.filter(c => c.op === 'click');
    if (mode === 'same') {
      assert.equal(result.results[0].status,'succeeded');
      assert.deepEqual(holds.map(c => c.params),[
        {app:'org.example',stream_id:'a',input_window:7,x:400,y:640,mouse_button:'right'},
      ]);
    } else {
      assert.notEqual(result.results[0].status,'succeeded',mode);
      assert.equal(holds.length,0,mode);
    }
    await stream.stop();
  }
});

test('a live stop while moving cannot reuse either cursor location', async () => {
  const pending = Promise.withResolvers();
  let moves = 0;
  const {stream,calls} = await live({
    skydive_open:() => ({app:'org.example',stream_id:'a',foreground:true,live_voice:true,cursor:true}),
    skydive_cursor:() => ++moves === 1 ? true : pending.promise,
  });
  await stream.next({video:true});
  await stream.receive(commands(0,ready('first',move(30,60))));
  const moving = stream.receive(commands(1,ready('second',move(90,120))));
  await stream.receive(commands(2,ready('stop',stopTurn)));
  pending.resolve(true);
  await moving;
  await stream.next({video:true});
  await stream.receive(commands(3,ready('hold',{type:'computer.click',button:'right'},2)));
  assert.ok(!calls.some(c => c.op === 'click'));
  await stream.stop();
});

for (const foreground of [true,false]) {
  test(`a button goes down immediately and stays down until release (foreground=${foreground})`, async t => {
    t.mock.timers.enable({apis:['setTimeout']});
    let n = 0;
    const {stream,calls} = foreground ? await live() : await setup({skydive_frame:() => video(++n)});
    await stream.next({video:true});
    await stream.receive(commands(0,ready('anchor',move(40,320)),
      ready('context',{type:'computer.click',button:'right'})));
    await stream.next({video:true});
    await stream.receive(commands(1,ready('aim',move(41,310),2),ready('down',down,2)));
    const phases = () => calls.filter(c => c.op === 'drag').map(c => c.params.phase);
    assert.deepEqual(phases(),['down']);
    const waiting = stream.receive(commands(2,ready('pause',{type:'computer.sleep',ms:850},2),
      ready('up',lift,2),ready('late',click,2)));
    t.mock.timers.tick(849);
    assert.deepEqual(phases(),['down']);
    t.mock.timers.tick(1);
    assert.deepEqual((await waiting).results.map(r => r.status),['succeeded','succeeded','skipped']);
    assert.deepEqual(phases(),['down','up']);
    assert.deepEqual(calls.filter(c => c.op === 'click').map(({params:p}) => [p.mouse_button,p.x,p.y]),
      [['right',40,320]]);
    await stream.stop();
  });
}

test('a refreshed JPEG rejects delayed input while preserving the device frame counter', async () => {
  let index = 0;
  const {stream,calls,send} = await setup({
    skydive_frame:() => ({...frame(index++ < 2 ? 7 : 8),sync_requested:true,input_window:index}),
  });
  const old = await stream.next();
  const fresh = await stream.next();
  assert.notEqual(old.frame_id,fresh.frame_id);
  await assert.rejects(send('click',1,old.frame_id),/Stale/);
  await send('move 32,54',2,fresh.frame_id);
  await send('click',3,fresh.frame_id);
  assert.equal(calls.at(-1).params.input_window,2);
  const redraw = await stream.next();
  assert.equal(calls.at(-1).params.after,7);
  assert.ok(redraw.frame_id > fresh.frame_id);
  await stream.stop();
});

test('the device decides whether an in-flight release beat the gesture deadline', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const accepted of [true,false]) {
    let n = 0;
    const ack = Promise.withResolvers();
    const {stream,calls} = await live({drag:() => ++n === 2 ? ack.promise : true});
    await stream.next({video:true});
    await stream.receive(commands(0,ready('aim',move(40,310)),ready('down',down)));
    t.mock.timers.tick(timing.input.skydiveHoldMs - 1);
    const up = stream.receive(commands(1,ready('up',lift)));
    t.mock.timers.tick(2);
    ack.resolve(accepted);
    assert.equal((await up).results[0].status,accepted ? 'succeeded' : 'skipped');
    if (accepted) assert.deepEqual(calls.filter(c => c.op === 'drag').map(c => c.params.phase),['down','up']);
    await stream.stop();
  }
});

test('a window change caused by a delivered release cannot retract that release', async () => {
  const ack = Promise.withResolvers();
  let n = 0;
  const {stream} = await live({drag:() => ++n === 2 ? ack.promise : true});
  await stream.next({video:true});
  await stream.receive(commands(0,ready('aim',move(40,310)),ready('down',down)));
  const up = stream.receive(commands(1,ready('up',lift),ready('late',click)));
  stream.redirect({forgetPictures:true});
  ack.resolve(true);
  assert.deepEqual((await up).results.map(r=>r.status),['succeeded','skipped']);
  await stream.stop();
});

test('offscreen Select All, release and replacement can share one picture', async () => {
  const {stream,calls} = await setup({skydive_frame:() => video(1)});
  await stream.next({video:true});
  const reply = await stream.receive(commands(0,
    ready('cmd',{type:'computer.hold',key:'cmd'}),ready('a',{type:'computer.press',character:'a'}),
    ready('release',lift),ready('replace',{type:'computer.text',text:'replacement'}),
    ready('late',{type:'computer.text',text:'stale'})));
  assert.deepEqual(reply.results.map(r=>r.status),['succeeded','succeeded','succeeded','succeeded','skipped']);
  assert.deepEqual(calls.slice(2).map(c=>c.op),['press_key','type_text']);
  assert.equal(calls.at(-1).params.require_selection,true);
  assert.equal(calls.at(-1).params.after_delete,undefined);
  await stream.stop();
});

const holdKey = key => ({type:'computer.hold',key});
const pressKey = key => ({type:'computer.press',key});
const releaseKey = key => ({type:'computer.release',key});

test('desktop navigation and editing translate to identical Android chords on both displays', async () => {
  for (const open of [setup,live]) {
    let n = 0;
    const {stream,calls} = await open({skydive_frame:() => video(++n)});
    for (const [body,expected] of [
      [pressKey('LeftArrow'),'Left'],[pressKey('ArrowRight'),'Right'],
      [pressKey('Shift+Up'),'shift+Up'],[pressKey('option+shift+right'),'ctrl+shift+Right'],
      [pressKey('cmd+left'),'Home'],[pressKey('Command+Right'),'End'],
      [pressKey('cmd+shift+up'),'ctrl+shift+Home'],[pressKey('cmd+down'),'ctrl+End'],
      [pressKey('ctrl+y'),'ctrl+shift+z'],[pressKey('cmd+z'),'ctrl+z'],
      ...Object.entries({copy:'ctrl+c',cut:'ctrl+x',paste:'ctrl+v',undo:'ctrl+z',redo:'ctrl+shift+z'})
        .map(([name,key]) => [{type:'computer.hotkey',name},key]),
    ]) {
      await stream.next({video:true});
      const result = await stream.receive(commands(n-1,ready('op'+n,body,n)));
      assert.equal(result.results[0].status,'succeeded');
      assert.equal(calls.at(-1).params.key,expected);
      assert.equal(calls.at(-1).params.input_window,7);
    }
    await stream.stop();
  }
});

test('Alt+Left still navigates Back while Option+Left moves within the editor', async () => {
  const {stream,calls} = await live();
  await stream.next({video:true});
  await stream.receive(commands(0,ready('back',pressKey('Alt+Left'))));
  await stream.next({video:true});
  await stream.receive(commands(1,ready('word',pressKey('Option+Left'),2)));
  assert.deepEqual(calls.filter(c=>c.op==='press_key').map(c=>c.params.key),['Alt+Left','ctrl+Left']);
  await stream.stop();
});

test('a fresh pointer gesture after editing queues motion and release during DOWN', async () => {
  const ack = Promise.withResolvers();
  const sent = Promise.withResolvers();
  const {stream,calls} = await live({drag:() => { sent.resolve(); return ack.promise; }});
  await stream.next({video:true});
  await stream.receive(commands(0,ready('paste',pressKey('cmd+v'))));
  await stream.next({video:true});
  const start = stream.receive(commands(1,ready('aim',move(40,310),2),ready('down',down,2)));
  await sent.promise;
  const motion = stream.receive(commands(2,ready('move',move(42,315),2)));
  const end = stream.receive(commands(3,ready('up',lift,2)));
  ack.resolve(true);
  const replies = await Promise.all([start,motion,end]);
  assert.ok(replies.flatMap(r=>r.results).every(r=>r.status === 'succeeded'));
  assert.deepEqual(calls.filter(c=>c.op==='drag').map(c=>c.params.phase),['down','move','up']);
  await stream.stop();
});

test('modifier presses can straddle batches, releases and an outstanding Android receipt', async () => {
  const ack = Promise.withResolvers();
  const {stream,calls} = await live({press_key:() => ack.promise});
  await stream.next({video:true});
  const start = stream.receive(commands(0,ready('cmd',holdKey('leftCommand')),ready('shift',holdKey('Shift')),
    ready('z',{type:'computer.press',character:'z'})));
  const end = stream.receive(commands(1,ready('shift-up',releaseKey('shift')),ready('cmd-up',lift)));
  ack.resolve(true);
  const results = (await Promise.all([start,end])).flatMap(r => r.results);
  assert.deepEqual(results.map(r=>r.status),Array(5).fill('succeeded'));
  const stale = await stream.receive(commands(2,ready('again',pressKey('cmd+z'))));
  assert.equal(stale.results[0].status,'skipped');
  assert.deepEqual(calls.filter(c=>c.op==='press_key').map(c=>c.params.key),['ctrl+shift+z']);
  await stream.stop();
});

test('select then cut validates the selection and a paste needs a new observation', async () => {
  const {stream,calls} = await live();
  await stream.next({video:true});
  const start = await stream.receive(commands(0,ready('all',pressKey('cmd+a')),ready('cut',pressKey('cmd+x')),
    ready('paste',pressKey('cmd+v'))));
  assert.deepEqual(start.results.map(r=>r.status),['succeeded','succeeded','skipped']);
  assert.equal(calls.at(-1).params.require_selection,true);
  await stream.next({video:true});
  await stream.receive(commands(1,ready('fresh',pressKey('cmd+v'),2)));
  assert.equal(calls.at(-1).params.key,'ctrl+v');
  assert.equal(calls.at(-1).params.require_selection,undefined);
  await stream.stop();
});

test('unsupported chords and mismatched releases never become system shortcuts', async () => {
  for (const sequence of [
    [{...pressKey('ctrl+x'),button:'left'}],[pressKey('cmd+arrowleftarrow')],[holdKey('leftCmdRight')],
    [{type:'computer.hotkey',name:'paste',key:'x'}],
    [holdKey('cmd'),pressKey('q')],[holdKey('ctrl'),holdKey('ctrl')],
    [holdKey('shift'),releaseKey('cmd')],[pressKey('cmd+tab')],[pressKey('ctrl+alt+delete')],
    [holdKey('cmd'),{type:'computer.text',text:'x'}],[pressKey('ctrl+ctrl+c')],
  ]) {
    const {stream,calls} = await live();
    await stream.next({video:true});
    const result = await stream.receive(commands(0,...sequence.map((key,i)=>ready('k'+i,key)),ready('late',click)));
    assert.deepEqual(result.results.slice(-2).map(r=>r.status),['failed','skipped']);
    assert.deepEqual(calls.map(c=>c.op),['skydive_open','skydive_frame']);
    await stream.stop();
  }
});

test('cancelled key previews and window changes clear held modifiers', async () => {
  for (const reason of ['redirect','cancel','window']) {
    let n = 0;
    const {stream,calls} = await live({skydive_frame:() => video(++n,reason === 'window' ? n : 1)});
    await stream.next({video:true});
    await stream.receive(commands(0,ready('hold',holdKey('cmd'))));
    if (reason === 'redirect') stream.redirect();
    if (reason === 'cancel') await stream.receive(commands(1,
      {op:'begin',command_id:'preview',command_type:'computer.press',input_video_capture_ntp_ms:video(1).input_video_capture_ntp_ms},
      {op:'cancelled',command_id:'preview'}));
    await stream.next({video:true});
    await stream.receive(commands(reason === 'cancel' ? 2 : 1,ready('plain',pressKey('x'),2)));
    assert.equal(calls.at(-1).params.key,'x',reason);
    await stream.stop();
  }
});

test('a cancelled preview in the same batch also discards an undispatched hold', async () => {
  const {stream,calls} = await live();
  await stream.next({video:true});
  const result = await stream.receive(commands(0,ready('hold',holdKey('cmd')),
    {op:'begin',command_id:'preview',command_type:'computer.press'},
    {op:'cancelled',command_id:'preview'}));
  assert.equal(result.results[0].status,'skipped');
  await stream.next({video:true});
  await stream.receive(commands(1,ready('plain',pressKey('x'),2)));
  assert.equal(calls.at(-1).params.key,'x');
  await stream.stop();
});

test('cancelling a key preview invalidates a hold queued behind sleep', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {stream,calls} = await live();
  await stream.next({video:true});
  const pause = stream.receive(commands(0,ready('pause',{type:'computer.sleep',ms:250})));
  const hold = stream.receive(commands(1,ready('cmd',holdKey('cmd'))));
  await stream.receive(commands(2,{op:'begin',command_id:'press',command_type:'computer.press'}));
  await stream.receive(commands(3,{op:'cancelled',command_id:'press'}));
  t.mock.timers.tick(250);
  await Promise.all([pause,hold]);
  await stream.next({video:true});
  await stream.receive(commands(4,ready('plain',pressKey('x'),2)));
  assert.deepEqual(calls.filter(c=>c.op==='press_key').map(c=>c.params.key),['x']);
  assert.equal((await hold).results[0].status,'skipped');
  await stream.stop();
});

test('an incomplete chord expires from the first hold and retires the old observation', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {stream,calls} = await live();
  await stream.next({video:true});
  await stream.receive(commands(0,ready('cmd',holdKey('command'))));
  t.mock.timers.tick(timing.input.skydiveHoldMs - 1);
  await stream.receive(commands(1,ready('shift',holdKey('shift'))));
  t.mock.timers.tick(1);
  const stale = await stream.receive(commands(2,ready('late',pressKey('z'))));
  assert.equal(stale.results[0].status,'skipped');
  await stream.next({video:true});
  await stream.receive(commands(3,ready('plain',pressKey('z'),2)));
  assert.deepEqual(calls.filter(c=>c.op==='press_key').map(c=>c.params.key),['z']);
  await stream.stop();
});

test('only bounded relative sleeps are accepted', async () => {
  const {stream,calls} = await live();
  await stream.next({video:true});
  let n = 0;
  for (const ms of [-1,0.5,'5',Infinity,timing.input.skydiveHoldMs]) {
    const result = await stream.receive(commands(n,ready('bad'+n,{type:'computer.sleep',ms}),ready('late'+n,click)));
    assert.deepEqual(result.results.map(r=>r.status),['failed','skipped']);
    n++;
  }
  assert.deepEqual(calls.map(c=>c.op),['skydive_open','skydive_frame']);
  await stream.stop();
});

test('a standalone sleep delays the next batch and can be interrupted with input queued', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const mode of ['timer','stop','redirect']) {
    const {stream,calls} = await live();
    await stream.next({video:true});
    const waiting = stream.receive(commands(0,ready('sleep',{type:'computer.sleep',ms:250})));
    const next = stream.receive(commands(1,ready('back',pressKey('Back'))));
    t.mock.timers.tick(249);
    assert.ok(!calls.some(c=>c.op==='press_key'));
    if (mode === 'stop') await stream.receive(commands(2,ready('stop',stopTurn)));
    if (mode === 'redirect') stream.redirect();
    if (mode === 'timer') t.mock.timers.tick(1);
    const results = (await Promise.all([waiting,next])).flatMap(r=>r.results);
    assert.deepEqual(results.map(r=>r.status),Array(2).fill(mode === 'timer' ? 'succeeded' : 'skipped'));
    assert.equal(calls.filter(c=>c.op==='press_key').length,mode === 'timer' ? 1 : 0);
    await stream.stop();
  }
});

test('standalone relative sleep is cancellable and never authorizes stale input', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  for (const reason of ['timer','stop','redirect','focus']) {
    let n = 0;
    const {stream,calls} = await live({skydive_frame:() => video(++n,n)});
    await stream.next({video:true});
    const wait = stream.receive(commands(0,ready('sleep',{type:'computer.sleep',ms:250}),ready('next',pressKey('Back'))));
    t.mock.timers.tick(249);
    assert.ok(!calls.some(c=>c.op==='press_key'));
    if (reason === 'stop') await stream.stop();
    if (reason === 'redirect') stream.redirect();
    if (reason === 'focus') await stream.next({video:true});
    if (reason === 'timer') t.mock.timers.tick(1);
    const result = await wait;
    assert.deepEqual(result.results.map(r=>r.status), reason === 'timer' ? ['succeeded','succeeded'] : ['skipped','skipped']);
    assert.equal(calls.filter(c=>c.op==='press_key').length,reason === 'timer' ? 1 : 0);
    await stream.stop();
  }
});

test('a split desktop Select All waits for selection before replacing a draft', async () => {
  for (const mode of ['accepted','refused','newWindow','redirect','unsupported']) {
    const pending = Promise.withResolvers(), sent = Promise.withResolvers();
    let n = 0;
    const {stream,calls} = await live({
      skydive_frame:() => video(++n,mode === 'newWindow' ? n : 1),
      press_key:() => { sent.resolve(); return pending.promise; },
    });
    await stream.next({video:true});
    const select = stream.receive(commands(0,
      ready('modifier',{type:'computer.hold',key:mode === 'unsupported' ? 'Shift' : 'cmd'}),
      ready('a',{type:'computer.press',character:'a'}),ready('release',lift)));
    if (mode !== 'unsupported') await sent.promise;
    else await select;
    const replacement = {type:'computer.text',text:'replacement'};
    const typing = stream.receive(commands(1,ready('replace',replacement)));
    if (mode === 'newWindow') await stream.next({video:true});
    if (mode === 'redirect') stream.redirect();
    pending.resolve(mode !== 'refused');
    await Promise.all([select,typing]);
    const keys = calls.filter(c => c.op === 'press_key').map(c => c.params.key);
    assert.deepEqual(keys,mode === 'unsupported' ? [] : ['ctrl+a'],mode);
    const inserts = calls.filter(c => c.op === 'type_text');
    if (mode === 'accepted') {
      assert.equal(inserts.length,1);
      assert.equal(inserts[0].params.require_selection,true);
      assert.equal(inserts[0].params.text,'replacement');
    } else assert.equal(inserts.length,0,mode);
    await stream.receive(commands(2,ready('stale',replacement)));
    assert.equal(calls.filter(c => c.op === 'type_text').length, inserts.length,mode);
    await stream.stop();
  }
});

test('Select All guards deletion and replacement on both displays even when an editor ignores the chord', async () => {
  for (const open of [setup,live]) for (const key of ['Backspace','Delete','ForwardDelete']) {
    for (const selected of [false,true]) {
      let presses = 0;
      const {stream,calls} = await open({skydive_frame:() => video(1),press_key:() => ++presses === 1 || selected});
      await stream.next({video:true});
      const reply = await stream.receive(commands(0,ready('all',{type:'computer.hotkey',name:'select_all'}),
        ready('erase',{type:'computer.press',key}),ready('replace',{type:'computer.text',text:'draft'})));
      assert.deepEqual(reply.results.map(r => r.status),
        selected ? ['succeeded','succeeded','succeeded'] : ['succeeded','skipped','skipped']);
      assert.equal(calls.filter(c => c.op === 'press_key')[1].params.require_selection,true);
      const inserts = calls.filter(c => c.op === 'type_text');
      assert.equal(inserts.length,selected ? 1 : 0);
      assert.ok(calls.filter(c => c.op === 'press_key').every(c => !c.params.after_delete));
      if (selected) {
        assert.equal(inserts[0].params.require_selection,true);
        assert.equal(inserts[0].params.after_delete,true);
      }
      await stream.stop();
    }
  }
});

test('only Paste can use the cleared editor exception after Select All and Delete', async () => {
  for (const open of [setup,live]) {
    for (const key of ['v','c','x']) {
      const {stream,calls} = await open({skydive_frame:() => video(1)});
      await stream.next({video:true});
      await stream.receive(commands(0,ready('all',pressKey('cmd+a')),ready('erase',pressKey('Delete'))));
      await stream.receive(commands(1,ready('clipboard',pressKey('cmd+'+key))));
      const [,erase,clipboard] = calls.filter(c=>c.op==='press_key').map(c=>c.params);
      assert.equal(erase.require_selection,true);
      assert.equal(erase.after_delete,undefined);
      assert.equal(clipboard.require_selection,true);
      assert.equal(clipboard.after_delete,key === 'v' ? true : undefined);
      await stream.stop();
    }
  }
});

test('a cleared draft accepts replacement after redundant deletes across batches', async () => {
  for (const open of [setup,live]) {
    let text = 'old draft', selected = false;
    const {stream,calls} = await open({
      skydive_frame:() => video(1),
      press_key:() => {
        if (text === null) return false; // The cleared editor exposes no selection offsets.
        if (!selected) selected = true;
        else { text = null; selected = false; }
        return true;
      },
      type_text:() => {
        assert.equal(text,null);
        text = 'new draft';
        return true;
      },
    });
    await stream.next({video:true});
    const erase = {type:'computer.press',key:'Delete'};
    const start = await stream.receive(commands(0,ready('all',{type:'computer.hotkey',name:'select_all'}),
      ready('clear',erase),ready('repeat',erase)));
    assert.deepEqual(start.results.map(r => r.status),['succeeded','succeeded','succeeded']);
    assert.equal(text,null);
    const finish = await stream.receive(commands(1,ready('again',{type:'computer.press',key:'ForwardDelete'}),
      ready('back',{type:'computer.press',key:'Backspace'}),ready('insert',{type:'computer.text',text:'new draft'})));
    assert.deepEqual(finish.results.map(r => r.status),['succeeded','succeeded','succeeded']);
    assert.deepEqual(calls.filter(c => c.op === 'press_key').map(c => c.params.key),['ctrl+a','BackSpace']);
    assert.equal(calls.at(-1).params.after_delete,true);
    assert.equal(text,'new draft');
    await stream.stop();
  }
});

test('repeated editing keys can share a picture without authorizing another click', async () => {
  const {stream,calls} = await live();
  await stream.next({video:true});
  const erase = {type:'computer.press',key:'Backspace'};
  const first = stream.receive(commands(0,ready('first',erase),ready('second',erase)));
  const last = stream.receive(commands(1,ready('third',erase),ready('replace',{type:'computer.text',text:'x'})));
  await Promise.all([first,last]);
  await stream.receive(commands(2,ready('aim',move(20,80)),ready('late',click)));
  assert.deepEqual(calls.slice(2).map(c => c.params.key ?? c.op),['BackSpace','BackSpace','BackSpace','type_text']);
  assert.equal(calls.at(-1).params.require_selection,undefined);
  await stream.stop();
});

test('the Pixel can receive sleep and release before Android acknowledges DOWN', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const ack = Promise.withResolvers(), sent = Promise.withResolvers();
  const {stream,calls} = await live({
    skydive_open:() => ({app:'org.example',stream_id:'a',foreground:true,live_voice:true,cursor:true}),
    drag:() => { sent.resolve(); return ack.promise; },
  });
  await stream.next({video:true});
  const receipts = [];
  const report = r => receipts.push([r.command_id,r.status]);
  const start = stream.receive(commands(0,ready('aim',move(40,310)),ready('down',down)),report);
  await sent.promise;
  const end = stream.receive(commands(1,ready('pause',{type:'computer.sleep',ms:1000}),ready('up',lift)),report);
  assert.deepEqual(calls.filter(c => c.op === 'drag').map(c => c.params.phase),['down']);
  ack.resolve(true);
  await start;
  await new Promise(r => setImmediate(r));
  t.mock.timers.tick(1000);
  await end;
  assert.deepEqual(receipts,['aim','down','pause','up'].map(id => [id,'succeeded']));
  assert.deepEqual(calls.filter(c => c.op === 'drag').map(c => c.params.phase),['down','up']);
  await stream.stop();
});

test('only the dependent pointer action waits for a pending cursor, and stop still wins', async () => {
  for (const mode of ['click','hold','stop','rejected','redirect']) {
    const ack = Promise.withResolvers();
    const {stream,calls} = await live({
      skydive_open:() => ({app:'org.example',stream_id:'a',foreground:true,live_voice:true,cursor:true}),
      skydive_cursor:() => ack.promise,
    });
    await stream.next({video:true});
    const aim = stream.receive(commands(0,ready('aim',move(40,310))));
    const action = stream.receive(commands(1,ready('action',mode === 'click' ? click : down)));
    const release = mode === 'click' ? undefined : stream.receive(commands(2,ready('up',lift)));
    if (mode === 'stop') await stream.receive(commands(3,ready('stop',stopTurn)));
    if (mode === 'redirect') stream.redirect();
    assert.equal(calls.at(-1).op,'skydive_cursor');
    ack.resolve(mode !== 'rejected');
    await Promise.all([aim,action,release]);
    assert.deepEqual(calls.slice(3).map(c => c.params.phase ?? c.op),
      mode === 'click' ? ['click'] : mode === 'hold' ? ['down','up'] : [],mode);
    await stream.stop();
  }
});

test('a hold retains its original picture across video churn until release', async () => {
  const {stream,calls} = await live();
  try {
    await stream.next({video:true});
    await stream.receive(commands(0,ready('aim',move(40,310)),ready('down',down)));
    for (let i=0;i<90;i++) await stream.next({video:true});
    const reply = await stream.receive(commands(1,ready('up',lift),ready('stale',click)));
    assert.deepEqual(reply.results.map(r => r.status),['succeeded','skipped']);
    assert.deepEqual(calls.filter(c => c.op === 'drag').map(c => c.params.phase),['down','up']);
  } finally { await stream.stop(); }
});

test('the whole gesture shares one deadline across sleeps and fresh pictures', async t => {
  t.mock.timers.enable({apis:['setTimeout']});
  const {stream,calls} = await live();
  try {
    await stream.next({video:true});
    await stream.receive(commands(0,ready('aim',move(40,310)),ready('down',down)));
    const ms = Math.floor(timing.input.skydiveHoldMs * 0.6);
    const first = stream.receive(commands(1,ready('first',{type:'computer.sleep',ms})));
    t.mock.timers.tick(ms);
    assert.equal((await first).results[0].status,'succeeded');
    await stream.next({video:true});
    const second = stream.receive(commands(2,ready('second',{type:'computer.sleep',ms},2),ready('up',lift,2)));
    t.mock.timers.tick(ms);
    assert.deepEqual((await second).results.map(r => r.status),['skipped','skipped']);
    assert.deepEqual(calls.filter(c => c.op === 'drag').map(c => c.params.phase),['down','cancel']);
    await stream.next({video:true});
    const fresh = await stream.receive(commands(3,ready('again',move(10,100),3),ready('tap',click,3)));
    assert.equal(fresh.results[1].status,'succeeded');
  } finally { await stream.stop(); }
});

test('interruption cancels a held button without a click or release', async () => {
  for (const mode of ['keyboard','cancel','untyped','stop','window','redirect','safety','invalidSleep']) {
    let n = 0;
    const {stream,calls} = await live({skydive_frame:() => video(++n,mode === 'window' ? n : 1)});
    await stream.next({video:true});
    await stream.receive(commands(0,ready('aim',move(40,310)),ready('down',down)));
    if (mode === 'cancel' || mode === 'untyped') await stream.receive(commands(1,
      {op:'begin',command_id:'move',command_type:mode === 'cancel' ? 'computer.move' : undefined}, {op:'cancelled',command_id:'move'}));
    else if (mode === 'redirect' || mode === 'safety') {
      const waiting = stream.receive(commands(1,ready('wait',{type:'computer.sleep',ms:800})));
      if (mode === 'redirect') stream.redirect();
      else {
        await stream.receive({type:'computer.safety.started',check_id:'id'});
        await stream.receive({type:'computer.safety.finished',check_id:'id',outcome:'allowed'});
      }
      assert.equal((await waiting).results[0].status,'skipped');
    } else if (mode === 'invalidSleep') await stream.receive(commands(1,ready('wait',{type:'computer.sleep',ms:-1})));
    else await stream.receive(commands(1,...(mode === 'stop' ? [ready('stop',stopTurn)] : [])));
    await stream.next({video:true});
    await stream.receive(commands(2,ready('up',mode === 'keyboard' ? {...lift,key:'Shift'} : lift,2)));
    assert.deepEqual(calls.filter(c => c.op === 'drag').map(c => c.params.phase),['down','cancel'],mode);
    assert.ok(!calls.some(c => c.op === 'click'),mode);
    await stream.stop();
  }
});

test('moves follow a held pointer in order, even when returning to its origin', async () => {
  let n = 0;
  const {stream,calls} = await setup({skydive_frame:() => video(++n)});
  await stream.next({video:true});
  await stream.receive(commands(0,ready('start',move(40,320)),ready('hold',down),ready('end',move(40,70))));
  assert.equal(calls.at(-1).params.phase,'move');
  await stream.next({video:true});
  await stream.receive(commands(1,ready('return',move(40,320),2),ready('lift',lift,2)));
  const gestures = calls.filter(c => c.op === 'drag').map(c => c.params);
  assert.equal(new Set(gestures.map(p => p.gesture_id)).size,1);
  assert.deepEqual(gestures.map(p => [p.phase,p.x,p.y]),[
    ['down',40,320],['move',40,70],['move',40,320],['up',40,320],
  ]);
  await stream.stop();
});

test('a scroll burst interrupts the spent deltas and accepts a new observation', async () => {
  let n = 0;
  const {stream, calls} = await setup({skydive_frame:() => video(++n)});
  await stream.next({video:true});
  const wheel = {type:'computer.scroll', dy:-300, dx:0};
  const result = await stream.receive(commands(0,ready('one',wheel),ready('two',wheel)));
  assert.deepEqual(result.results.map(r => r.status), ['succeeded','skipped']);
  assert.equal(calls.filter(c => c.op === 'drag').length,1);
  await stream.next({video:true});
  await stream.receive(commands(1,ready('three',wheel,2)));
  assert.equal(calls.filter(c => c.op === 'drag').length,2);
  await stream.stop();
});

test('only a normal terminal command can keep the task display for native CUA', async () => {
  const {stream,calls} = await setup({},true);
  await stream.receive(commands(1,ready('end',{type:'computer.hangup'})), () => {});
  await stream.stop();
  assert.equal(calls.at(-1).params.retain_display,true);
  const cancelled = await setup({},true);
  await cancelled.stream.stop();
  await cancelled.stream.stop(true);
  assert.equal(cancelled.calls.at(-1).params.retain_display,undefined);
});

for (const type of ['computer.stop','computer.hangup']) test(type + ' revokes the stream before any further updates or new input', async () => {
  const release = Promise.withResolvers();
  const {stream, calls} = await setup({skydive_stop:() => release.promise});
  const reported = [];
  const ending = stream.receive(commands(0,
    {op:'ready',command_id:'finish',command:{type}},
    ready('never',{type:'computer.press',key:'Return'})), (...args) => reported.push(args));
  await assert.rejects(stream.next(), /closed/);
  await assert.rejects(stream.receive(commands(1,ready('late',click))), /closed/);
  release.resolve(true);
  await ending;
  await stream.stop();
  assert.deepEqual(reported, [[{command_id:'finish',status:'succeeded'},true]]);
  assert.deepEqual(calls.map(c => c.op), ['skydive_open','skydive_stop']);
});

test('a later failure cannot hide or duplicate the result of an executed action', async () => {
  let n = 0;
  const {stream, calls} = await setup({skydive_frame:() => video(++n)});
  await stream.next({video:true});
  await stream.next({video:true});
  const reported = [];
  await stream.receive(commands(0,
    ready('first',{type:'computer.press',key:'Tab'}),
    ready('invalid',{type:'unsupported'},2)), result => reported.push(result));
  assert.deepEqual(reported, [{command_id:'first',status:'succeeded'},
    {command_id:'invalid',status:'skipped',code:'stale_context'}]);
  await stream.stop();
  assert.deepEqual(calls.map(c => c.op), ['skydive_open','skydive_frame','skydive_frame','press_key','skydive_stop']);
});

test('an unsupported desktop instruction never runs dependent input and a fresh frame can continue', async () => {
  let n = 0;
  const {stream,calls} = await setup({skydive_frame:() => video(++n)});
  await stream.next({video:true});
  const result = await stream.receive(commands(0,ready('p',move(20,20)),
    ready('hotkey',{type:'computer.hotkey',name:'unknown'}),ready('dependent',click)));
  assert.deepEqual(result.results.map(r => r.status),['succeeded','failed','skipped']);
  assert.equal(result.results[1].code,'invalid_command');
  assert.deepEqual(calls.map(c => c.op),['skydive_open','skydive_frame']);
  await stream.next({video:true});
  const next = await stream.receive(commands(1,ready('fresh',move(40,80),2),ready('go',click,2)));
  assert.equal(next.results[1].status,'succeeded');
  assert.equal(calls.at(-1).params.x,40);
  await stream.stop();
});

test('a read spanning a completed gesture cannot supply the next tap', async () => {
  const pending = Promise.withResolvers();
  let n = 0;
  const {stream,calls} = await setup({skydive_frame:() => ++n === 2 ? pending.promise : video(n)});
  await stream.next({video:true});
  const reading = stream.next({video:true});
  await stream.receive(commands(0,ready('a',move(20,20)),ready('tap',click)));
  pending.resolve(video(2));
  assert.deepEqual(await reading,{unchanged:true});
  await stream.next({video:true});
  assert.equal(calls.at(-1).params.key_frame,true);
  assert.equal((await stream.receive(commands(1,ready('late',click,2)))).results[0].code,'stale_context');
  assert.equal(calls.filter(x => x.op === 'click').length,1);
  await stream.stop();
});

test('a new Android window cannot finish typing previewed for the previous window', async () => {
  let n = 0;
  const {stream, calls} = await setup({skydive_frame:() => video(++n,n)});
  const {input_video_capture_ntp_ms} = await stream.next({video:true});
  await stream.receive(commands(0, {op:'begin', command_id:'edit', input_video_capture_ntp_ms},
    {op:'delta', command_id:'edit', field:'text', append:'previous window'}));
  await stream.next({video:true});
  const result = await stream.receive(commands(1,ready('edit',{type:'computer.text',text:'stale'},2)));
  assert.equal(result.results[0].code,'stale_context');
  assert.ok(!calls.some(c => c.op === 'type_text'));
});

test('interrupted ready commands in a batch cannot be replayed against a new frame', async () => {
  const done = Promise.withResolvers();
  let n = 0;
  const {stream,calls} = await setup({skydive_frame:() => video(++n), press_key:() => done.promise});
  await stream.next({video:true});
  const batch = stream.receive(commands(0,ready('started',{type:'computer.press',key:'Tab'}),
    ready('unsent',{type:'computer.press',key:'Return'},2)));
  stream.redirect();
  await stream.next({video:true});
  done.resolve(true);
  await batch;
  await assert.rejects(stream.receive(commands(1,ready('unsent',{type:'computer.press',key:'Return'},2))),/ended/);
  assert.equal(calls.filter(c => c.op === 'press_key').length,1);
});

test('stream authority stays on its original task and thread through Stop', async () => {
  const task = {sessionId:'task',threadId:'child'};
  const calls = [];
  const call = async (method, request, session, thread) => {
    assert.equal(method, 'cua.call');
    calls.push([request.method,session,thread,request.params.stream_id]);
    if (request.method === 'skydive_open') return {app:'fixture',stream_id:'lease'};
    if (request.method === 'skydive_frame') return frame(1);
  };
  const stream = await openSkydive('fixture',call,undefined,task);
  task.sessionId = task.threadId = 'unrelated';
  await stream.next();
  await stream.execute({command_id:1,frame_id:1,command:'key Tab'});
  await Promise.all([stream.stop(),stream.stop()]);
  assert.deepEqual(calls,[
    ['skydive_open','task','child',undefined],['skydive_frame','task','child','lease'],
    ['press_key','task','child','lease'],['skydive_stop','task','child','lease'],
  ]);
  await assert.rejects(openSkydive('fixture',call,undefined,{}), /requires a task/);
  assert.equal(calls.length, 4);
});

test('abort racing the opening reply closes only the newly granted stream', async () => {
  const stop = new AbortController(), calls = [];
  const call = async (method, request) => {
    calls.push(request.method);
    if (request.method === 'skydive_open') {
      stop.abort();
      return {app:'fixture',stream_id:'late'};
    }
    assert.equal(request.params.stream_id,'late');
  };
  await assert.rejects(openSkydive('fixture',call,stop.signal,{sessionId:'task'}), /abort/i);
  assert.deepEqual(calls,['skydive_open','skydive_stop']);
});

test('a fresh sample of a static screen allows new input without reviving the old observation', async () => {
  const wake = Promise.withResolvers();
  let count = 0;
  const {stream,calls} = await setup({
    skydive_frame:() => count++ ? wake.promise : video(1),
    skydive_key_frame:() => { wake.resolve({...video(2),frame_id:1,sync_requested:true}); return true; },
  });
  await stream.next({video:true});
  await stream.receive(commands(0, ready('point',move(20,30)),ready('tap',click)));
  const read = stream.next({video:true});
  await Promise.all([stream.requestKeyFrame(),stream.requestKeyFrame()]);
  assert.equal((await read).frame_id, 1);
  const requests = calls.filter(c => c.op === 'skydive_key_frame');
  assert.equal(requests.length,1);
  assert.deepEqual(requests[0].params,{app:'org.example',stream_id:'a'});
  const second = await stream.receive(commands(1,ready('second',click,2)));
  assert.equal(second.results[0].status,'succeeded');
  assert.equal(calls.filter(c => c.op === 'click').length,2);
  const stale = await stream.receive(commands(2,ready('old',click,1)));
  assert.equal(stale.results[0].code,'stale_context');
  await stream.stop();
  await assert.rejects(stream.requestKeyFrame(), /closed/);
});

test('left click pairs use one picture and acknowledge both taps, with or without a pause', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  for (const ms of [undefined, 20, 80]) {
    const {stream,calls} = await live();
    await stream.next({video:true});
    const updates = [ready('aim',move(270,605)), ready('first',click)];
    if (ms !== undefined) updates.push(ready('pause',{type:'computer.sleep',ms}));
    updates.push(ready('second',click),ready('third',click));
    const reply = stream.receive(commands(0,...updates));
    await new Promise(setImmediate);
    const taps = () => calls.filter(c => c.op === 'click');
    assert.equal(taps().length,1);
    if (ms !== undefined && ms < timing.input.doubleTapGapMs) {
      t.mock.timers.tick(ms);
      await new Promise(setImmediate);
    }
    const elapsed = ms !== undefined && ms < timing.input.doubleTapGapMs ? ms : 0;
    t.mock.timers.tick(Math.max(ms ?? 0, timing.input.doubleTapGapMs)-elapsed-1);
    await new Promise(setImmediate);
    assert.equal(taps().length,1);
    t.mock.timers.tick(1);
    const {results} = await reply;
    assert.deepEqual(results.map(r=>r.command_id),updates.map(u=>u.command_id));
    assert.ok(results.slice(0,-1).every(r=>r.status==='succeeded'));
    assert.equal(results.at(-1).code,'stale_context');
    assert.equal(taps().length,2);
    assert.deepEqual(taps()[1].params,taps()[0].params);
    await stream.stop();
  }
});

test('double tap stops on redirection, a window change, a late timer or a safety hold',async t=>{
  t.mock.timers.enable({apis:['setTimeout','Date']});
  for (const mode of ['redirect','window','late','safety','stop']) {
    let n=0;
    const {stream,calls} = await live({skydive_frame:()=>video(++n,n)});
    await stream.next({video:true});
    const reply = stream.receive(commands(0,ready('aim',move(50,90)),ready('one',click),ready('two',click)));
    await new Promise(setImmediate);
    if (mode==='redirect') stream.redirect();
    if (mode==='window') await stream.next({video:true});
    if (mode==='safety') await stream.receive({type:'computer.safety.started',check_id:'check'});
    if (mode==='stop') await stream.stop();
    t.mock.timers.tick(mode === 'late' ? timing.input.doubleTapLimitMs+1 : timing.input.doubleTapGapMs);
    const {results}=await reply;
    assert.deepEqual(results.map(r=>r.status),['succeeded','succeeded','skipped'],mode);
    assert.equal(calls.filter(c=>c.op==='click').length,1,mode);
    await stream.stop();
  }
});

test('a spent tap cannot authorize another batch, a new target or a different button',async ()=>{
  for (const mode of ['batch','stamp','move','button','invalid','rejected']) {
    const {stream,calls} = await live({click:()=>mode!=='rejected'});
    await stream.next({video:true});
    const first = [ready('aim',move(55,88)),ready('one',click)];
    const second = ready('two', mode==='button'?{...click,button:'right'}:
      mode==='invalid'?{...click,x:100}:click,mode==='stamp'?2:1);
    if (mode==='batch') {
      await stream.receive(commands(0,...first));
      await stream.receive(commands(1,second));
    } else {
      if (mode==='move') first.push(ready('move',move(70,90)));
      await stream.receive(commands(0,...first,second));
    }
    assert.equal(calls.filter(c=>c.op==='click').length,1,mode);
    await stream.stop();
  }
});

test('long or repeated sleeps separate clicks even when their picture is the same', async t => {
  t.mock.timers.enable({apis:['setTimeout','Date']});
  for (const delays of [[timing.input.doubleTapLimitMs+1], [40,40]]) {
    const {stream,calls} = await live();
    await stream.next({video:true});
    const pauses = delays.map((ms,i) => ready('delay'+i,{type:'computer.sleep',ms}));
    const reply = stream.receive(commands(0,ready('aim',move(20,80)),ready('one',click),...pauses,ready('two',click)));
    for (const delay of delays) {
      await new Promise(setImmediate);
      t.mock.timers.tick(delay);
    }
    const {results} = await reply;
    assert.equal(results.at(-1).code,'stale_context');
    assert.equal(calls.filter(c => c.op === 'click').length,1);
    await stream.stop();
  }
});
