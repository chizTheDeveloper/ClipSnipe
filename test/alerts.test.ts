import test from 'node:test';
import assert from 'node:assert/strict';
import { LiveChatDetector, alertFromIrc } from '../src/live.ts';

test('Twitch alert events are recognised from IRC lines', () => {
  const sub = '@badge-info=;msg-id=resub;msg-param-cumulative-months=12;display-name=Bob :tmi.twitch.tv USERNOTICE #aztecross :love the stream';
  assert.deepEqual(alertFromIrc(sub), { kind: 'sub', weight: 1 });
  const gift = '@msg-id=subgift;login=amy :tmi.twitch.tv USERNOTICE #aztecross';
  assert.equal(alertFromIrc(gift)?.kind, 'gift');
  const raid = '@msg-id=raid;msg-param-viewerCount=400 :tmi.twitch.tv USERNOTICE #aztecross';
  assert.equal(alertFromIrc(raid)?.weight, 25);
  const cheer = '@bits=500;display-name=Cal :cal!cal@cal.tmi.twitch.tv PRIVMSG #aztecross :Cheer500 lets go';
  assert.equal(alertFromIrc(cheer)?.weight, 5);
  const bot = ':streamelements!se@se.tmi.twitch.tv PRIVMSG #aztecross :Dana just subscribed for 3 months!';
  assert.equal(alertFromIrc(bot)?.kind, 'bot alert');
  // ordinary chat is not an alert, even with tags on
  assert.equal(alertFromIrc('@display-name=Eve :eve!eve@eve.tmi.twitch.tv PRIVMSG #aztecross :LMAO he fell'), null);
  assert.equal(alertFromIrc(':eve!eve@eve.tmi.twitch.tv PRIVMSG #aztecross :i just subscribed lol'), null);
});

test('an alert burst is judged against the stream\'s normal alert rate', () => {
  const t0 = 1_000_000;
  // small stream: no alerts for 10 min, then one sub → burst
  const small = new LiveChatDetector();
  small.recordMessage('hi', t0, 'a');
  small.recordAlert('sub', 1, t0 + 600);
  assert.equal(small.alertBurst(t0 + 590, t0 + 610).burst, true);
  assert.equal(small.alertBurst(t0 + 300, t0 + 320).burst, false);
  // giant stream: a resub every 5s is background; a 20-gift bomb is a burst
  const big = new LiveChatDetector();
  big.recordMessage('hi', t0, 'a');
  for (let t = t0; t < t0 + 600; t += 5) big.recordAlert('sub', 1, t);
  assert.equal(big.alertBurst(t0 + 580, t0 + 600).burst, false);
  for (let k = 0; k < 20; k++) big.recordAlert('gift', 1, t0 + 605 + k * 0.2);
  assert.equal(big.alertBurst(t0 + 600, t0 + 620).burst, true);
});

test('chat reactions: channel sub emotes count, and big chats are judged on the share reacting', async () => {
  const { chatReactionOf, isLaugh, isShock } = await import('../src/chat-reaction.ts');
  assert.ok(isLaugh('tyler1LUL tyler1LUL') && isLaugh('aztecKEKW') && isLaugh('pepeLaughing'));
  assert.ok(isShock('krystaPog') && isShock('monkaGIGA'));
  assert.ok(!isLaugh('lets go lucia') && !isShock('nice drive'));
  // giant chat: 200 people talk every 2 min, ~5% reacting; then 40 of 120 chatters laugh in 20s
  const msgs: Array<{ sec: number; user: string; text: string }> = [];
  for (let i = 0; i < 400; i++) msgs.push({ sec: i * 0.3, user: `u${i % 200}`, text: i % 20 ? 'gg' : 'LUL' });
  for (let i = 0; i < 120; i++) msgs.push({ sec: 121 + i / 6, user: `v${i}`, text: i % 3 ? 'ok' : 'tyler1LUL' });
  const big = chatReactionOf(msgs, 120, 141);
  assert.ok(big.lift >= 2, JSON.stringify(big));
});
