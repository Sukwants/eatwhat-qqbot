import { fixture } from './fixture.ts';
const f = fixture();
console.log('本地演示 · 模拟网站及 QQ，不发出网络请求');
await f.bind();
console.log('私聊 /login → 模拟网站授权成功');
for (const command of [
  '/room',
  '/area AB23',
  '/area AB23 1,3',
  '/ready AB23',
  '/join AB23',
  '/draw AB23',
  '/redraw AB23',
]) {
  const guest = command.startsWith('/join');
  f.room.viewer = { joined: !guest, canManage: !guest, ready: !guest && f.room.members[0].ready };
  console.log('\n' + (guest ? '小周' : '小林') + '　' + command);
  console.log((await f.group(command)).text);
}
f.store.db.close();
